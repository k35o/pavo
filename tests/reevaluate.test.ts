import assert from 'node:assert/strict';
import test from 'node:test';

import { reevaluateApproval, type ReevaluationFacts } from '../scripts/reevaluate.ts';
import type { ThreadSummary } from '../scripts/lib/types.ts';

const thread = (overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: 'PRRT_1',
  rootId: 1,
  path: 'src/a.ts',
  line: 2,
  isResolved: true,
  resolvedByOther: false,
  resolutionAccepted: false,
  isOutdated: false,
  byK8owl: true,
  severity: 'warning',
  repliesTruncated: false,
  comments: [],
  ...overrides,
});

const facts = (overrides: Partial<ReevaluationFacts> = {}): ReevaluationFacts => ({
  approve: true,
  ownerAuthored: true,
  lastReview: { sha: 'aaaaaaa', diff: 'f00d', state: 'COMMENTED', unthreadedFindings: 0, unread: [] },
  fingerprint: 'f00d',
  threads: [thread()],
  changedLines: 120,
  largeLabel: false,
  ...overrides,
});

test('reevaluateApproval: 前回のレビューから差分が同じで、スレッドがすべて解決していれば承認する', () => {
  assert.deepEqual(reevaluateApproval(facts()), { approve: true });
});

test('reevaluateApproval: 未解決のスレッドや判定待ちのスレッドが残っていれば承認しない', () => {
  assert.deepEqual(reevaluateApproval(facts({ threads: [thread({ isResolved: false })] })), {
    approve: false,
    reason: 'held: threads',
  });
  assert.deepEqual(reevaluateApproval(facts({ threads: [thread({ resolvedByOther: true })] })), {
    approve: false,
    reason: 'held: threads',
  });
});

test('reevaluateApproval: 前回のレビューで本文にだけ出した 🔴/🟡 や読み残しがあれば承認しない', () => {
  const lastReview = { sha: 'aaaaaaa', diff: 'f00d', state: 'COMMENTED' };
  assert.deepEqual(
    reevaluateApproval(facts({ lastReview: { ...lastReview, unthreadedFindings: 1, unread: ['src/b.ts'] } })),
    { approve: false, reason: 'held: findings, unread' },
  );
});

test('reevaluateApproval: 行数の上限を超えていれば、ラベルがない限り承認しない', () => {
  assert.equal(reevaluateApproval(facts({ changedLines: 801 })).approve, false);
  assert.equal(reevaluateApproval(facts({ changedLines: 801, largeLabel: true })).approve, true);
});

test('reevaluateApproval: 前回のレビューから差分が変わっていれば、新しいレビューに任せる', () => {
  assert.deepEqual(reevaluateApproval(facts({ fingerprint: 'beef' })), {
    approve: false,
    reason: 'the diff changed since the last review',
  });
});

test('reevaluateApproval: 前回のレビューがない、条件を記録していない、承認済みのときは何もしない', () => {
  assert.equal(reevaluateApproval(facts({ lastReview: null })).approve, false);
  assert.equal(
    reevaluateApproval(
      facts({
        lastReview: { sha: 'aaaaaaa', diff: 'f00d', state: 'COMMENTED', unthreadedFindings: null, unread: [] },
      }),
    ).approve,
    false,
  );
  assert.deepEqual(
    reevaluateApproval(
      facts({ lastReview: { sha: 'aaaaaaa', diff: 'f00d', state: 'APPROVED', unthreadedFindings: 0, unread: [] } }),
    ),
    { approve: false, reason: 'already approved' },
  );
});

test('reevaluateApproval: 持ち主以外の PR と approve=false では承認しない', () => {
  assert.equal(reevaluateApproval(facts({ ownerAuthored: false })).approve, false);
  assert.equal(reevaluateApproval(facts({ approve: false })).approve, false);
});
