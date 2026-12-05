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
import {
  CHANGED_LINES_LIMIT,
  countChangedLines,
  countOpenBlockingThreads,
  decideApproval,
  isOwnerAuthored,
  LARGE_LABEL,
  needsResolutionCheck,
  type HoldReason,
} from './lib/approval.ts';
import { sameLogin } from './lib/bot.ts';
import { severityRank } from './lib/config.ts';
import { repairLiteralEscapes } from './lib/escapes.ts';
import { failureDetail, gh, ghJson, ghPaginate } from './lib/gh.ts';
import { matchesAnyGlob } from './lib/glob.ts';
import { type MetaValue, renderFindingMarker, renderMetaMarker, RESOLUTION_ACCEPTED_MARKER } from './lib/markers.ts';
import { MESSAGES } from './lib/messages.ts';
import { isValidAnchor, parsePatchLines, type PatchLines } from './lib/patch.ts';
import { mergeUnread, readCoverage, requiredReads, unreadFromLog } from './lib/read-log.ts';
import { replyToThread, resolveThreadsByRootIds, unresolveThread } from './lib/threads.ts';
import { applyVerifyVerdicts, REFUTED_REASON, type VerifyVerdict } from './lib/verify.ts';
import { requireEnv } from './lib/env.ts';
import type {
  Language,
  ReviewConfig,
  ReviewContext,
  ReviewFinding,
  Severity,
  ThreadSummary,
  UnreadEntry,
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

export function countBlockingFindings(
  inline: ReviewFinding[],
  demoted: { comment: ReviewFinding; reason: string }[],
): number {
  const kept = [
    ...inline,
    ...demoted.filter(({ reason }) => reason !== REFUTED_REASON).map(({ comment }) => comment),
  ];
  return kept.filter((comment) => BLOCKING.has(comment.severity)).length;
}

/** @param inlinePosted false when the inline comments were salvaged into the body */
export function countUnthreadedFindings(
  inline: ReviewFinding[],
  demoted: { comment: ReviewFinding; reason: string }[],
  inlinePosted: boolean,
): number {
  return countBlockingFindings(inlinePosted ? [] : inline, demoted);
}

export function filterUnread(
  raw: unknown,
  diffPaths: ReadonlySet<string>,
  ignore: string[],
): UnreadEntry[] {
  if (!Array.isArray(raw)) return [];
  const unread = new Map<string, UnreadEntry>();
  for (const entry of raw) {
    const filePath = typeof entry?.path === 'string' ? entry.path : '';
    if (!diffPaths.has(filePath) || matchesAnyGlob(filePath, ignore) || unread.has(filePath)) continue;
    unread.set(filePath, { path: filePath, reason: String(entry.reason ?? '').trim() });
  }
  return [...unread.values()];
}

export interface ResolutionCheck {
  rootId: number;
  threadId: string;
  accept: boolean;
  reason: string;
}

export function filterResolutionChecks(raw: unknown, threads: ThreadSummary[]): ResolutionCheck[] {
  if (!Array.isArray(raw)) return [];
  const checks = new Map<number, ResolutionCheck>();
  for (const entry of raw) {
    const rootId = Number(entry?.root_id);
    const reason = String(entry?.reason ?? '').trim();
    const thread = threads.find((candidate) => candidate.rootId === rootId);
    if (!thread || !needsResolutionCheck(thread) || !reason || checks.has(rootId)) continue;
    checks.set(rootId, { rootId, threadId: thread.id, accept: entry.accept === true, reason });
  }
  return [...checks.values()];
}

export function renderResolutionReply(check: Pick<ResolutionCheck, 'accept' | 'reason'>, language: Language): string {
  const text = MESSAGES[language];
  return check.accept
    ? `${text.resolutionAccepted(check.reason)}\n\n${RESOLUTION_ACCEPTED_MARKER}`
    : text.resolutionReopened(check.reason);
}

function applyResolutionChecks(
  repo: string,
  prNumber: string,
  checks: ResolutionCheck[],
  language: Language,
): { accepted: number; reopened: number } {
  const applied = { accepted: 0, reopened: 0 };
  for (const check of checks) {
    if (!check.accept && !unresolveThread(check.threadId)) continue;
    if (!replyToThread(repo, prNumber, check.rootId, renderResolutionReply(check, language))) continue;
    applied[check.accept ? 'accepted' : 'reopened'] += 1;
  }
  return applied;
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
  holds = [],
  unread = [],
  language,
  meta,
}: {
  summary: string;
  inline: ReviewFinding[];
  demoted: { comment: ReviewFinding; reason: string }[];
  reductions?: string[];
  holds?: HoldReason[];
  unread?: UnreadEntry[];
  language: Language;
  meta: Record<string, MetaValue>;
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
  // 🔴/🟡 findings are already counted in the tally and explained by the summary.
  const heldLines = holds.flatMap((hold) => {
    switch (hold.kind) {
      case 'threads':
        return [text.heldByThreads(hold.count)];
      case 'size':
        return [text.heldBySize(hold.lines, CHANGED_LINES_LIMIT, LARGE_LABEL)];
      case 'unread':
        return [text.heldByUnread];
      case 'findings':
        return [];
    }
  });
  if (heldLines.length > 0) {
    body += `\n\n> ${text.heldHeading}\n${heldLines.map((line) => `> - ${line}`).join('\n')}`;
  }
  if (unread.length > 0) {
    const items = unread.map(({ path: filePath, reason }) =>
      `- \`${filePath}\`${reason ? ` — ${reason.replaceAll('\n', ' ')}` : ''}`,
    );
    body += `\n\n${text.unreadHeading(unread.length)}\n\n${items.join('\n')}`;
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
  return `${body}\n\n${renderMetaMarker(meta)}`;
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

interface PullRequestFile {
  filename: string;
  additions: number;
  deletions: number;
  patch?: string;
}

function toFileLines(files: PullRequestFile[]): Map<string, PatchLines | null> {
  return new Map(files.map((file) => [file.filename, file.patch ? parsePatchLines(file.patch) : null]));
}

function fetchPullRequest(
  repo: string,
  prNumber: string,
): { author: string | undefined; labels: string[] } {
  const pr = ghJson<{ user?: { login?: string }; labels?: { name: string }[] }>([
    'api',
    `repos/${repo}/pulls/${prNumber}`,
  ]);
  return { author: pr.user?.login, labels: (pr.labels ?? []).map((label) => label.name) };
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

function loadExecutionLog(file: string | undefined): unknown[] | null {
  if (!file || !fs.existsSync(file)) {
    warning('No execution log of the review session; every diff it had to read counts as unread.');
    return null;
  }
  try {
    const messages: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(messages)) return messages;
  } catch (error) {
    warning(`Could not parse the execution log: ${(error as Error).message}`);
    return null;
  }
  warning('The execution log is not a message array; every diff it had to read counts as unread.');
  return null;
}

function countLines(file: string): number {
  if (!fs.existsSync(file)) return 0;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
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

  const files = ghPaginate<PullRequestFile>(`repos/${repo}/pulls/${prNumber}/files`);
  const fileLines = toFileLines(files);
  const partition = partitionComments(output.comments, config, fileLines);
  const { inline, demoted, dropped } = partition;
  dropNoopSuggestions(inline);

  // k8owl:deep only — the fresh-context verifier's verdicts arrive here.
  // Applied before the approval decision so a refuted 🔴/🟡 no longer blocks APPROVE.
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

  const pr = fetchPullRequest(repo, prNumber);
  const ownerAuthored = isOwnerAuthored(repo, pr.author);
  if (!ownerAuthored) {
    notice(`PR opened by ${pr.author ?? 'unknown'}, not the repository owner — posting a COMMENT review.`);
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
  const resolutionChecks = filterResolutionChecks(output.resolution_checks, context?.threads ?? []);
  const messages = context ? loadExecutionLog(process.env.EXECUTION_FILE) : null;
  const unread = mergeUnread(
    filterUnread(output.unread, new Set(fileLines.keys()), config.ignore),
    unreadFromLog({
      required: context
        ? requiredReads(context, config.ignore)
        : files
            .filter((file) => file.patch && !matchesAnyGlob(file.filename, config.ignore))
            .map((file) => ({ path: file.filename, diffFile: '' })),
      coverage: messages ? readCoverage(messages) : null,
      countLines,
      language: config.language,
    }),
  );
  const changedLines = countChangedLines(files, config.ignore);
  const { event, holds } = decideApproval({
    approve: config.approve,
    ownerAuthored,
    blockingFindings: countBlockingFindings(inline, demoted),
    openBlockingThreads: countOpenBlockingThreads(
      context?.threads ?? [],
      allowed,
      resolutionChecks.filter((check) => check.accept).map((check) => check.rootId),
    ),
    changedLines,
    largeLabel: pr.labels.includes(LARGE_LABEL),
    unread: unread.length,
  });
  const metaFor = (inlinePosted: boolean): Record<string, MetaValue> => ({
    sha: headSha,
    diff: context?.diffFingerprint ?? '',
    instructions: config.instructions,
    model: config.model,
    ref: process.env.K8OWL_REF ?? '',
    run: process.env.RUN_URL ?? '',
    unthreadedFindings: countUnthreadedFindings(inline, demoted, inlinePosted),
    unread: unread.map((entry) => entry.path),
  });
  const reductions = JSON.parse(process.env.PROMPT_REDUCTIONS || '[]') as string[];
  const body = buildReviewBody({
    summary: output.summary,
    inline,
    demoted,
    reductions,
    holds,
    unread,
    language: config.language,
    meta: metaFor(true),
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
        holds,
        unread,
        language: config.language,
        meta: metaFor(false),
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
  const checked = applyResolutionChecks(repo, prNumber, resolutionChecks, config.language);

  const counts = { critical: 0, warning: 0, suggestion: 0 };
  for (const comment of inline) counts[comment.severity] += 1;
  addStepSummary(
    `### k8owl review\n\n` +
      `| event | 🔴 | 🟡 | 🔵 | demoted | dropped | resolved | accepted | reopened | changed lines | unread |\n` +
      `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n` +
      `| ${event} | ${counts.critical} | ${counts.warning} | ${counts.suggestion} | ${demoted.length} | ${dropped.length} | ${resolvedCount} | ${checked.accepted} | ${checked.reopened} | ${changedLines} | ${unread.length} |\n`,
  );
  if (holds.length > 0) {
    addStepSummary(`承認を見送った理由: ${holds.map((hold) => hold.kind).join(', ')}\n`);
  }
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
