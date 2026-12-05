import assert from 'node:assert/strict';
import test from 'node:test';

import { extractLastReviewMeta } from '../scripts/collect-context.ts';
import { parseFindingMarker, stripFindingMarkers } from '../scripts/lib/markers.ts';
import { parsePatchLines } from '../scripts/lib/patch.ts';
import {
  buildReviewBody,
  countBlockingFindings,
  countUnthreadedFindings,
  filterResolutionChecks,
  filterResolvableRootIds,
  filterUnread,
  isNoopSuggestion,
  partitionComments,
  renderCommentBody,
  renderResolutionReply,
  sanitizeSuggestion,
} from '../scripts/post-review.ts';
import { REFUTED_REASON } from '../scripts/lib/verify.ts';
import type { K8owlConfig, ReviewFinding, ThreadSummary } from '../scripts/lib/types.ts';

const CONFIG: Pick<K8owlConfig, 'ignore' | 'minSeverity'> = {
  ignore: ['*.lock'],
  minSeverity: 'suggestion',
};

const PATCH = ['@@ -1,2 +1,3 @@', ' const a = 1;', '+const b = 2;', ' export {};'].join('\n');
const FILES = new Map([
  ['src/a.ts', parsePatchLines(PATCH)],
  ['src/nopatch.bin', null],
]);

const comment = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  path: 'src/a.ts',
  line: 2,
  side: 'RIGHT',
  severity: 'warning',
  confidence: 90,
  body: 'x が漏れています',
  ...overrides,
});

test('confidence 80 未満は drop', () => {
  const { inline, dropped } = partitionComments(
    [comment({ confidence: 79 }), comment({ severity: 'suggestion', confidence: 80 })],
    CONFIG,
    FILES,
  );
  assert.equal(inline.length, 1);
  assert.equal(inline[0]!.severity, 'suggestion');
  assert.equal(dropped.length, 1);
  assert.match(dropped[0]!.reason, /confidence/);
});

test('ignore glob に一致する path は drop', () => {
  const { dropped } = partitionComments([comment({ path: 'pnpm.lock' })], CONFIG, FILES);
  assert.equal(dropped[0]!.reason, 'ignored path');
});

test('壊れた指摘（path/line/body 欠落・未知 severity）は drop', () => {
  const { inline, demoted, dropped } = partitionComments(
    [
      { line: 2, severity: 'warning', confidence: 90, body: 'path がない' },
      comment({ line: Number.NaN }),
      comment({ body: '   ' }),
      comment({ severity: 'blocker' as ReviewFinding['severity'] }),
      comment({ severity: 'praise' as ReviewFinding['severity'] }),
    ],
    CONFIG,
    FILES,
  );
  assert.equal(inline.length, 0);
  assert.equal(demoted.length, 0);
  assert.deepEqual(
    dropped.map((entry) => entry.reason),
    ['malformed', 'malformed', 'malformed', 'unknown severity: blocker', 'unknown severity: praise'],
  );
});

test('min_severity 未満は demote され、diff 外のアンカーも demote される', () => {
  const config: typeof CONFIG = { ...CONFIG, minSeverity: 'warning' };
  const { inline, demoted } = partitionComments(
    [
      comment({ severity: 'suggestion' }),
      comment({ line: 99 }),
      comment({ path: 'src/other.ts' }),
      comment(),
    ],
    config,
    FILES,
  );
  assert.equal(inline.length, 1);
  assert.equal(demoted.length, 3);
  assert.deepEqual(
    demoted.map((entry) => entry.reason).sort(),
    ['below min_severity', 'file not in diff', 'line not in diff hunks'],
  );
});

test('patch のないファイルへのアンカーは検証不能として inline に残る', () => {
  const { inline } = partitionComments(
    [comment({ path: 'src/nopatch.bin', line: 12345 })],
    CONFIG,
    FILES,
  );
  assert.equal(inline.length, 1);
});

test('countBlockingFindings: inline と本文に回した 🔴/🟡 を数え、🔵 は数えない', () => {
  assert.equal(
    countBlockingFindings(
      [comment({ severity: 'critical' }), comment({ severity: 'suggestion' })],
      [
        { comment: comment({ severity: 'warning' }), reason: 'line not in diff hunks' },
        { comment: comment({ severity: 'warning' }), reason: 'below min_severity' },
        { comment: comment({ severity: 'suggestion' }), reason: 'file not in diff' },
      ],
    ),
    3,
  );
});

