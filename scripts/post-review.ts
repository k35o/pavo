// Turn Claude's structured review output into a GitHub Review, deterministically.
//
// Claude only produces findings JSON (validated by --json-schema). This script
// owns everything that must not be left to an LLM: severity emoji, confidence
// and ignore filtering, anchor validation against the actual diff, the
// APPROVE/COMMENT decision, the single POST (with a 422 fallback), dismissing
// stale APPROVEs *after* the new review exists, and thread resolution.
//
// Required env: REPO, PR_NUMBER, HEAD_SHA, BOT_NAME, CONFIG, STRUCTURED_OUTPUT
// Optional env: RUN_URL, K8OWL_REF, CONTEXT_FILE, VERIFY_OUTPUT, PROMPT_REDUCTIONS

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { addStepSummary, notice, warning } from './lib/actions.ts';
import { sameLogin } from './lib/bot.ts';
import { severityRank } from './lib/config.ts';
import { repairLiteralEscapes } from './lib/escapes.ts';
import { failureDetail, gh, ghJson, ghPaginate } from './lib/gh.ts';
import { matchesAnyGlob } from './lib/glob.ts';
import { renderFindingMarker } from './lib/markers.ts';
import { MESSAGES } from './lib/messages.ts';
import { isValidAnchor, parsePatchLines, type PatchLines } from './lib/patch.ts';
import { resolveThreadsByRootIds } from './lib/threads.ts';
import { applyVerifyVerdicts, type VerifyVerdict } from './lib/verify.ts';
import { requireEnv } from './lib/env.ts';
import type {
  Language,
  ReviewConfig,
  ReviewContext,
  ReviewFinding,
  Severity,
  ThreadSummary,
} from './lib/types.ts';

const CONFIDENCE_THRESHOLD = 80;
const REVIEW_BODY_LIMIT = 60000;
const RESOLVE_LIMIT = 20;

export const SEVERITY_EMOJI: Record<Severity, string> = {
  critical: '🔴',
  warning: '🟡',
  suggestion: '🔵',
};

const BLOCKING: ReadonlySet<Severity> = new Set(['critical', 'warning']);
const UNANCHORED_REASONS = new Set(['file not in diff', 'line not in diff hunks', 'inline post failed']);

/**
 * Clean a raw suggestion: a suggestion on deleted lines (side LEFT) can never
 * be applied, and models sometimes wrap the replacement code in a stray
 * markdown fence that would otherwise be committed literally.
 */
export function sanitizeSuggestion(raw: unknown, side: 'LEFT' | 'RIGHT'): string | undefined {
  if (!raw || side === 'LEFT') return undefined;
  const text = String(raw);
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return fenced ? fenced[1] : text;
}

/** A suggestion identical to the current lines would post a no-op commit. */
export function isNoopSuggestion(suggestion: string, currentLines: string[]): boolean {
  const proposed = suggestion.replace(/\n$/, '').split('\n');
  if (proposed.length !== currentLines.length) return false;
  return proposed.every((line, i) => line.trimEnd() === (currentLines[i] ?? '').trimEnd());
}

/**
 * Render one inline comment body: emoji prefix, optional suggestion fence,
 * and the invisible finding marker that later runs read the severity from.
 */
export function renderCommentBody(comment: {
  severity: Severity;
  confidence: number;
  body: string;
  suggestion?: string;
}): string {
  let body = `${SEVERITY_EMOJI[comment.severity]} ${comment.body.trim()}`;
  if (comment.suggestion) {
    // A suggestion containing a triple-backtick fence needs a longer outer fence.
    const fence = comment.suggestion.includes('```') ? '````' : '```';
    body += `\n\n${fence}suggestion\n${comment.suggestion.replace(/\n$/, '')}\n${fence}`;
  }
  return `${body}\n\n${renderFindingMarker(comment.severity, comment.confidence)}`;
}

/**
 * Filter and split raw findings into inline comments and demoted notes.
 *
 * @param fileLines per-path commentable lines; a missing path means the file
 *   is not in the diff
 */
