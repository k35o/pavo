import type { Language } from './types.ts';

interface Messages {
  unanchoredHeading: (count: number) => string;
  otherNotes: (count: number) => string;
  heldHeading: string;
  heldByThreads: (count: number) => string;
  heldBySize: (lines: number, limit: number, label: string) => string;
  heldByUnread: string;
  unreadHeading: (count: number) => string;
  unreadNotOpened: string;
  unreadPartly: (seen: number, total: number) => string;
  unreadNoLog: string;
  resolutionAccepted: (reason: string) => string;
  resolutionReopened: (reason: string) => string;
  reapproved: string;
  reducedNotice: (reductions: string[]) => string;
  refutedNote: (note: string) => string;
  oversizeNotice: (shortSha: string) => string;
  learningSaved: (file: string, branch: string) => string;
  learningFailed: (failure: string) => string;
  learningBranchFailed: (branch: string) => string;
  learningForbidden: string;
  learningApiError: (detail: string) => string;
}

/** Fixed text k8owl posts on a pull request, per resolved language. */
export const MESSAGES: Record<Language, Messages> = {
  ja: {
    unanchoredHeading: (count) => `### 行に付けられなかった指摘 (${count})`,
    otherNotes: (count) => `その他の観察 (${count})`,
    heldHeading: '承認していない理由:',
    heldByThreads: (count) =>
      `前回までのレビューで指摘した 🔴 / 🟡 のスレッドが ${count} 件未解決です。` +
      'スレッドで対応を返信し、k8owl が確認して resolve すると承認を評価し直します。' +
      '自分で resolve したときは、`/k8owl` とコメントすると k8owl がその resolve を確認します。',
    heldBySize: (lines, limit, label) =>
      `変更が ${lines} 行あり、上限の ${limit} 行を超えています（lockfile と生成物は数えません）。` +
      `分けられない PR は \`${label}\` ラベルを付けて \`/k8owl\` とコメントしてください。`,
    heldByUnread: '読み切れなかったファイルがあります（下の一覧）。',
    unreadHeading: (count) => `### 読み切れなかったファイル (${count})`,
    unreadNotOpened: 'diff を開いていない',
    unreadPartly: (seen, total) => `diff を ${total} 行中 ${seen} 行しか読んでいない`,
    unreadNoLog: '実行ログがなく、diff を読んだか確かめられない',
    resolutionAccepted: (reason) => `確認しました。${reason}`,
    resolutionReopened: (reason) => `まだ解決していないため、未解決に戻しました。${reason}`,
    reapproved:
      '承認の条件をすべて満たしたため承認します。前回のレビューから PR の差分は変わっていないので、レビューし直していません。',
    reducedNotice: (reductions) =>
      `> ℹ️ この PR は大きいため、レビューに渡す情報を縮めました: ${reductions.join('、')}`,
    refutedNote: (note) => ` — 検証セッションの反証: ${note}`,
    oversizeNotice: (shortSha) =>
      `⚠️ この PR はレビューに渡す情報が大きすぎるため、k8owl はレビューしませんでした（head \`${shortSha}\`）。\n\n` +
      '変更ファイルの一覧と既存の会話を縮めても、claude-code-action に渡せる大きさに収まりませんでした。' +
      'PR を分けるか description を短くすると、次の push でレビューされます。',
    learningSaved: (file, branch) =>
      `\`${file}\`（\`${branch}\` ブランチ）に記録しました。以後のレビューに反映されます。`,
    learningFailed: (failure) => `この方針を learnings に保存しようとしましたが、失敗しました: ${failure}`,
    learningBranchFailed: (branch) =>
      `ブランチ \`${branch}\` を作成できませんでした（App の \`Contents: Read & write\` 権限を確認してください）`,
    learningForbidden: 'App の `Contents: Read & write` 権限が必要です',
    learningApiError: (detail) => `保存 API がエラーを返しました: ${detail}`,
  },
  en: {
    unanchoredHeading: (count) => `### Findings not attached to a line (${count})`,
    otherNotes: (count) => `Other notes (${count})`,
    heldHeading: 'Not approving because:',
    heldByThreads: (count) =>
      `${count} 🔴 / 🟡 thread(s) from earlier reviews are still unresolved. ` +
      'Reply in the thread once it is addressed; when k8owl checks and resolves it, approval is evaluated again. ' +
      'If you resolve a thread yourself, comment `/k8owl` so k8owl can check that resolution.',
    heldBySize: (lines, limit, label) =>
      `${lines} lines changed, over the limit of ${limit} (lockfiles and generated files are not counted). ` +
      `If the PR cannot be split, add the \`${label}\` label and comment \`/k8owl\`.`,
    heldByUnread: 'Some files were not read through (listed below).',
    unreadHeading: (count) => `### Files not read through (${count})`,
    unreadNotOpened: 'Diff not opened.',
    unreadPartly: (seen, total) => `Read only ${seen} of ${total} diff lines.`,
    unreadNoLog: 'No execution log to confirm the diff was read.',
    resolutionAccepted: (reason) => `Confirmed. ${reason}`,
    resolutionReopened: (reason) => `Reopened: this is not settled yet. ${reason}`,
    reapproved:
      "All approval conditions are met, so approving. The PR's own diff is unchanged since the last review, so it was not reviewed again.",
    reducedNotice: (reductions) =>
      `> ℹ️ This PR is large, so the review was given less context: ${reductions.join('; ')}`,
    refutedNote: (note) => ` — refuted on re-check: ${note}`,
    oversizeNotice: (shortSha) =>
      `⚠️ k8owl did not review this PR because its context is too large (head \`${shortSha}\`).\n\n` +
      'Even with the changed-file list and the existing conversation trimmed, it does not fit what claude-code-action can take. ' +
      'Split the PR or shorten the description, and the next push will be reviewed.',
    learningSaved: (file, branch) =>
      `Recorded in \`${file}\` (on the \`${branch}\` branch). Future reviews will follow it.`,
    learningFailed: (failure) => `Tried to save this as a learning, but it failed: ${failure}`,
    learningBranchFailed: (branch) =>
      `Could not create the \`${branch}\` branch (check that the App has \`Contents: Read & write\`)`,
    learningForbidden: 'The App needs `Contents: Read & write`',
    learningApiError: (detail) => `The contents API returned an error: ${detail}`,
  },
};