test('countBlockingFindings: 検証セッションに反証された 🔴/🟡 は数えない', () => {
  assert.equal(
    countBlockingFindings([], [{ comment: comment({ severity: 'critical' }), reason: REFUTED_REASON }]),
    0,
  );
});

test('filterUnread: diff にないパス・ignore に一致するパス・重複・壊れた要素を落とす', () => {
  const unread = filterUnread(
    [
      { path: 'src/a.ts', reason: ' 出力が途中で切れた ' },
      { path: 'src/a.ts', reason: '重複' },
      { path: 'src/elsewhere.ts', reason: 'diff にない' },
      { path: 'pnpm.lock', reason: 'lockfile' },
      { reason: 'path がない' },
      null,
      { path: 'src/nopatch.bin' },
    ],
    new Set(['src/a.ts', 'src/nopatch.bin', 'pnpm.lock']),
    ['*.lock'],
  );
  assert.deepEqual(unread, [
    { path: 'src/a.ts', reason: '出力が途中で切れた' },
    { path: 'src/nopatch.bin', reason: '' },
  ]);
});

test('filterUnread: 配列でなければ空', () => {
  assert.deepEqual(filterUnread(undefined, new Set(['src/a.ts']), []), []);
});

test('buildReviewBody: 承認を見送った理由のうち、スレッド・行数・読み残しを本文に書く', () => {
  const body = buildReviewBody({
    summary: '問題は見つかりませんでした。',
    inline: [],
    demoted: [],
    holds: [
      { kind: 'findings', count: 1 },
      { kind: 'threads', count: 2 },
      { kind: 'size', lines: 1200 },
      { kind: 'unread', count: 1 },
    ],
    unread: [{ path: 'src/a.ts', reason: '出力が途中で切れた' }],
    language: 'ja',
    meta: {},
  });
  assert.ok(body.includes('> 承認していない理由:'));
  assert.ok(body.includes('> - 前回までのレビューで指摘した 🔴 / 🟡 のスレッドが 2 件未解決です。'));
  assert.ok(body.includes('> - 変更が 1200 行あり、上限の 800 行を超えています'));
  assert.ok(body.includes('`k8owl:large` ラベル'));
  assert.ok(body.includes('> - 読み切れなかったファイルがあります（下の一覧）。'));
  assert.ok(body.includes('### 読み切れなかったファイル (1)\n\n- `src/a.ts` — 出力が途中で切れた'));
  assert.ok(!body.includes('🔴 / 🟡 が 1 件'));
});

test('buildReviewBody: 🔴/🟡 の指摘だけが理由なら、理由の欄を出さない', () => {
  const body = buildReviewBody({
    summary: '直してからマージしてください。',
    inline: [comment()],
    demoted: [],
    holds: [{ kind: 'findings', count: 1 }],
    language: 'ja',
    meta: {},
  });
  assert.ok(!body.includes('承認していない理由'));
});

test('buildReviewBody: 承認の判断に関わらなくても、読み切れなかったファイルは一覧にする', () => {
  const body = buildReviewBody({
    summary: '問題は見つかりませんでした。',
    inline: [],
    demoted: [],
    unread: [{ path: 'src/a.ts', reason: '' }],
    language: 'ja',
    meta: {},
  });
  assert.ok(!body.includes('承認していない理由'));
  assert.ok(body.includes('### 読み切れなかったファイル (1)\n\n- `src/a.ts`\n'));
});

test('sanitizeSuggestion: LEFT は落とし、誤ラップのフェンスは剥がす', () => {
  assert.equal(sanitizeSuggestion('const a = 1;', 'LEFT'), undefined);
  assert.equal(sanitizeSuggestion('', 'RIGHT'), undefined);
  assert.equal(sanitizeSuggestion('const a = 1;', 'RIGHT'), 'const a = 1;');
  assert.equal(sanitizeSuggestion('```suggestion\nconst a = 1;\n```', 'RIGHT'), 'const a = 1;');
  assert.equal(sanitizeSuggestion('```\nconst a = 1;\nconst b = 2;\n```\n', 'RIGHT'), 'const a = 1;\nconst b = 2;');
  // フェンスを含むが全体を包んでいない場合はそのまま
  assert.equal(sanitizeSuggestion('const s = `\\`\\`\\``;', 'RIGHT'), 'const s = `\\`\\`\\``;');
});