export function partitionComments(
  rawComments: Record<string, any>[] | null | undefined,
  config: { ignore: string[]; minSeverity: string },
  fileLines: Map<string, PatchLines | null>,
): {
  inline: ReviewFinding[];
  demoted: { comment: ReviewFinding; reason: string }[];
  dropped: { comment: ReviewFinding; reason: string }[];
} {
  const inline: ReviewFinding[] = [];
  const demoted: { comment: ReviewFinding; reason: string }[] = [];
  const dropped: { comment: ReviewFinding; reason: string }[] = [];
  const threshold = severityRank(config.minSeverity);

  for (const raw of rawComments ?? []) {
    const side = raw.side === 'LEFT' ? 'LEFT' : 'RIGHT';
    const comment: ReviewFinding = {
      path: String(raw.path ?? ''),
      line: Number(raw.line),
      side,
      start_line: raw.start_line == null ? undefined : Number(raw.start_line),
      start_side: raw.start_side === 'LEFT' ? 'LEFT' : raw.start_side === 'RIGHT' ? 'RIGHT' : undefined,
      severity: String(raw.severity ?? 'suggestion') as Severity,
      confidence: Number(raw.confidence ?? 0),
      body: String(raw.body ?? '').trim(),
      suggestion: sanitizeSuggestion(raw.suggestion, side),
    };
    if (!comment.path || !Number.isFinite(comment.line) || !comment.body) {
      dropped.push({ comment, reason: 'malformed' });
      continue;
    }
    if (!(comment.severity in SEVERITY_EMOJI)) {
      dropped.push({ comment, reason: `unknown severity: ${comment.severity}` });
      continue;
    }
    if (matchesAnyGlob(comment.path, config.ignore)) {
      dropped.push({ comment, reason: 'ignored path' });
      continue;
    }
    if (comment.confidence < CONFIDENCE_THRESHOLD) {
      dropped.push({ comment, reason: `confidence ${comment.confidence} < ${CONFIDENCE_THRESHOLD}` });
      continue;
    }

    if (severityRank(comment.severity) < threshold) {
      demoted.push({ comment, reason: 'below min_severity' });
      continue;
    }

    if (!fileLines.has(comment.path)) {
      demoted.push({ comment, reason: 'file not in diff' });
      continue;
    }
    if (!isValidAnchor(comment, fileLines.get(comment.path) ?? null)) {
      demoted.push({ comment, reason: 'line not in diff hunks' });
      continue;
    }
    inline.push(comment);
  }
  return { inline, demoted, dropped };
}

/**
 * @param inline kept inline comments
 * @param selfAuthored the PR was opened by the same actor k8owl posts as.
 *   GitHub rejects an APPROVE on your own pull request with a 422, which
 *   fails the whole POST — including the retry — so the review is lost
 *   entirely rather than merely unapproved.
 */
export function decideEvent(
  verdict: string,
  inline: ReviewFinding[],
  demoted: { comment: ReviewFinding }[],
  config: { approve: boolean },
  selfAuthored: boolean,
): 'APPROVE' | 'COMMENT' {
  if (selfAuthored) return 'COMMENT';
  if (!config.approve || verdict !== 'approve') return 'COMMENT';
  const blocking = [...inline, ...demoted.map((entry) => entry.comment)].some((comment) =>
    BLOCKING.has(comment.severity),
  );
  return blocking ? 'COMMENT' : 'APPROVE';
}

/**
 * k8owl's own 🔴/🟡 threads that stay open after this run. A finding raised
 * in an earlier review keeps blocking APPROVE until the thread is resolved,
 * even when this run's reviewer did not repeat it.
 *
 * @param resolving root ids this run is about to resolve
 */
export function countOpenBlockingThreads(threads: ThreadSummary[], resolving: number[]): number {
  return threads.filter(
    (thread) =>
      thread.byK8owl &&
      !thread.isResolved &&
      thread.severity !== null &&
      BLOCKING.has(thread.severity) &&
      !(thread.rootId !== null && resolving.includes(thread.rootId)),
  ).length;
}

/**
 * @param inline findings posted as inline comments, counted in the leading
 *   tally line
 * @param reductions what build-review-prompt.ts left out of the prompt to fit
 *   claude-code-action's env limit
 * @returns final review body with the tally, demoted notes, the reductions
 *   and the meta marker
 */
