import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeUnread, readCoverage, requiredReads, unreadFromLog } from '../scripts/lib/read-log.ts';
import type { ChangedFileEntry, ReviewContext } from '../scripts/lib/types.ts';

const read = (id: string, filePath: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: filePath } }] },
});
const result = (id: string, content: unknown, isError = false) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
});

test('readCoverage: 成功した Read の結果に出た行番号を、ファイルごとに集める', () => {
  const coverage = readCoverage([
    read('t1', '/tmp/k8owl/diff/src/a.ts.diff'),
    result('t1', '     1\t@@ -1,2 +1,2 @@\n     2\t-old\n     3\t+new\n<system-reminder>note</system-reminder>'),
    read('t2', '/tmp/k8owl/diff/src/b.ts.diff'),
    result('t2', [{ type: 'text', text: '     1→@@ -1 +1 @@\n     2→+b' }]),
  ]);
  assert.deepEqual([...(coverage.get('/tmp/k8owl/diff/src/a.ts.diff') ?? [])], [1, 2, 3]);
  assert.deepEqual([...(coverage.get('/tmp/k8owl/diff/src/b.ts.diff') ?? [])], [1, 2]);
});

test('readCoverage: 失敗した Read や Read 以外のツールは数えない', () => {
  const coverage = readCoverage([
    read('t1', '/tmp/k8owl/diff/src/a.ts.diff'),
    result('t1', 'File content exceeds maximum allowed tokens', true),
    {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't2', name: 'Grep', input: { path: '/tmp/k8owl/diff/src/b.ts.diff' } }],
      },
    },
    result('t2', '     1\t+b'),
  ]);
  assert.equal(coverage.size, 0);
});

const file = (filename: string, overrides: Partial<ChangedFileEntry> = {}): ChangedFileEntry => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 1,
  hasPatch: true,
  ...overrides,
});

const context = (overrides: Partial<ReviewContext> = {}): ReviewContext =>
  ({
    diffDir: '/tmp/k8owl/diff',
    changedFiles: [file('src/a.ts'), file('src/b.ts'), file('pnpm-lock.yaml'), file('logo.png', { hasPatch: false })],
    lastReviewedSha: null,
    sameAsLastReview: false,
    changedSinceLastReview: null,
    previouslyUnread: [],
    ...overrides,
  }) as Partial<ReviewContext> as ReviewContext;

test('requiredReads: 初回のレビューでは、diff のあるファイルをすべて読む（ignore は除く）', () => {
  assert.deepEqual(requiredReads(context(), ['pnpm-lock.yaml']), [
    { path: 'src/a.ts', diffFile: '/tmp/k8owl/diff/src/a.ts.diff' },
    { path: 'src/b.ts', diffFile: '/tmp/k8owl/diff/src/b.ts.diff' },
  ]);
});

test('requiredReads: commit が同じ再レビューでは、前回の読み残しだけを読む', () => {
  const required = requiredReads(
    context({ lastReviewedSha: 'aaaaaaa', sameAsLastReview: true, previouslyUnread: ['src/b.ts'] }),
    [],
  );
  assert.deepEqual(required, [{ path: 'src/b.ts', diffFile: '/tmp/k8owl/diff/src/b.ts.diff' }]);
});

test('requiredReads: 前回からの差分を読む再レビューでは、変わったファイルと前回の読み残しを読む', () => {
  const required = requiredReads(
    context({
      lastReviewedSha: 'aaaaaaa',
      changedSinceLastReview: {
        baseSha: 'aaaaaaa',
        files: [
          { filename: 'src/a.ts', status: 'modified', hasPatch: true },
          { filename: 'README.md', status: 'modified', hasPatch: true },
        ],
        truncated: false,
        deltaDir: '/tmp/k8owl/delta',
      },
      previouslyUnread: ['src/b.ts'],
    }),
    [],
  );
  assert.deepEqual(required, [
    { path: 'src/a.ts', diffFile: '/tmp/k8owl/diff/src/a.ts.diff', deltaFile: '/tmp/k8owl/delta/src/a.ts.diff' },
    { path: 'src/b.ts', diffFile: '/tmp/k8owl/diff/src/b.ts.diff' },
  ]);
});

