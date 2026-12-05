import assert from 'node:assert/strict';
import test from 'node:test';

import { sameLogin } from '../scripts/lib/bot.ts';
import {
  diffFingerprint,
  extractLastReviewMeta,
  reviewBaseline,
  summarizeThreads,
} from '../scripts/collect-context.ts';

// GraphQL は Bot の login を `[bot]` サフィックスなしで返す（REST は付き）。
// フィクスチャは実 API に合わせてサフィックスなしにしてある。
const BOT_NAME = 'k35o-bot[bot]';

test('sameLogin は GraphQL / REST の表記差を吸収する', () => {
  assert.ok(sameLogin('k35o-bot', 'k35o-bot[bot]'));
  assert.ok(sameLogin('k35o-bot[bot]', 'k35o-bot[bot]'));
  assert.ok(sameLogin('k35o-bot', 'k35o-bot'));
  assert.ok(!sameLogin('renovate', 'k35o-bot[bot]'));
  assert.ok(!sameLogin(null, 'k35o-bot[bot]'));
});

test('extractLastReviewMeta: サフィックスなし login の bot レビューからマーカーを拾う', () => {
  const reviews = [
    { author: { login: 'k35o-bot' }, state: 'COMMENTED', body: 'old <!-- k8owl:meta {"sha":"aaaaaaa"} -->' },
    { author: { login: 'k8o' }, state: 'COMMENTED', body: 'human <!-- k8owl:meta {"sha":"1234abc"} -->' },
    {
      author: { login: 'k35o-bot' },
      state: 'DISMISSED',
      body: 'new <!-- k8owl:meta {"sha":"bbbbbbb","diff":"f00d","unthreadedFindings":1,"unread":["src/a.ts"]} -->',
    },
  ];
  assert.deepEqual(extractLastReviewMeta(reviews, BOT_NAME), {
    sha: 'bbbbbbb',
    diff: 'f00d',
    state: 'DISMISSED',
    unthreadedFindings: 1,
    unread: ['src/a.ts'],
  });
  assert.equal(extractLastReviewMeta([], BOT_NAME), null);
  assert.equal(
    extractLastReviewMeta([{ author: { login: 'k35o-bot' }, body: 'no marker' }], BOT_NAME),
    null,
  );
});

test('extractLastReviewMeta: 記録していない項目や形の違う値は null にする', () => {
  const reviews = [
    {
      author: { login: 'k35o-bot' },
      state: 'COMMENTED',
      body: '<!-- k8owl:meta {"sha":"aaaaaaa","unthreadedFindings":"0","unread":-1} -->',
    },
  ];
  assert.deepEqual(extractLastReviewMeta(reviews, BOT_NAME), {
    sha: 'aaaaaaa',
    diff: null,
    state: 'COMMENTED',
    unthreadedFindings: null,
    unread: null,
  });
});

test('extractLastReviewMeta: 読み残しを件数だけで記録したマーカーは、どのファイルか分からないので null にする', () => {
  const reviews = [
    {
      author: { login: 'k35o-bot' },
      state: 'COMMENTED',
      body: '<!-- k8owl:meta {"sha":"aaaaaaa","unthreadedFindings":0,"unread":6} -->',
    },
  ];
  assert.equal(extractLastReviewMeta(reviews, BOT_NAME)?.unread, null);
});

const lastMeta = {
  sha: 'aaaaaaa',
  diff: 'f00d',
  state: 'COMMENTED',
  unthreadedFindings: 0,
  unread: ['src/types.ts', 'src/removed.ts'],
};

test('reviewBaseline: 前回の読み残しのうち、今の diff にあるファイルだけを引き継ぐ', () => {
  assert.deepEqual(reviewBaseline(lastMeta, 'aaaaaaa', new Set(['src/types.ts', 'src/a.ts'])), {
    lastReviewedSha: 'aaaaaaa',
    sameAsLastReview: true,
    previouslyUnread: ['src/types.ts'],
  });
  assert.equal(reviewBaseline(lastMeta, 'bbbbbbb', new Set()).sameAsLastReview, false);
});

test('reviewBaseline: 何を読み残したか記録していないレビューは、差分レビューの起点にしない', () => {
  const full = { lastReviewedSha: null, sameAsLastReview: false, previouslyUnread: [] };
  assert.deepEqual(reviewBaseline({ ...lastMeta, unread: null }, 'aaaaaaa', new Set(['src/types.ts'])), full);
  assert.deepEqual(reviewBaseline(null, 'aaaaaaa', new Set(['src/types.ts'])), full);
});

