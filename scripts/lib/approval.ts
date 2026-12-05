import { sameLogin } from './bot.ts';
import { matchesAnyGlob } from './glob.ts';
import type { Severity, ThreadSummary } from './types.ts';

export const LARGE_LABEL = 'k8owl:large';
export const CHANGED_LINES_LIMIT = 800;

const BLOCKING: ReadonlySet<Severity> = new Set(['critical', 'warning']);

export interface ApprovalFacts {
  approve: boolean;
  ownerAuthored: boolean;
  blockingFindings: number;
  openBlockingThreads: number;
  changedLines: number;
  largeLabel: boolean;
  unread: number;
}

export type HoldReason =
  | { kind: 'findings'; count: number }
  | { kind: 'threads'; count: number }
  | { kind: 'size'; lines: number }
  | { kind: 'unread'; count: number };

export function decideApproval(facts: ApprovalFacts): {
  event: 'APPROVE' | 'COMMENT';
  holds: HoldReason[];
} {
  if (!facts.approve || !facts.ownerAuthored) return { event: 'COMMENT', holds: [] };
  const holds: HoldReason[] = [];
  if (facts.blockingFindings > 0) holds.push({ kind: 'findings', count: facts.blockingFindings });
  if (facts.openBlockingThreads > 0) holds.push({ kind: 'threads', count: facts.openBlockingThreads });
  if (facts.changedLines > CHANGED_LINES_LIMIT && !facts.largeLabel) {
    holds.push({ kind: 'size', lines: facts.changedLines });
  }
  if (facts.unread > 0) holds.push({ kind: 'unread', count: facts.unread });
  return { event: holds.length === 0 ? 'APPROVE' : 'COMMENT', holds };
}

/**
 * Only user-owned repositories have an owner who can author a pull request;
 * on an organization repository this is always false.
 */
export function isOwnerAuthored(repo: string, authorLogin: string | null | undefined): boolean {
  return sameLogin(authorLogin, repo.split('/')[0]);
}

export function countChangedLines(
  files: { filename: string; additions: number; deletions: number }[],
  ignore: string[],
): number {
  return files
    .filter((file) => !matchesAnyGlob(file.filename, ignore))
    .reduce((sum, file) => sum + file.additions + file.deletions, 0);
}

const isBlockingThread = (thread: ThreadSummary): boolean =>
  thread.byK8owl && thread.severity !== null && BLOCKING.has(thread.severity);

export function needsResolutionCheck(thread: ThreadSummary): boolean {
  return isBlockingThread(thread) && thread.isResolved && thread.resolvedByOther && !thread.resolutionAccepted;
}

/**
 * k8owl's own 🔴/🟡 threads that stay open after this run. A finding raised
 * in an earlier review keeps blocking APPROVE until the thread is resolved,
 * even when this run's reviewer did not repeat it. A thread someone else
 * resolved counts until k8owl accepts that resolution.
 *
 * @param resolving root ids this run is about to resolve
 * @param accepted root ids whose resolution by someone else this run accepts
 */
export function countOpenBlockingThreads(
  threads: ThreadSummary[],
  resolving: number[],
  accepted: number[] = [],
): number {
  const isIn = (ids: number[], thread: ThreadSummary): boolean =>
    thread.rootId !== null && ids.includes(thread.rootId);
  return threads.filter(
    (thread) =>
      (isBlockingThread(thread) && !thread.isResolved && !isIn(resolving, thread)) ||
      (needsResolutionCheck(thread) && !isIn(accepted, thread)),
  ).length;
}
