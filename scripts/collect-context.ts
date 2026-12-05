// Collect PR conversation context for the review prompt.
//
// One GraphQL sweep over reviewThreads gives resolution state, outdated-ness
// and every reply (any author) — things the old REST + jq pipeline could not
// see — and sidesteps `gh api --paginate`'s concatenated-arrays output.
//
// Bodies are truncated and counts capped: this feeds a prompt, not an archive,
// and unbounded growth eventually hits the 128KB env / 1MB output limits.
//
// Also writes each changed file's patch under OUT_DIR/diff/ so Claude can read
// per-file diffs with the Read tool (`gh pr diff` has no per-file mode and its
// full output can exceed the Bash tool's output limit on large PRs), and the
// whole changed-file list to OUT_DIR/changed-files.txt for when the prompt
// cannot afford to list every file.
//
// Required env: GH_TOKEN (for gh), REPO, PR_NUMBER, BOT_NAME, HEAD_SHA, OUT_DIR
// Optional env: ON_DEMAND

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { setOutputs, notice, warning } from './lib/actions.ts';
import { sameLogin } from './lib/bot.ts';
import { ghGraphql, ghJson, ghPaginate, ghPaginatePrConnection } from './lib/gh.ts';
import { needsResolutionCheck } from './lib/approval.ts';
import {
  META_MARKER_PATTERN,
  parseFindingMarker,
  RESOLUTION_ACCEPTED_MARKER,
  stripFindingMarkers,
} from './lib/markers.ts';
import type {
  ChangedFileEntry,
  CompareInfo,
  DigestRange,
  DigestUpdate,
  LastReviewMeta,
  LinkedIssue,
  ReviewContext,
  ReviewSummaryEntry,
  Severity,
  ThreadComment,
  ThreadSummary,
} from './lib/types.ts';
import { requireEnv } from './lib/env.ts';

const BODY_LIMIT = 400;
const THREAD_LIMIT = 60;
const REPLIES_PER_THREAD = 10;
const REVIEW_LIMIT = 15;
const ISSUE_COMMENT_LIMIT = 30;
const COMPARE_FILE_LIMIT = 200;
const LINKED_ISSUE_LIMIT = 5;
const LINKED_ISSUE_BODY_LIMIT = 1500;
const COMMIT_MESSAGE_LIMIT = 20;
const UPSTREAM_COMMIT_LIMIT = 30;
const UPSTREAM_MESSAGE_LIMIT = 1000;

const USES_PIN =
  /^([+-])\s*(?:-\s+)?uses:\s*(["']?)([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)(\/[^\s"'@]*)?@([0-9a-f]{40})\2\s*(#.*)?$/;

const SEVERITIES: ReadonlySet<Severity> = new Set(['critical', 'warning', 'suggestion']);

const truncate = (body: string | null | undefined, limit: number = BODY_LIMIT): string => {
  const text = body ?? '';
  return text.length > limit ? `${text.slice(0, limit)}…(truncated)` : text;
};

export function fetchThreads(owner: string, name: string, number: number): any[] {
  return ghPaginatePrConnection(owner, name, number, {
    field: 'reviewThreads',
    first: 50,
    selection: `
      id
      isResolved
      resolvedBy { login }
      isOutdated
      path
      line
      originalLine
      comments(first: ${REPLIES_PER_THREAD}) {
        totalCount
        nodes { databaseId author { login } body }
      }
      latest: comments(last: 1) {
        nodes { author { login } body }
      }`,
  });
}

export function fetchReviews(owner: string, name: string, number: number): any[] {
  return ghPaginatePrConnection(owner, name, number, {
    field: 'reviews',
    first: 100,
    selection: 'databaseId author { login } state body submittedAt',
  });
}

// The PR's declared intent often lives outside the description: in the
// issues it closes and in commit messages. Fetch both so the reviewer can
// check "does the change do what was asked" without spending tool turns.
function fetchIntentBundle(
  owner: string,
  name: string,
  number: number,
): { linkedIssues: LinkedIssue[]; commitMessages: string[] } {
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          closingIssuesReferences(first: ${LINKED_ISSUE_LIMIT}) {
            nodes { number title body }
          }
          commits(last: ${COMMIT_MESSAGE_LIMIT}) {
            nodes { commit { messageHeadline } }
          }
        }
      }
    }`;
  const data: any = ghGraphql(query, { owner, name, number });
  const pr = data.repository.pullRequest;
  return {
    linkedIssues: pr.closingIssuesReferences.nodes.map((issue: any) => ({
      number: issue.number,
      title: issue.title ?? '',
      body: truncate(issue.body, LINKED_ISSUE_BODY_LIMIT),
    })),
    commitMessages: pr.commits.nodes
      .map((node: any) => node.commit?.messageHeadline ?? '')
      .filter(Boolean),
  };
}

// Only the tail of the conversation feeds the prompt, so ask for exactly
// that instead of paginating through the whole history.
function fetchIssueComments(owner: string, name: string, number: number): any[] {
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          comments(last: ${ISSUE_COMMENT_LIMIT}) {
            nodes { author { login } body }
          }
        }
      }
    }`;
  const data: any = ghGraphql(query, { owner, name, number });
  return data.repository.pullRequest.comments.nodes;
}