test('isNoopSuggestion: 現在の行と同一（末尾空白は無視）なら no-op', () => {
  assert.ok(isNoopSuggestion('const a = 1;', ['const a = 1;']));
  assert.ok(isNoopSuggestion('const a = 1;\n', ['const a = 1;  ']));
  assert.ok(!isNoopSuggestion('const a = 2;', ['const a = 1;']));
  assert.ok(!isNoopSuggestion('const a = 1;', ['const a = 1;', 'const b = 2;']));
});

test('filterResolvableRootIds: 変更ファイル or outdated のスレッドだけ resolve を許可', () => {
  const context = {
    sameAsLastReview: false,
    changedSinceLastReview: {
      baseSha: 'prev',
      files: [{ filename: 'src/a.ts', status: 'modified' }],
      truncated: false,
    },
    threads: [
      { rootId: 1, path: 'src/a.ts', isOutdated: false },
      { rootId: 2, path: 'src/b.ts', isOutdated: false },
      { rootId: 3, path: 'src/b.ts', isOutdated: true },
    ],
  } as Parameters<typeof filterResolvableRootIds>[1];
  const { allowed, skipped } = filterResolvableRootIds([1, 2, 3, 4], context);
  assert.deepEqual(allowed, [1, 3]);
  assert.deepEqual(
    skipped.map((entry) => entry.rootId),
    [2, 4],
  );
});

test('filterResolvableRootIds: 差分不明なら許可、同一 commit ならスキップ、context なしなら素通し', () => {
  const thread = { rootId: 1, path: 'src/a.ts', isOutdated: false };
  const base = { threads: [thread], changedSinceLastReview: null };
  const forcePush = { ...base, sameAsLastReview: false } as Parameters<typeof filterResolvableRootIds>[1];
  assert.deepEqual(filterResolvableRootIds([1], forcePush).allowed, [1]);
  const sameCommit = { ...base, sameAsLastReview: true } as Parameters<typeof filterResolvableRootIds>[1];
  assert.deepEqual(filterResolvableRootIds([1], sameCommit).allowed, []);
  assert.deepEqual(filterResolvableRootIds([1, 2], null).allowed, [1, 2]);
});

test('renderCommentBody: 絵文字付与と suggestion フェンス', () => {
  const body = renderCommentBody(comment({ suggestion: 'const b = 3;' }));
  assert.ok(body.startsWith('🟡 '));
  assert.ok(body.includes('```suggestion\nconst b = 3;\n```'));

  const nested = renderCommentBody(
    comment({ severity: 'suggestion', suggestion: '```md\nx\n```' }),
  );
  assert.ok(nested.includes('````suggestion'));
});