export function buildReviewBody({
  summary,
  inline,
  demoted,
  reductions = [],
  heldByThreads = 0,
  language,
  meta,
}: {
  summary: string;
  inline: ReviewFinding[];
  demoted: { comment: ReviewFinding; reason: string }[];
  reductions?: string[];
  heldByThreads?: number;
  language: Language;
  meta: Record<string, string>;
}): string {
  const text = MESSAGES[language];
  const item = ({ comment }: { comment: ReviewFinding }): string =>
    `- ${SEVERITY_EMOJI[comment.severity]} \`${comment.path}:${comment.line}\` — ${comment.body.replaceAll('\n', ' ')}`;
  const unanchored = demoted.filter(
    ({ comment, reason }) => BLOCKING.has(comment.severity) && UNANCHORED_REASONS.has(reason),
  );
  const notes = demoted.filter((entry) => !unanchored.includes(entry));

  const posted = [
    ...inline,
    ...demoted.filter(({ reason }) => UNANCHORED_REASONS.has(reason)).map(({ comment }) => comment),
  ];
  const tally = (['critical', 'warning', 'suggestion'] as const)
    .map((severity) => `${SEVERITY_EMOJI[severity]} ${posted.filter((c) => c.severity === severity).length}`)
    .join(' · ');

  let body = posted.length > 0 ? `${tally}\n\n${summary.trim()}` : summary.trim();
  if (heldByThreads > 0) {
    body += `\n\n${text.heldByThreads(heldByThreads)}`;
  }
  if (unanchored.length > 0) {
    body += `\n\n${text.unanchoredHeading(unanchored.length)}\n\n${unanchored.map(item).join('\n')}`;
  }
  if (notes.length > 0) {
    body += `\n\n<details>\n<summary>${text.otherNotes(notes.length)}</summary>\n\n${notes.map(item).join('\n')}\n\n</details>`;
  }
  if (body.length > REVIEW_BODY_LIMIT) {
    body = `${body.slice(0, REVIEW_BODY_LIMIT)}\n\n…(truncated)`;
  }
  if (reductions.length > 0) {
    body += `\n\n${text.reducedNotice(reductions)}`;
  }
  return `${body}\n\n<!-- k8owl:meta ${JSON.stringify(meta)} -->`;
}

/**
 * A thread may only be resolved when the code it anchors could actually have
 * changed: its file is in the delta since the last review, or GitHub marked
 * the thread outdated. Without this, a hallucinated 「解消済み」 silently hides
 * a real finding behind a resolved thread. When the delta is unknown (first
 * review, force push) resolution stays allowed — the gate only blocks what is
 * positively impossible.
 */
export function filterResolvableRootIds(
  rootIds: number[],
  context: Pick<ReviewContext, 'threads' | 'sameAsLastReview' | 'changedSinceLastReview'> | null,
): { allowed: number[]; skipped: { rootId: number; reason: string }[] } {
  if (!context) return { allowed: rootIds, skipped: [] };
  const changedFiles = context.changedSinceLastReview
    ? new Set(context.changedSinceLastReview.files.map((file) => file.filename))
    : null;
  const allowed: number[] = [];
  const skipped: { rootId: number; reason: string }[] = [];
  for (const rootId of rootIds) {
    const thread = context.threads.find((entry) => entry.rootId === rootId);
    if (!thread) {
      skipped.push({ rootId, reason: 'thread not in collected context' });
    } else if (thread.isOutdated) {
      allowed.push(rootId);
    } else if (changedFiles) {
      if (changedFiles.has(thread.path)) allowed.push(rootId);
      else skipped.push({ rootId, reason: `file unchanged since last review (${thread.path})` });
    } else if (context.sameAsLastReview) {
      skipped.push({ rootId, reason: 'commit unchanged since last review' });
    } else {
      allowed.push(rootId);
    }
  }
  return { allowed, skipped };
}

/**
 * Drop suggestions identical to the checked-out file content. Runs against
 * the PR head checkout in cwd; anchors were already validated against the
 * diff, so the paths are diff filenames, not arbitrary model output.
 */