/**
 * @param reviews GraphQL review nodes, in submission order
 * @param botName
 * @returns what the newest k8owl review recorded, with that review's state
 */
export function extractLastReviewMeta(reviews: any[], botName: string): LastReviewMeta | null {
  const count = (value: unknown): number | null =>
    Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null;
  const paths = (value: unknown): string[] | null =>
    Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;
  for (const review of [...reviews].reverse()) {
    if (!sameLogin(review.author?.login, botName)) continue;
    // buildReviewBody appends the marker last; the body's prefix is
    // Claude-generated text, so an earlier marker-shaped string is spoofable.
    const match = [...(review.body ?? '').matchAll(META_MARKER_PATTERN)].at(-1);
    if (!match) continue;
    try {
      const meta = JSON.parse(match[1]!);
      // The SHA is interpolated into a compare API path later; accept only
      // something commit-shaped (review bodies are editable after the fact).
      if (typeof meta.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(meta.sha)) {
        return {
          sha: meta.sha,
          diff: typeof meta.diff === 'string' ? meta.diff : null,
          state: String(review.state ?? ''),
          unthreadedFindings: count(meta.unthreadedFindings),
          unread: paths(meta.unread),
        };
      }
    } catch {
      // A corrupted marker only costs us the incremental hint.
    }
  }
  return null;
}

/**
 * Where an incremental review starts from. A review that did not record which
 * files it left unread cannot be the start: the next prompt would present
 * those files as already reviewed.
 */
export function reviewBaseline(
  lastMeta: LastReviewMeta | null,
  headSha: string,
  diffPaths: Set<string>,
): { lastReviewedSha: string | null; sameAsLastReview: boolean; previouslyUnread: string[] } {
  if (!lastMeta?.unread) return { lastReviewedSha: null, sameAsLastReview: false, previouslyUnread: [] };
  return {
    lastReviewedSha: lastMeta.sha,
    sameAsLastReview: lastMeta.sha === headSha,
    previouslyUnread: lastMeta.unread.filter((filePath) => diffPaths.has(filePath)),
  };
}

/**
 * Hash of the PR's own changes, stable across rebases and merges from the
 * base branch: hunk headers are reduced to `@@` because only their line
 * numbers move when the base changes elsewhere. A file the API sends without
 * a patch (binary, too large) is identified by its blob SHA instead.
 *
 * @param files REST `pulls/{n}/files` entries
 */
export function diffFingerprint(
  files: { filename: string; status: string; previous_filename?: string; patch?: string; sha?: string }[],
): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => a.filename.localeCompare(b.filename))) {
    hash.update(`${file.status}\t${file.previous_filename ?? ''}\t${file.filename}\n`);
    hash.update(file.patch ? file.patch.replace(/^@@ .*$/gm, '@@') : `blob ${file.sha ?? ''}`);
    hash.update('\n');
  }
  return hash.digest('hex');
}

interface UsesPin {
  removed: boolean;
  repo: string;
  key: string;
  sha: string;
}

function parseUsesPin(line: string): UsesPin | null {
  const match = USES_PIN.exec(line.trimEnd());
  if (!match) return null;
  const [, sign, , owner, name, subpath = '', sha, comment = ''] = match;
  if (!sign || !owner || !name || !sha || name === '.' || name === '..') return null;
  return {
    removed: sign === '-',
    repo: `${owner}/${name}`,
    key: `${owner}/${name}${subpath} ${comment.trim()}`,
    sha,
  };
}

/**
 * Renovate's digest updates in a PR: `uses:` references whose pinned commit
 * changes while the version comment after them (`# main`, `# v4`) does not.
 * Their PR body has no release notes, and the review session cannot call the
 * API, so the upstream commits have to be collected here.
 *
 * @param patches each changed file's patch from `pulls/{n}/files`
 * @returns one range per repository and commit pair
 */