test('extractLastReviewMeta: commit 形式でない sha のマーカーは無視して古い正当なマーカーに戻る', () => {
  // レビュー本文は後から編集できるため、compare API のパスに流れる sha は形式検証する
  const reviews = [
    { author: { login: 'k35o-bot' }, body: '<!-- k8owl:meta {"sha":"aaaaaaa"} -->' },
    { author: { login: 'k35o-bot' }, body: '<!-- k8owl:meta {"sha":"../../evil"} -->' },
  ];
  assert.equal(extractLastReviewMeta(reviews, BOT_NAME)?.sha, 'aaaaaaa');
});

const FILE = {
  filename: 'src/a.ts',
  status: 'modified',
  patch: '@@ -10,3 +10,4 @@ export function a() {\n const x = 1;\n+const y = 2;\n return x;',
};

test('diffFingerprint: base の変更で hunk の行番号だけがずれても同じ値になる', () => {
  const rebased = { ...FILE, patch: FILE.patch.replace('@@ -10,3 +10,4 @@', '@@ -42,3 +42,4 @@') };
  assert.equal(diffFingerprint([FILE]), diffFingerprint([rebased]));
});

test('diffFingerprint: ファイルの並び順に左右されない', () => {
  const other = { filename: 'src/b.ts', status: 'added', patch: '@@ -0,0 +1 @@\n+export {};' };
  assert.equal(diffFingerprint([FILE, other]), diffFingerprint([other, FILE]));
});

test('diffFingerprint: 追加行の中身が変われば値も変わる', () => {
  const edited = { ...FILE, patch: FILE.patch.replace('const y = 2;', 'const y = 3;') };
  assert.notEqual(diffFingerprint([FILE]), diffFingerprint([edited]));
});

test('diffFingerprint: patch のないファイルは blob の SHA で見分ける', () => {
  const binary = { filename: 'logo.png', status: 'modified', sha: 'aaa' };
  assert.notEqual(diffFingerprint([binary]), diffFingerprint([{ ...binary, sha: 'bbb' }]));
});

test('summarizeThreads: byK8owl / isBot がサフィックスなし login でも立ち、切り詰めを記録する', () => {
  const threads = [
    {
      isResolved: false,
      isOutdated: false,
      path: 'src/a.ts',
      line: 3,
      originalLine: 3,
      comments: {
        totalCount: 12,
        nodes: [
          { databaseId: 101, author: { login: 'k35o-bot' }, body: '指摘' },
          { databaseId: 102, author: { login: 'k8o' }, body: '返信' },
        ],
      },
    },
    {
      isResolved: true,
      isOutdated: true,
      path: 'src/b.ts',
      line: null,
      originalLine: 9,
      comments: {
        totalCount: 1,
        nodes: [{ databaseId: 201, author: { login: 'k35o-bot' }, body: '解決済み' }],
      },
    },
  ];
  const { threads: shaped, dropped } = summarizeThreads(threads, BOT_NAME);
  assert.equal(dropped, 0);
  assert.equal(shaped[0]!.byK8owl, true);
  assert.equal(shaped[0]!.rootId, 101);
  assert.equal(shaped[0]!.repliesTruncated, true);
  assert.equal(shaped[0]!.comments[0]!.isBot, true);
  assert.equal(shaped[0]!.comments[1]!.isBot, false);
  // 解決済みスレッドは 1 コメントの要約に圧縮され、outdated は originalLine にフォールバック
  assert.equal(shaped[1]!.isResolved, true);
  assert.equal(shaped[1]!.line, 9);
  assert.equal(shaped[1]!.comments.length, 1);
});

const WARNING_MARKER = '<!-- k8owl:finding {"severity":"warning","confidence":90} -->';

const resolvedThread = ({
  resolvedBy,
  comments,
  latest,
}: {
  resolvedBy: string | null;
  comments: { login: string; body: string }[];
  latest?: { login: string; body: string };
}) => ({
  id: 'PRRT_1',
  isResolved: true,
  isOutdated: false,
  resolvedBy: resolvedBy === null ? null : { login: resolvedBy },
  path: 'src/a.ts',
  line: 3,
  originalLine: 3,
  comments: {
    totalCount: comments.length,
    nodes: comments.map(({ login, body }, i) => ({ databaseId: 400 + i, author: { login }, body })),
  },
  latest: {
    nodes: [latest ?? comments.at(-1)!].map(({ login, body }) => ({ author: { login }, body })),
  },
});