test('requiredReads: 前回からの変更ファイルの一覧が切れているときは、すべて読む', () => {
  const required = requiredReads(
    context({
      lastReviewedSha: 'aaaaaaa',
      changedSinceLastReview: { baseSha: 'aaaaaaa', files: [], truncated: true, deltaDir: '/tmp/k8owl/delta' },
    }),
    [],
  );
  assert.deepEqual(
    required.map((entry) => entry.path),
    ['src/a.ts', 'src/b.ts', 'pnpm-lock.yaml'],
  );
});

const lines = (counts: Record<string, number>) => (filePath: string) => counts[filePath] ?? 0;

test('unreadFromLog: 開いていない diff と途中までしか読んでいない diff を読み残しにする', () => {
  const unread = unreadFromLog({
    required: [
      { path: 'src/a.ts', diffFile: '/d/src/a.ts.diff' },
      { path: 'src/b.ts', diffFile: '/d/src/b.ts.diff' },
      { path: 'src/c.ts', diffFile: '/d/src/c.ts.diff' },
    ],
    coverage: new Map([
      ['/d/src/b.ts.diff', new Set([1, 2])],
      ['/d/src/c.ts.diff', new Set([1, 2, 3])],
    ]),
    countLines: lines({ '/d/src/a.ts.diff': 3, '/d/src/b.ts.diff': 5, '/d/src/c.ts.diff': 3 }),
    language: 'ja',
  });
  assert.deepEqual(unread, [
    { path: 'src/a.ts', reason: 'diff を開いていない' },
    { path: 'src/b.ts', reason: 'diff を 5 行中 2 行しか読んでいない' },
  ]);
});

test('unreadFromLog: 行数が足りていても、先頭から最後の行まで見ていなければ読み残しにする', () => {
  // Read はファイル末尾の改行のあとにも空の行番号を 1 つ出す
  const unread = unreadFromLog({
    required: [{ path: 'src/a.ts', diffFile: '/d/src/a.ts.diff' }],
    coverage: new Map([['/d/src/a.ts.diff', new Set([2, 3, 4])]]),
    countLines: lines({ '/d/src/a.ts.diff': 3 }),
    language: 'ja',
  });
  assert.deepEqual(unread, [{ path: 'src/a.ts', reason: 'diff を 3 行中 2 行しか読んでいない' }]);
});

test('unreadFromLog: 前回からの interdiff を最後まで読んだファイルは読んだことにする', () => {
  const unread = unreadFromLog({
    required: [{ path: 'src/a.ts', diffFile: '/d/src/a.ts.diff', deltaFile: '/delta/src/a.ts.diff' }],
    coverage: new Map([['/delta/src/a.ts.diff', new Set([1, 2])]]),
    countLines: lines({ '/d/src/a.ts.diff': 40, '/delta/src/a.ts.diff': 2 }),
    language: 'ja',
  });
  assert.deepEqual(unread, []);
});

test('unreadFromLog: 実行ログがなければ、読むべきファイルをすべて読み残しにする', () => {
  const unread = unreadFromLog({
    required: [{ path: 'src/a.ts', diffFile: '/d/src/a.ts.diff' }],
    coverage: null,
    countLines: lines({ '/d/src/a.ts.diff': 3 }),
    language: 'en',
  });
  assert.deepEqual(unread, [{ path: 'src/a.ts', reason: 'No execution log to confirm the diff was read.' }]);
});

test('mergeUnread: Claude の申告を先に並べ、同じファイルは申告の理由を残す', () => {
  assert.deepEqual(
    mergeUnread(
      [{ path: 'src/b.ts', reason: '出力が途中で切れた' }],
      [
        { path: 'src/a.ts', reason: 'diff を開いていない' },
        { path: 'src/b.ts', reason: 'diff を 5 行中 2 行しか読んでいない' },
      ],
    ),
    [
      { path: 'src/b.ts', reason: '出力が途中で切れた' },
      { path: 'src/a.ts', reason: 'diff を開いていない' },
    ],
  );
});