function dropNoopSuggestions(inline: ReviewFinding[]): void {
  const root = process.cwd();
  for (const comment of inline) {
    if (!comment.suggestion || comment.side !== 'RIGHT') continue;
    const target = path.resolve(root, comment.path);
    if (!target.startsWith(root + path.sep)) continue;
    let lines: string[];
    try {
      lines = fs.readFileSync(target, 'utf8').split('\n');
    } catch {
      continue;
    }
    const start = comment.start_line ?? comment.line;
    if (isNoopSuggestion(comment.suggestion, lines.slice(start - 1, comment.line))) {
      notice(`Dropped a no-op suggestion at ${comment.path}:${comment.line}`);
      delete comment.suggestion;
    }
  }
}

function fetchFileLines(repo: string, prNumber: string): Map<string, PatchLines | null> {
  const files = ghPaginate(`repos/${repo}/pulls/${prNumber}/files`);
  const map = new Map<string, PatchLines | null>();
  for (const file of files) {
    map.set(file.filename, file.patch ? parsePatchLines(file.patch) : null);
  }
  return map;
}

/**
 * Whether the PR was opened by the App k8owl posts as. True whenever the same
 * App also files PRs — a self-hosted Renovate, a release bot — in which case
 * every review of those PRs must be a COMMENT.
 */
function isSelfAuthored(repo: string, prNumber: string, botName: string): boolean {
  const pr = ghJson<{ user?: { login?: string } }>(['api', `repos/${repo}/pulls/${prNumber}`]);
  return sameLogin(pr.user?.login, botName);
}

function postReview(repo: string, prNumber: string, payload: unknown): any {
  return ghJson(['api', '--method', 'POST', `repos/${repo}/pulls/${prNumber}/reviews`, '--input', '-'], {
    input: JSON.stringify(payload),
  });
}

function dismissStaleApprovals(
  repo: string,
  prNumber: string,
  botName: string,
  keepReviewId: number,
): void {
  const reviews = ghPaginate(`repos/${repo}/pulls/${prNumber}/reviews`);
  for (const review of reviews) {
    if (!sameLogin(review.user?.login, botName)) continue;
    if (review.state !== 'APPROVED') continue;
    if (review.id === keepReviewId) continue;
    const result = gh(
      [
        'api',
        '--method',
        'PUT',
        `repos/${repo}/pulls/${prNumber}/reviews/${review.id}/dismissals`,
        '-f',
        'message=Superseded by a fresh k8owl review.',
        '-f',
        'event=DISMISS',
      ],
      { allowFailure: true },
    );
    if (result.ok) notice(`Dismissed stale APPROVE review ${review.id}`);
    else warning(`Failed to dismiss review ${review.id}: ${failureDetail(result)}`);
  }
}