test('buildReviewBody: demote 一覧と meta マーカーを含む', () => {
  const body = buildReviewBody({
    summary: '問題は見つかりませんでした。',
    inline: [],
    demoted: [{ comment: comment({ severity: 'suggestion' }), reason: 'below min_severity' }],
    language: 'ja',
    meta: { sha: 'abc', instructions: 'default', model: 'sonnet' },
  });
  assert.ok(body.includes('<details>'));
  assert.ok(body.includes('その他の観察 (1)'));
  assert.ok(body.includes('- 🔵 `src/a.ts:2` — x が漏れています\n'));
  assert.match(body, /<!-- k8owl:meta \{"sha":"abc"/);
});

test('buildReviewBody: 投稿した指摘の件数を summary の前に 1 行で付ける', () => {
  const body = buildReviewBody({
    summary: '`parseDate` が UTC を考慮していません。直してからマージしてください。',
    inline: [comment({ severity: 'critical' }), comment({ severity: 'suggestion' }), comment({ severity: 'suggestion' })],
    demoted: [
      { comment: comment({ severity: 'warning' }), reason: 'line not in diff hunks' },
      { comment: comment({ severity: 'suggestion' }), reason: 'below min_severity' },
    ],
    language: 'ja',
    meta: {},
  });
  assert.ok(body.startsWith('🔴 1 · 🟡 1 · 🔵 2\n\n`parseDate` が UTC を考慮していません。'));
});

test('buildReviewBody: 投稿した指摘が 0 件なら件数の行を付けない', () => {
  const body = buildReviewBody({
    summary: '問題は見つかりませんでした。',
    inline: [],
    demoted: [{ comment: comment({ severity: 'suggestion' }), reason: 'below min_severity' }],
    language: 'ja',
    meta: {},
  });
  assert.ok(body.startsWith('問題は見つかりませんでした。'));
});

test('buildReviewBody: 行に付けられなかった 🔴/🟡 は畳まずに本文に出す', () => {
  const body = buildReviewBody({
    summary: '指摘 2 件',
    inline: [],
    demoted: [
      { comment: comment({ severity: 'critical', line: 40, body: 'SQL を連結しています' }), reason: 'line not in diff hunks' },
      { comment: comment({ severity: 'warning', path: 'src/b.ts', body: '例外が握りつぶされます' }), reason: 'inline post failed' },
      { comment: comment({ severity: 'suggestion', body: '名前を揃えられます' }), reason: 'line not in diff hunks' },
    ],
    language: 'ja',
    meta: {},
  });
  const [visible, folded] = body.split('<details>');
  assert.ok(visible!.includes('### 行に付けられなかった指摘 (2)'));
  assert.ok(visible!.includes('- 🔴 `src/a.ts:40` — SQL を連結しています\n'));
  assert.ok(visible!.includes('- 🟡 `src/b.ts:2` — 例外が握りつぶされます\n'));
  assert.ok(folded!.includes('その他の観察 (1)'));
  assert.ok(folded!.includes('- 🔵 `src/a.ts:2` — 名前を揃えられます'));
});

test('buildReviewBody: 反証された 🔴/🟡 や min_severity 未満の 🟡 は畳む', () => {
  const body = buildReviewBody({
    summary: '指摘なし',
    inline: [],
    demoted: [
      { comment: comment({ severity: 'critical', body: '誤検知' }), reason: 'refuted by verifier' },
      { comment: comment({ severity: 'warning', body: '設定で抑止' }), reason: 'below min_severity' },
    ],
    language: 'ja',
    meta: {},
  });
  assert.ok(!body.includes('行に付けられなかった指摘'));
  assert.ok(body.includes('その他の観察 (2)'));
  assert.ok(!body.includes('refuted by verifier'));
  assert.ok(!body.includes('below min_severity'));
});

test('buildReviewBody: en の見出しも英語で書く', () => {
  const body = buildReviewBody({
    summary: 'One finding.',
    inline: [],
    demoted: [{ comment: comment({ severity: 'warning', line: 40, body: 'Swallows the error' }), reason: 'line not in diff hunks' }],
    language: 'en',
    meta: {},
  });
  assert.ok(body.includes('### Findings not attached to a line (1)\n\n- 🟡 `src/a.ts:40` — Swallows the error'));
});

test('buildReviewBody: en では定型文も英語で書く', () => {
  const body = buildReviewBody({
    summary: 'One finding.',
    inline: [],
    demoted: [{ comment: comment({ severity: 'suggestion', body: 'Could share a helper' }), reason: 'below min_severity' }],
    reductions: ['left out the existing conversation'],
    holds: [
      { kind: 'threads', count: 1 },
      { kind: 'size', lines: 900 },
      { kind: 'unread', count: 1 },
    ],
    unread: [{ path: 'src/a.ts', reason: 'output was cut off' }],
    language: 'en',
    meta: {},
  });
  assert.ok(body.includes('> Not approving because:'));
  assert.ok(body.includes('### Files not read through (1)'));
  assert.ok(body.includes('<summary>Other notes (1)</summary>'));
  assert.ok(body.includes('ℹ️ This PR is large, so the review was given less context: left out the existing conversation'));
  assert.ok(!/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(body));
});

test('buildReviewBody: プロンプトを縮めたときは、縮めた内容を本文に書く', () => {
  const body = buildReviewBody({
    summary: '問題は見つかりませんでした。',
    inline: [],
    demoted: [],
    reductions: ['削除されたファイルと内容の変わらない rename を件数だけにまとめた', '解決済みスレッドとコメント履歴を省いた'],
    language: 'ja',
    meta: { sha: 'abc' },
  });
  assert.ok(
    body.includes(
      'ℹ️ この PR は大きいため、レビューに渡す情報を縮めました: ' +
        '削除されたファイルと内容の変わらない rename を件数だけにまとめた、解決済みスレッドとコメント履歴を省いた',
    ),
  );
  assert.ok(!buildReviewBody({ summary: '問題なし', inline: [], demoted: [], language: 'ja', meta: {} }).includes('ℹ️'));
});

test('buildReviewBody: サマリが長くて切り詰めても、縮めた旨は残る', () => {
  const body = buildReviewBody({
    summary: 'あ'.repeat(70000),
    inline: [],
    demoted: [],
    reductions: ['既存の会話を省いた'],
    language: 'ja',
    meta: { sha: 'abc' },
  });
  assert.ok(body.includes('…(truncated)'));
  assert.ok(body.includes('レビューに渡す情報を縮めました: 既存の会話を省いた'));
});

test('finding マーカーは parseFindingMarker で roundtrip し、strip で除去できる', () => {
  const body = renderCommentBody(comment({ severity: 'warning', confidence: 87 }));
  assert.deepEqual(parseFindingMarker(body), { severity: 'warning', confidence: 87 });
  assert.equal(parseFindingMarker('マーカーなし'), null);
  assert.ok(!stripFindingMarkers(body).includes('k8owl:finding'));
});

test('meta マーカーは extractLastReviewMeta で roundtrip する', () => {
  const sha = 'f'.repeat(40);
  const diff = 'a'.repeat(64);
  const body = buildReviewBody({
    summary: 'サマリ',
    inline: [],
    demoted: [],
    language: 'ja',
    meta: {
      sha,
      diff,
      instructions: 'default',
      model: 'sonnet',
      unthreadedFindings: 0,
      unread: ['src/a.ts', 'src/b.ts'],
    },
  });
  const reviews = [{ author: { login: 'k35o-bot' }, state: 'COMMENTED', body }];
  assert.deepEqual(extractLastReviewMeta(reviews, 'k35o-bot[bot]'), {
    sha,
    diff,
    state: 'COMMENTED',
    unthreadedFindings: 0,
    unread: ['src/a.ts', 'src/b.ts'],
  });
});

test('countUnthreadedFindings: 行に付けた指摘はスレッドになるので数えず、本文にだけ出した 🔴/🟡 を数える', () => {
  const inline = [comment({ severity: 'critical' })];
  const demoted = [
    { comment: comment({ severity: 'warning' }), reason: 'line not in diff hunks' },
    { comment: comment({ severity: 'warning' }), reason: REFUTED_REASON },
  ];
  assert.equal(countUnthreadedFindings(inline, demoted, true), 1);
  assert.equal(countUnthreadedFindings(inline, demoted, false), 2, 'inline の投稿に失敗して本文に回したとき');
});

const pendingThread = (overrides: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: 'PRRT_7',
  rootId: 7,
  path: 'src/a.ts',
  line: 2,
  isResolved: true,
  resolvedByOther: true,
  resolutionAccepted: false,
  isOutdated: false,
  byK8owl: true,
  severity: 'warning',
  repliesTruncated: false,
  comments: [],
  ...overrides,
});