export function findDigestUpdates(patches: string[]): DigestRange[] {
  const ranges = new Map<string, DigestRange>();
  for (const patch of patches) {
    const pins = patch.split('\n').flatMap((line) => parseUsesPin(line) ?? []);
    for (const before of pins.filter((pin) => pin.removed)) {
      for (const after of pins) {
        if (after.removed || after.key !== before.key || after.sha === before.sha) continue;
        ranges.set(`${before.repo} ${before.sha} ${after.sha}`, {
          repo: before.repo,
          from: before.sha,
          to: after.sha,
        });
      }
    }
  }
  return [...ranges.values()];
}

/**
 * @param compare `repos/{repo}/compare/{from}...{to}` response, null when the call failed
 */
export function summarizeCompare(range: DigestRange, compare: any): DigestUpdate {
  if (!Array.isArray(compare?.commits)) return { ...range, compare: null };
  return {
    ...range,
    compare: {
      status: String(compare.status ?? ''),
      totalCommits: Number(compare.total_commits ?? compare.commits.length),
      commits: compare.commits.slice(-UPSTREAM_COMMIT_LIMIT).map((commit: any) => ({
        sha: String(commit.sha ?? ''),
        message: truncate((commit.commit?.message ?? '').trim(), UPSTREAM_MESSAGE_LIMIT),
      })),
    },
  };
}

export function summarizeThreads(
  threads: any[],
  botName: string,
): { threads: ThreadSummary[]; dropped: number } {
  const shaped: ThreadSummary[] = threads.map((thread) => {
    const comments = thread.comments.nodes;
    const root = comments[0] ?? {};
    const latest = thread.latest?.nodes?.[0] ?? comments.at(-1) ?? {};
    const byK8owl = sameLogin(root.author?.login, botName);
    const severity = byK8owl ? parseFindingMarker(root.body)?.severity : undefined;
    // resolvedBy is typed User, so it comes back null when an App — k8owl
    // itself — resolved the thread.
    const resolvedBy: string | undefined = thread.resolvedBy?.login;
    return {
      id: thread.id ?? '',
      rootId: root.databaseId ?? null,
      path: thread.path,
      line: thread.line ?? thread.originalLine ?? null,
      isResolved: thread.isResolved,
      resolvedByOther: thread.isResolved && resolvedBy !== undefined && !sameLogin(resolvedBy, botName),
      resolutionAccepted:
        sameLogin(latest.author?.login, botName) && (latest.body ?? '').includes(RESOLUTION_ACCEPTED_MARKER),
      isOutdated: thread.isOutdated,
      byK8owl,
      severity: SEVERITIES.has(severity as Severity) ? (severity as Severity) : null,
      repliesTruncated: (thread.comments.totalCount ?? comments.length) > comments.length,
      comments: comments.map((comment: any) => ({
        author: comment.author?.login ?? '?',
        isBot: sameLogin(comment.author?.login, botName),
        body: truncate(stripFindingMarkers(comment.body ?? '')),
      })),
    };
  });

  // Unresolved threads and resolutions awaiting k8owl's check carry the live
  // discussion; other resolved ones only need to exist so the reviewer does
  // not re-litigate them.
  const unresolved = shaped.filter((thread) => !thread.isResolved);
  const pending = shaped.filter(needsResolutionCheck);
  const resolved = shaped
    .filter((thread) => thread.isResolved && !needsResolutionCheck(thread))
    .map((thread) => ({
      ...thread,
      comments: [
        {
          author: thread.comments[0]?.author ?? '?',
          isBot: thread.comments[0]?.isBot ?? false,
          body: truncate(thread.comments[0]?.body ?? '', 120),
        },
      ],
    }));
  const kept = [...unresolved, ...pending, ...resolved].slice(0, THREAD_LIMIT);
  return { threads: kept, dropped: shaped.length - kept.length };
}

/**
 * Write one file's patch under baseDir, refusing paths that escape it and
 * degrading collisions (file `x` vs directory `x.diff/`) to a warning.
 * @returns whether the .diff file actually exists afterwards
 */