function main(): void {
  const repo = requireEnv('REPO');
  const prNumber = requireEnv('PR_NUMBER');
  const headSha = requireEnv('HEAD_SHA');
  const botName = requireEnv('BOT_NAME');
  const config = JSON.parse(requireEnv('CONFIG')) as ReviewConfig;
  const output = repairLiteralEscapes(JSON.parse(requireEnv('STRUCTURED_OUTPUT')));

  if (typeof output.summary !== 'string' || !output.summary.trim()) {
    throw new Error('Structured output has no summary — refusing to post an empty review.');
  }

  const fileLines = fetchFileLines(repo, prNumber);
  const partition = partitionComments(output.comments, config, fileLines);
  const { inline, demoted, dropped } = partition;
  dropNoopSuggestions(inline);

  // k8owl:deep only — the fresh-context verifier's verdicts arrive here.
  // Applied before decideEvent so a refuted 🔴/🟡 no longer blocks APPROVE.
  if (process.env.VERIFY_OUTPUT) {
    try {
      const verify = JSON.parse(process.env.VERIFY_OUTPUT) as { verdicts?: VerifyVerdict[] };
      if (Array.isArray(verify.verdicts)) {
        const verified = applyVerifyVerdicts(partition, output.comments, verify.verdicts, config.language);
        notice(`Verifier: ${verified.refuted} refuted, ${verified.uncertain} uncertain.`);
      }
    } catch (error) {
      warning(`Ignoring malformed VERIFY_OUTPUT: ${(error as Error).message}`);
    }
  }

  const selfAuthored = isSelfAuthored(repo, prNumber, botName);
  if (selfAuthored) {
    notice(`PR opened by ${botName} itself — APPROVE is unavailable, posting a COMMENT review.`);
  }
  const contextFile = process.env.CONTEXT_FILE;
  const context =
    contextFile && fs.existsSync(contextFile)
      ? (JSON.parse(fs.readFileSync(contextFile, 'utf8')) as ReviewContext)
      : null;
  const { allowed, skipped } = filterResolvableRootIds(
    (output.resolved_comment_ids ?? []).slice(0, RESOLVE_LIMIT).map(Number),
    context,
  );
  const openThreads = countOpenBlockingThreads(context?.threads ?? [], allowed);
  const decided = decideEvent(output.verdict, inline, demoted, config, selfAuthored);
  const event = openThreads > 0 ? 'COMMENT' : decided;
  const heldByThreads = decided === 'APPROVE' ? openThreads : 0;
  const meta = {
    sha: headSha,
    diff: context?.diffFingerprint ?? '',
    instructions: config.instructions,
    model: config.model,
    ref: process.env.K8OWL_REF ?? '',
    run: process.env.RUN_URL ?? '',
  };
  const reductions = JSON.parse(process.env.PROMPT_REDUCTIONS || '[]') as string[];
  const body = buildReviewBody({
    summary: output.summary,
    inline,
    demoted,
    reductions,
    heldByThreads,
    language: config.language,
    meta,
  });

  const payload = {
    commit_id: headSha,
    body,
    event,
    comments: inline.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: comment.side,
      ...(comment.start_line !== undefined
        ? { start_line: comment.start_line, start_side: comment.start_side ?? comment.side }
        : {}),
      body: renderCommentBody(comment),
    })),
  };

  let review;
  let postedInline = payload.comments.length;
  try {
    review = postReview(repo, prNumber, payload);
  } catch (error) {
    // A single rejected anchor 422s the whole review. Salvage everything into
    // the body rather than losing the review (and the dismissed APPROVE) entirely.
    warning(`Review POST failed (${(error as Error).message}); retrying with all comments in the body.`);
    const salvaged = inline.map((comment) => ({ comment, reason: 'inline post failed' }));
    review = postReview(repo, prNumber, {
      commit_id: headSha,
      event,
      body: buildReviewBody({
        summary: output.summary,
        inline: [],
        demoted: [...salvaged, ...demoted],
        reductions,
        heldByThreads,
        language: config.language,
        meta,
      }),
      comments: [],
    });
    postedInline = 0;
  }
  notice(`Posted review ${review.id} (${event}) with ${postedInline} inline comments.`);

  dismissStaleApprovals(repo, prNumber, botName, review.id);
  for (const entry of skipped) {
    notice(`Skipped resolving thread ${entry.rootId}: ${entry.reason}`);
  }
  const resolvedCount = resolveThreadsByRootIds(repo, prNumber, botName, allowed);

  const counts = { critical: 0, warning: 0, suggestion: 0 };
  for (const comment of inline) counts[comment.severity] += 1;
  addStepSummary(
    `### k8owl review\n\n` +
      `| event | 🔴 | 🟡 | 🔵 | demoted | dropped | resolved |\n` +
      `| --- | --- | --- | --- | --- | --- | --- |\n` +
      `| ${event} | ${counts.critical} | ${counts.warning} | ${counts.suggestion} | ${demoted.length} | ${dropped.length} | ${resolvedCount} |\n`,
  );
  if (skipped.length > 0) {
    addStepSummary(
      `resolve をスキップ: ${skipped.map((entry) => `${entry.rootId} (${entry.reason})`).join(', ')}\n`,
    );
  }
  if (dropped.length > 0) {
    notice(`Dropped ${dropped.length} findings: ${dropped.map((d) => `${d.comment.path}:${d.comment.line} (${d.reason})`).join(', ')}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