test('summarizeThreads: resolvedBy が k8owl 以外の login なら resolvedByOther、null（App が resolve）なら k8owl の resolve とみなす', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const { threads } = summarizeThreads(
    [
      resolvedThread({ resolvedBy: 'k8o', comments: [root] }),
      resolvedThread({ resolvedBy: null, comments: [root] }),
      resolvedThread({ resolvedBy: 'k35o-bot', comments: [root] }),
    ],
    BOT_NAME,
  );
  assert.deepEqual(
    threads.map((thread) => thread.resolvedByOther),
    [true, false, false],
  );
  assert.equal(threads[0]!.id, 'PRRT_1');
});

test('summarizeThreads: 最後のコメントが k8owl の受理マーカーのときだけ判定済みにする', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const reason = { login: 'k8o', body: '呼び出し元で検証しているので直しません' };
  const accepted = { login: 'k35o-bot', body: '確認しました: 呼び出し元で検証しています\n\n<!-- k8owl:resolution-accepted -->' };
  const isAccepted = (comments: { login: string; body: string }[]): boolean =>
    summarizeThreads([resolvedThread({ resolvedBy: 'k8o', comments })], BOT_NAME).threads[0]!.resolutionAccepted;
  assert.ok(isAccepted([root, reason, accepted]));
  assert.ok(!isAccepted([root, reason, accepted, { login: 'k8o', body: 'やはり別の理由です' }]));
  assert.ok(!isAccepted([root, { login: 'k8o', body: '<!-- k8owl:resolution-accepted -->' }]));
  assert.ok(!isAccepted([root, reason]));
});

test('summarizeThreads: 返信が多くて途中までしか取れなくても、最後のコメントで判定済みかを見る', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const { threads } = summarizeThreads(
    [
      resolvedThread({
        resolvedBy: 'k8o',
        comments: [root, { login: 'k8o', body: '直しません' }],
        latest: { login: 'k35o-bot', body: '確認しました\n\n<!-- k8owl:resolution-accepted -->' },
      }),
    ],
    BOT_NAME,
  );
  assert.equal(threads[0]!.resolutionAccepted, true);
});

test('summarizeThreads: 判定待ちのスレッドは会話を圧縮せず、他の解決済みスレッドより先に残す', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const { threads } = summarizeThreads(
    [
      resolvedThread({ resolvedBy: null, comments: [root, { login: 'k8o', body: '直しました' }] }),
      resolvedThread({ resolvedBy: 'k8o', comments: [root, { login: 'k8o', body: '直さない理由' }] }),
    ],
    BOT_NAME,
  );
  assert.equal(threads[0]!.resolvedByOther, true);
  assert.equal(threads[0]!.comments.length, 2);
  assert.equal(threads[1]!.comments.length, 1);
});

const threadWithRoot = (login: string, body: string) => ({
  isResolved: false,
  isOutdated: false,
  path: 'src/a.ts',
  line: 3,
  originalLine: 3,
  comments: { totalCount: 1, nodes: [{ databaseId: 301, author: { login }, body }] },
});

test('summarizeThreads: k8owl のスレッドは root コメントのマーカーから severity を読み、本文からは消す', () => {
  const { threads } = summarizeThreads(
    [threadWithRoot('k35o-bot', '🟡 例外が握りつぶされます\n\n<!-- k8owl:finding {"severity":"warning","confidence":90} -->')],
    BOT_NAME,
  );
  assert.equal(threads[0]!.severity, 'warning');
  assert.equal(threads[0]!.comments[0]!.body, '🟡 例外が握りつぶされます');
});

test('summarizeThreads: マーカーのないスレッド、廃止した praise、他人のスレッドは severity を持たない', () => {
  const { threads } = summarizeThreads(
    [
      threadWithRoot('k35o-bot', '🔴 マーカー導入前の指摘'),
      threadWithRoot('k35o-bot', '👍 <!-- k8owl:finding {"severity":"praise","confidence":90} -->'),
      threadWithRoot('k8o', '<!-- k8owl:finding {"severity":"critical","confidence":95} -->'),
    ],
    BOT_NAME,
  );
  assert.deepEqual(
    threads.map((thread) => thread.severity),
    [null, null, null],
  );
});
