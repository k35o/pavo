import assert from 'node:assert/strict';
import test from 'node:test';

import { sameLogin } from '../scripts/lib/bot.ts';
import {
  diffFingerprint,
  extractLastReviewMeta,
  findDigestUpdates,
  reviewBaseline,
  summarizeCompare,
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

const SHA_A = '1ccd45e77abc80ae230ebcff2c38306e53725b3a';
const SHA_B = 'c00c40f6a263b3d8c70b4527293d07cf1c07dd76';
const SHA_C = '8b50b8d805a1a38de7dc27dd6cdb11e7272ca9e5';
const SHA_D = 'fadaff11212aed121849f0a96cf680a5976f5962';

// k35o/html-nest の PR 89（k35o/k8owl の digest 更新）の patch
const HTML_NEST_89_PATCH = [
  '@@ -11,7 +11,7 @@ on:',
  ' jobs:',
  '   k8owl:',
  "     if: ${{ github.event_name != 'issue_comment' || startsWith(github.event.comment.body, '/k8owl') }}",
  `-    uses: k35o/k8owl/.github/workflows/review.yml@${SHA_A} # main`,
  `+    uses: k35o/k8owl/.github/workflows/review.yml@${SHA_B} # main`,
  '     with:',
  '       instructions: default,typescript',
  '     secrets: inherit',
].join('\n');

test('findDigestUpdates: reusable workflow の commit SHA だけが変わる更新を、リポジトリと前後の commit で返す', () => {
  assert.deepEqual(findDigestUpdates([HTML_NEST_89_PATCH]), [{ repo: 'k35o/k8owl', from: SHA_A, to: SHA_B }]);
});

test('findDigestUpdates: 版のコメントも変わる更新はリリースノートがあるので返さない', () => {
  const patch = [
    `-      - uses: actions/checkout@${SHA_A} # v4.1.0`,
    `+      - uses: actions/checkout@${SHA_B} # v4.2.0`,
  ].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), []);
});

test('findDigestUpdates: サブパスのある action はリポジトリ単位で返し、版のコメントがない pin も対象にする', () => {
  const patch = [
    `-      - uses: github/codeql-action/init@${SHA_A}`,
    `+      - uses: github/codeql-action/init@${SHA_B}`,
  ].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), [{ repo: 'github/codeql-action', from: SHA_A, to: SHA_B }]);
});

test('findDigestUpdates: 同じリポジトリの同じ更新が複数のファイル・行にあっても 1 つにまとめる', () => {
  const ci = [
    `-      - uses: actions/checkout@${SHA_A} # main`,
    `+      - uses: actions/checkout@${SHA_B} # main`,
  ].join('\n');
  const codeql = [
    `-      - uses: actions/checkout@${SHA_A} # main`,
    `-      - uses: github/codeql-action/init@${SHA_C} # main`,
    `-      - uses: github/codeql-action/analyze@${SHA_C} # main`,
    `+      - uses: actions/checkout@${SHA_B} # main`,
    `+      - uses: github/codeql-action/init@${SHA_D} # main`,
    `+      - uses: github/codeql-action/analyze@${SHA_D} # main`,
  ].join('\n');

  assert.deepEqual(findDigestUpdates([ci, codeql]), [
    { repo: 'actions/checkout', from: SHA_A, to: SHA_B },
    { repo: 'github/codeql-action', from: SHA_C, to: SHA_D },
  ]);
});

test('findDigestUpdates: commit SHA で pin していない参照は返さない', () => {
  const patch = [
    '-      - uses: actions/checkout@v4',
    '+      - uses: actions/checkout@v5',
    `-      - uses: docker://alpine@sha256:${'a'.repeat(64)}`,
    `+      - uses: docker://alpine@sha256:${'b'.repeat(64)}`,
    '-      - uses: ./.github/actions/setup',
    '+      - uses: ./.github/actions/setup-node',
  ].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), []);
});

test('findDigestUpdates: compare API のパスに入るので、`..` をリポジトリ名にした参照は返さない', () => {
  const patch = [`-    uses: k35o/..@${SHA_A}`, `+    uses: k35o/..@${SHA_B}`].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), []);
});

const RANGE = { repo: 'k35o/k8owl', from: SHA_A, to: SHA_B };

test('summarizeCompare: 新しい 30 件のコミットだけを古い順に残し、範囲全体の件数と比較結果を持つ', () => {
  const commits = Array.from({ length: 40 }, (_, i) => ({ sha: `sha-${i}`, commit: { message: `feat: change ${i}` } }));

  const { compare } = summarizeCompare(RANGE, { status: 'ahead', total_commits: 40, commits });

  assert.equal(compare?.status, 'ahead');
  assert.equal(compare?.totalCommits, 40);
  assert.equal(compare?.commits.length, 30);
  assert.deepEqual(compare?.commits[0], { sha: 'sha-10', message: 'feat: change 10' });
  assert.deepEqual(compare?.commits.at(-1), { sha: 'sha-39', message: 'feat: change 39' });
});

test('summarizeCompare: 1,000 文字を超えるコミットメッセージは切り詰めたことを示して切る', () => {
  const commits = [{ sha: 'sha-0', commit: { message: `feat: long\n\n${'a'.repeat(1500)}` } }];

  const { compare } = summarizeCompare(RANGE, { status: 'ahead', total_commits: 1, commits });

  assert.equal(compare?.commits[0]?.message, `feat: long\n\n${'a'.repeat(988)}…(truncated)`);
});

test('summarizeCompare: compare API を読めなかったときは compare を null にする', () => {
  assert.deepEqual(summarizeCompare(RANGE, null), { ...RANGE, compare: null });
});