function writePatchFile(baseDir: string, filename: string, patch: string): boolean {
  const target = path.resolve(baseDir, `${filename}.diff`);
  if (!target.startsWith(path.resolve(baseDir) + path.sep)) return false;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${patch}\n`);
    return true;
  } catch (error) {
    warning(`Could not write diff for ${filename}: ${(error as Error).message}`);
    return false;
  }
}

function fetchChangedSince(
  repo: string,
  base: string | null,
  head: string,
  deltaDir: string,
): CompareInfo | null {
  if (!base || base === head) return null;
  const compare = ghJson(['api', `repos/${repo}/compare/${base}...${head}`], {
    allowFailure: true,
  });
  if (!compare?.files) return null;
  fs.mkdirSync(deltaDir, { recursive: true });
  return {
    baseSha: base,
    files: compare.files.slice(0, COMPARE_FILE_LIMIT).map((file: any) => ({
      filename: file.filename,
      status: file.status,
      hasPatch: file.patch ? writePatchFile(deltaDir, file.filename, file.patch) : false,
    })),
    truncated: compare.files.length > COMPARE_FILE_LIMIT,
    deltaDir,
  };
}

function main(): void {
  const repo = requireEnv('REPO');
  const [owner, name] = repo.split('/') as [string, string];
  const number = Number(requireEnv('PR_NUMBER'));
  const botName = requireEnv('BOT_NAME');
  const headSha = requireEnv('HEAD_SHA');
  const outDir = requireEnv('OUT_DIR');

  const rawReviews = fetchReviews(owner, name, number);
  const files = ghPaginate(`repos/${repo}/pulls/${number}/files`);
  const fingerprint = diffFingerprint(files);
  const lastMeta = extractLastReviewMeta(rawReviews, botName);
  if (process.env.ON_DEMAND !== 'true' && lastMeta?.diff === fingerprint) {
    notice(`The PR's own diff is unchanged since the review of ${lastMeta.sha}; skipping. Comment /k8owl to review anyway.`);
    setOutputs({ unchanged: 'true' });
    return;
  }

  const { linkedIssues, commitMessages } = fetchIntentBundle(owner, name, number);
  const digestUpdates = findDigestUpdates(files.map((file) => file.patch ?? '')).map((range) =>
    summarizeCompare(
      range,
      ghJson(['api', `repos/${range.repo}/compare/${range.from}...${range.to}`], { allowFailure: true }),
    ),
  );
  const { threads, dropped } = summarizeThreads(fetchThreads(owner, name, number), botName);
  const issueComments: ThreadComment[] = fetchIssueComments(owner, name, number).map(
    (comment) => ({
      author: comment.author?.login ?? '?',
      isBot: sameLogin(comment.author?.login, botName),
      body: truncate(comment.body),
    }),
  );

  const { lastReviewedSha, sameAsLastReview, previouslyUnread } = reviewBaseline(
    lastMeta,
    headSha,
    new Set(files.map((file) => file.filename)),
  );
  let changedSinceLastReview: CompareInfo | null = null;
  if (lastReviewedSha && !sameAsLastReview) {
    changedSinceLastReview = fetchChangedSince(repo, lastReviewedSha, headSha, path.join(outDir, 'delta'));
    if (!changedSinceLastReview) {
      warning('Could not compare against the last reviewed SHA (force push?); running a full review.');
    }
  }

  const reviews: ReviewSummaryEntry[] = rawReviews.slice(-REVIEW_LIMIT).map((review) => ({
    author: review.author?.login ?? '?',
    isBot: sameLogin(review.author?.login, botName),
    state: review.state,
    body: truncate(review.body, 600),
  }));

  const diffDir = path.join(outDir, 'diff');
  fs.mkdirSync(diffDir, { recursive: true });
  const changedFiles: ChangedFileEntry[] = [];
  for (const file of files) {
    changedFiles.push({
      filename: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      hasPatch: file.patch ? writePatchFile(diffDir, file.filename, file.patch) : false,
    });
  }
  const changedFilesPath = path.join(outDir, 'changed-files.txt');
  fs.writeFileSync(
    changedFilesPath,
    changedFiles
      .map((file) => `${file.status}\t+${file.additions}/-${file.deletions}\t${file.filename}\n`)
      .join(''),
  );

  const context: ReviewContext = {
    botName,
    threads,
    droppedThreads: dropped,
    reviews,
    issueComments,
    lastReviewedSha,
    sameAsLastReview,
    changedSinceLastReview,
    previouslyUnread,
    diffDir,
    changedFilesPath,
    changedFiles,
    linkedIssues,
    commitMessages,
    digestUpdates,
    diffFingerprint: fingerprint,
  };

  const contextFile = path.join(outDir, 'context.json');
  fs.writeFileSync(contextFile, JSON.stringify(context, null, 2));
  notice(
    `Context: ${threads.length} threads (${dropped} dropped), ${reviews.length} reviews, ` +
      `${issueComments.length} comments, ${changedFiles.length} changed files, ` +
      `${digestUpdates.length} digest updates, ` +
      `lastReviewedSha=${lastReviewedSha ?? 'none'}`,
  );
  setOutputs({ unchanged: 'false', context_file: contextFile });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
