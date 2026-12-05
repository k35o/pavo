// Re-check the approval conditions without a new model run.
//
// Required env: REPO, PR_NUMBER, BOT_NAME, CONFIG
// Optional env: RUN_URL, K8OWL_REF

import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  diffFingerprint,
  extractLastReviewMeta,
  fetchReviews,
  fetchThreads,
  summarizeThreads,
} from './collect-context.ts';
import { notice } from './lib/actions.ts';
import {
  countChangedLines,
  countOpenBlockingThreads,
  decideApproval,
  isOwnerAuthored,
  LARGE_LABEL,
} from './lib/approval.ts';
import { requireEnv } from './lib/env.ts';
import { ghJson, ghPaginate } from './lib/gh.ts';
import { renderMetaMarker } from './lib/markers.ts';
import { MESSAGES } from './lib/messages.ts';
import type { LastReviewMeta, ReviewConfig, ThreadSummary } from './lib/types.ts';

export interface ReevaluationFacts {
  approve: boolean;
  ownerAuthored: boolean;
  lastReview: LastReviewMeta | null;
  fingerprint: string;
  threads: ThreadSummary[];
  changedLines: number;
  largeLabel: boolean;
}

export type Reevaluation = { approve: true } | { approve: false; reason: string };

export function reevaluateApproval(facts: ReevaluationFacts): Reevaluation {
  const { lastReview } = facts;
  if (!lastReview) return { approve: false, reason: 'no earlier k8owl review' };
  if (lastReview.state === 'APPROVED') return { approve: false, reason: 'already approved' };
  if (lastReview.diff !== facts.fingerprint) {
    return { approve: false, reason: 'the diff changed since the last review' };
  }
  if (lastReview.unthreadedFindings === null || lastReview.unread === null) {
    return { approve: false, reason: 'the last review did not record its findings and unread files' };
  }
  const { event, holds } = decideApproval({
    approve: facts.approve,
    ownerAuthored: facts.ownerAuthored,
    blockingFindings: lastReview.unthreadedFindings,
    openBlockingThreads: countOpenBlockingThreads(facts.threads, []),
    changedLines: facts.changedLines,
    largeLabel: facts.largeLabel,
    unread: lastReview.unread.length,
  });
  if (event === 'APPROVE') return { approve: true };
  return {
    approve: false,
    reason: holds.length > 0 ? `held: ${holds.map((hold) => hold.kind).join(', ')}` : 'not for k8owl to approve',
  };
}

interface PullRequest {
  user?: { login?: string };
  labels?: { name: string }[];
  head: { sha: string };
}

export function runReevaluation({
  repo,
  prNumber,
  botName,
  config,
}: {
  repo: string;
  prNumber: string;
  botName: string;
  config: ReviewConfig;
}): void {
  const [owner, name] = repo.split('/') as [string, string];
  const pr = ghJson<PullRequest>(['api', `repos/${repo}/pulls/${prNumber}`]);
  const files = ghPaginate(`repos/${repo}/pulls/${prNumber}/files`);
  const lastReview = extractLastReviewMeta(fetchReviews(owner, name, Number(prNumber)), botName);
  const fingerprint = diffFingerprint(files);
  const result = reevaluateApproval({
    approve: config.approve,
    ownerAuthored: isOwnerAuthored(repo, pr.user?.login),
    lastReview,
    fingerprint,
    threads: summarizeThreads(fetchThreads(owner, name, Number(prNumber)), botName).threads,
    changedLines: countChangedLines(files, config.ignore),
    largeLabel: (pr.labels ?? []).some((label) => label.name === LARGE_LABEL),
  });
  if (!result.approve) {
    notice(`Not approving on re-evaluation: ${result.reason}.`);
    return;
  }

  // A push between the reads above and the POST would approve a commit
  // nobody reviewed; its own run reviews it instead.
  const latest = ghJson<PullRequest>(['api', `repos/${repo}/pulls/${prNumber}`]);
  if (latest.head.sha !== pr.head.sha) {
    notice('Not approving on re-evaluation: the PR head moved while checking.');
    return;
  }
  const meta = {
    sha: pr.head.sha,
    diff: fingerprint,
    instructions: config.instructions,
    model: config.model,
    ref: process.env.K8OWL_REF ?? '',
    run: process.env.RUN_URL ?? '',
    unthreadedFindings: 0,
    unread: [],
  };
  const review = ghJson(
    ['api', '--method', 'POST', `repos/${repo}/pulls/${prNumber}/reviews`, '--input', '-'],
    {
      input: JSON.stringify({
        commit_id: pr.head.sha,
        event: 'APPROVE',
        body: `${MESSAGES[config.language].reapproved}\n\n${renderMetaMarker(meta)}`,
      }),
    },
  );
  notice(`Approved on re-evaluation (review ${review.id}).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runReevaluation({
    repo: requireEnv('REPO'),
    prNumber: requireEnv('PR_NUMBER'),
    botName: requireEnv('BOT_NAME'),
    config: JSON.parse(requireEnv('CONFIG')) as ReviewConfig,
  });
}
