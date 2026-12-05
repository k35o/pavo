import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countChangedLines,
  countOpenBlockingThreads,
  decideApproval,
  isOwnerAuthored,
  needsResolutionCheck,
  type ApprovalFacts,
} from '../scripts/lib/approval.ts';
import type { ThreadSummary } from '../scripts/lib/types.ts';

const facts = (overrides: Partial<ApprovalFacts> = {}): ApprovalFacts => ({
  approve: true,
  ownerAuthored: true,
  blockingFindings: 0,
  openBlockingThreads: 0,
  changedLines: 120,
  largeLabel: false,
  unread: 0,
  ...overrides,
});

test('decideApproval: 持ち主の PR で条件をすべて満たせば APPROVE', () => {
  assert.deepEqual(decideApproval(facts()), { event: 'APPROVE', holds: [] });
});

test('decideApproval: 満たさない条件をすべて理由に挙げて COMMENT にする', () => {
  assert.deepEqual(
    decideApproval(
      facts({ blockingFindings: 2, openBlockingThreads: 1, changedLines: 1200, unread: 3 }),
    ),
    {
      event: 'COMMENT',
      holds: [
        { kind: 'findings', count: 2 },
        { kind: 'threads', count: 1 },
        { kind: 'size', lines: 1200 },
        { kind: 'unread', count: 3 },
      ],
    },
  );
});

test('decideApproval: 変更行数は 800 行まで承認し、801 行から保留する', () => {
  assert.equal(decideApproval(facts({ changedLines: 800 })).event, 'APPROVE');
  assert.deepEqual(decideApproval(facts({ changedLines: 801 })).holds, [{ kind: 'size', lines: 801 }]);
});

test('decideApproval: k8owl:large ラベルがあれば行数を問わない', () => {
  assert.equal(decideApproval(facts({ changedLines: 5000, largeLabel: true })).event, 'APPROVE');
});

test('decideApproval: 持ち主以外の PR は条件にかかわらず COMMENT で、理由を挙げない', () => {
  assert.deepEqual(decideApproval(facts({ ownerAuthored: false })), { event: 'COMMENT', holds: [] });
  assert.deepEqual(decideApproval(facts({ ownerAuthored: false, openBlockingThreads: 2 })), {
    event: 'COMMENT',
    holds: [],
  });
});

test('decideApproval: approve=false なら COMMENT で、理由を挙げない', () => {
  assert.deepEqual(decideApproval(facts({ approve: false, unread: 1 })), { event: 'COMMENT', holds: [] });
});

test('isOwnerAuthored: 作者の login がリポジトリの持ち主と一致するときだけ true', () => {
  assert.ok(isOwnerAuthored('k35o/k8owl', 'k35o'));
  assert.ok(isOwnerAuthored('k35o/k8owl', 'K35O'));
  assert.ok(!isOwnerAuthored('k35o/k8owl', 'renovate[bot]'));
  assert.ok(!isOwnerAuthored('k35o/k8owl', 'k8o-bot[bot]'));
  assert.ok(!isOwnerAuthored('k35o/k8owl', 'someone'));
  assert.ok(!isOwnerAuthored('k35o/k8owl', undefined));
});

test('countChangedLines: ignore glob に一致するファイルを除いて追加行と削除行を合計する', () => {
  const files = [
    { filename: 'src/a.ts', additions: 100, deletions: 20 },
    { filename: 'src/b.ts', additions: 0, deletions: 30 },
    { filename: 'pnpm-lock.yaml', additions: 4000, deletions: 3000 },
    { filename: 'dist/index.js', additions: 900, deletions: 0 },
  ];
  assert.equal(countChangedLines(files, ['pnpm-lock.yaml', 'dist/**']), 150);
});

const thread = (overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: 'PRRT_1',
  rootId: 1,
  path: 'src/a.ts',
  line: 2,
  isResolved: false,
  resolvedByOther: false,
  resolutionAccepted: false,
  isOutdated: false,
  byK8owl: true,
  severity: 'warning',
  repliesTruncated: false,
  comments: [],
  ...overrides,
});

test('countOpenBlockingThreads: 未解決の自分の 🔴/🟡 スレッドを数える', () => {
  const threads = [
    thread({ rootId: 1, severity: 'critical' }),
    thread({ rootId: 2, severity: 'warning' }),
    thread({ rootId: 3, severity: 'suggestion' }),
    thread({ rootId: 4, isResolved: true }),
    thread({ rootId: 5, byK8owl: false }),
    thread({ rootId: 6, severity: null }),
  ];
  assert.equal(countOpenBlockingThreads(threads, []), 2);
});

test('countOpenBlockingThreads: この実行で resolve するスレッドは数えない', () => {
  const threads = [thread({ rootId: 1 }), thread({ rootId: 2 })];
  assert.equal(countOpenBlockingThreads(threads, [2]), 1);
  assert.equal(countOpenBlockingThreads(threads, [1, 2]), 0);
});

test('countOpenBlockingThreads: k8owl 以外が resolve した 🔴/🟡 は、受理されるまで数える', () => {
  const threads = [
    thread({ rootId: 1, isResolved: true, resolvedByOther: true }),
    thread({ rootId: 2, isResolved: true, resolvedByOther: true, resolutionAccepted: true }),
    thread({ rootId: 3, isResolved: true, resolvedByOther: false }),
    thread({ rootId: 4, isResolved: true, resolvedByOther: true, severity: 'suggestion' }),
  ];
  assert.equal(countOpenBlockingThreads(threads, []), 1);
  assert.equal(countOpenBlockingThreads(threads, [], [1]), 0);
});

test('needsResolutionCheck: k8owl 以外が resolve した未判定の 🔴/🟡 スレッドだけが判定の対象', () => {
  const pending = { isResolved: true, resolvedByOther: true };
  assert.ok(needsResolutionCheck(thread({ ...pending, severity: 'critical' })));
  assert.ok(needsResolutionCheck(thread(pending)));
  assert.ok(!needsResolutionCheck(thread({ ...pending, resolutionAccepted: true })));
  assert.ok(!needsResolutionCheck(thread({ ...pending, severity: 'suggestion' })));
  assert.ok(!needsResolutionCheck(thread({ ...pending, byK8owl: false })));
  assert.ok(!needsResolutionCheck(thread({ isResolved: true, resolvedByOther: false })));
  assert.ok(!needsResolutionCheck(thread()));
});