test('filterResolutionChecks: 判定待ちのスレッドへの判定だけを残し、重複と理由のないものを落とす', () => {
  const threads = [
    pendingThread(),
    pendingThread({ id: 'PRRT_8', rootId: 8, resolvedByOther: false }),
    pendingThread({ id: 'PRRT_9', rootId: 9 }),
  ];
  const checks = filterResolutionChecks(
    [
      { root_id: 7, accept: false, reason: ' null チェックがまだありません ' },
      { root_id: 7, accept: true, reason: '重複' },
      { root_id: 8, accept: true, reason: 'k8owl が resolve したスレッド' },
      { root_id: 9, accept: true, reason: '   ' },
      { root_id: 404, accept: true, reason: '存在しないスレッド' },
      null,
    ],
    threads,
  );
  assert.deepEqual(checks, [
    { rootId: 7, threadId: 'PRRT_7', accept: false, reason: 'null チェックがまだありません' },
  ]);
});

test('filterResolutionChecks: 配列でなければ空', () => {
  assert.deepEqual(filterResolutionChecks(undefined, [pendingThread()]), []);
});

test('renderResolutionReply: 認めた返信には判定済みのマーカーを付け、認めない返信には付けない', () => {
  const accepted = renderResolutionReply({ accept: true, reason: '呼び出し元で検証しています。' }, 'ja');
  assert.equal(accepted, '確認しました。呼び出し元で検証しています。\n\n<!-- k8owl:resolution-accepted -->');
  const reopened = renderResolutionReply({ accept: false, reason: 'null チェックがまだありません。' }, 'ja');
  assert.equal(reopened, 'まだ解決していないため、未解決に戻しました。null チェックがまだありません。');
});
