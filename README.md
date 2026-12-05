# k8owl

[`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) をラップした reusable workflow と、レビュー観点をまとめた Markdown を 1 リポジトリに集約した、個人用の AI コードレビュー基盤。

レビューは caller 側で用意した GitHub App から投稿され、ユーザーがインラインコメントへ返信すると同じ App が会話で応答する。

Claude はレビューを直接投稿しない。**Claude は指摘の構造化 JSON を返すだけ**で、投稿・絵文字付与・APPROVE 判定・古い APPROVE の dismiss・スレッド resolve は k8owl のスクリプトが決定的に行う。このため Claude に許可されるツールは読み取り系（`Read` / `Grep` / `Glob` / `gh pr diff` / `gh pr view`）のみ。

## 使い方

target repo に、reusable workflow を呼ぶ caller workflow を 1 つ追加する。

```yaml
# .github/workflows/k8owl.yml
name: k8owl

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review_comment:
    types: [created]
  issue_comment: # zizmor: ignore[dangerous-triggers]
    types: [created]

permissions: {}

jobs:
  k8owl:
    # /k8owl コマンド以外の通常コメントで runner を起こさないための事前フィルタ
    if: ${{ github.event_name != 'issue_comment' || startsWith(github.event.comment.body, '/k8owl') }}
    uses: k35o/k8owl/.github/workflows/review.yml@main
    permissions:
      contents: read
    with:
      instructions: default,nextjs
    secrets:
      K35O_BOT_CLIENT_ID: ${{ secrets.K35O_BOT_CLIENT_ID }}
      K35O_BOT_PRIVATE_KEY: ${{ secrets.K35O_BOT_PRIVATE_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

k8owl が使う 3 つの secret だけを渡し、caller の他の secret は reusable workflow に届かない。workflow token に要るのは `contents: read` だけで、GitHub への書き込みはすべて App token で行う。`issue_comment` は `/k8owl` コマンドのために必要で、review.yml が OWNER / MEMBER / COLLABORATOR 以外のコメントを token の発行前に落とす（zizmor の `dangerous-triggers` を ignore しているのはこのため）。concurrency・fork スキップ・timeout・App token 発行は reusable workflow 側に集約されているので、caller の改善は k8owl 側の 1 コミットで全リポジトリに届く。

`@main` のままだと最新を追従する。固定したい場合は `@<commit-sha>` で 40 文字 SHA を指定する（Renovate 等が自動更新できる形）。review.yml は k8owl のスクリプトを自分と同じコミット（`job.workflow_sha`）から取り出すので、この 1 つの pin で実行される k8owl 全体が決まる。

caller の repo で Actions の Require lockfile ポリシーを有効にしている場合、review.yml が使う action は k8owl 側の `actions.lock` で検証される。lockfile を含まない古いコミットに pin していると、run は `startup_failure` で起動しない。

## セットアップ

### 1. GitHub App を作成

[GitHub App](https://github.com/settings/apps/new) を作成して、対象リポジトリにインストールする。slug 名は任意。

| 項目 | 設定 |
| --- | --- |
| Repository permissions | `Pull requests: Read & write`, `Contents: Read & write`（スレッド返信からの learnings 保存に使う）, `Issues: Read`, `Metadata: Read` |
| Webhook | 「Active」のチェックを外す（不要）。イベントの受け取りは caller workflow の `on:` が担うため、App の event subscription は使わない |

### 2. caller repo（または org）に secret を登録

| secret | 用途 |
| --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude Code Max OAuth token (`claude setup-token` で発行) |
| `K35O_BOT_CLIENT_ID` | GitHub App の Client ID (`Iv23...`) |
| `K35O_BOT_PRIVATE_KEY` | GitHub App の Private key (PEM 全体) |

Client ID / Private key は `actions/create-github-app-token` にだけ渡り、k8owl のスクリプトはそれが発行したインストールトークンと App slug だけを受け取る。トークンは App に付けた権限のうち `Pull requests: write`・`Issues: read`・`Contents: read` に絞って発行し、`Contents: write` はスレッド返信のイベントでだけ要求する。同じ App で Renovate などを動かしていて App 自体の権限が広くても、k8owl の実行にはこの範囲しか渡らない。

## トリガー

| きっかけ | 動作 |
| --- | --- |
| PR の open / push / reopen | フルレビュー（2 回目以降は前回レビュー以降の差分に重点） |
| draft → ready for review | フルレビュー（draft のうちはスキップ。`review_drafts: true` で解除） |
| PR コメントで `/k8owl` または `/k8owl review` | オンデマンド再レビュー。skip label や draft 状態より優先される |
| サイドバーから bot に re-request review | 再レビュー（App が reviewer に指名できる場合のみ。caller の `types` に `review_requested` を足す） |
| k8owl のインラインコメントへの返信 | スレッドで会話応答。修正を確認できたとき、または直さない理由が妥当なときはスレッドを resolve |

- `/k8owl` とスレッド返信は `author_association` が `OWNER` / `MEMBER` / `COLLABORATOR` のユーザーのみ受け付ける（public repo で第三者が bot を起動できないようにするため)
- Bot が sender のイベントは `allow_bots` に載った bot だけを通す。既定は `renovate` で、Renovate の PR はコメントだけのレビューを受ける（承認は持ち主が出す）。止めたいリポジトリは `allow_bots: ''` を書く（自 bot は常に除外)
- Renovate の PR では、description のリリースノートから破壊的な変更と、更新した GitHub Actions 自体の変化（権限・ランタイム・入出力・既定の挙動）を summary にまとめる（[`renovate.md`](instructions/renovate.md)。PR の作成者が `renovate` のときだけ読み込む）
- fork からの PR はスキップ（secrets が渡らないため)

## 観点

`instructions/` 配下の Markdown は 2 種類に分かれる。

- 常時ロード — [`system.md`](instructions/system.md)（レビューの進め方・信頼境界・severity rubric・読み切れなかったファイルの申告）と [`formatting.md`](instructions/formatting.md)（Markdown の書き方）。スレッド返信では [`conversation.md`](instructions/conversation.md) が persona になる
- opt-in 観点 — caller 側で `instructions: default,nextjs` のようにカンマ区切りで選ぶ

| 観点 | カバー範囲 | 継承 | スキル |
| --- | --- | --- | --- |
| [`default`](instructions/default.md) | バグ・可読性・テスト・ドキュメント・PR description との整合・**セキュリティ** | — | `security` |
| [`frontend`](instructions/frontend.md) | WCAG 2.2 の a11y・dialog と popover・フォーム・Core Web Vitals（LCP / INP / CLS）・Baseline | — | — |
| [`react`](instructions/react.md) | スキルの当てはめ方（React のバージョンと Compiler の確認）と指摘の重さ | `frontend` | `react` |
| [`nextjs`](instructions/nextjs.md) | Next.js 16 の App Router・Server / Client 境界・Cache Components・Server Functions・proxy | `frontend` + `react` | — |
| [`typescript`](instructions/typescript.md) | 型の抜け穴・ユニオン網羅性・erasable syntax・TypeScript 6 / 7 で消えたオプションと変わった既定値・7 への移行・`using` | — | — |
| [`node`](instructions/node.md) | ESM/CJS と `require(esm)`・type stripping・async・stream・child_process・標準 API・pnpm のサプライチェーン設定 | `typescript` | — |
| [`github-actions`](instructions/github-actions.md) | script injection・permissions と App token・`actions.lock` と SHA ピン・シェル堅牢性 | — | — |
| [`testing`](instructions/testing.md) | 振る舞いの検証・リテラルの期待値・テストダブル・安定性・過不足 | — | `testing` |

変更の要約（目的、ファイル別の変更の表、必要なら Mermaid の図）は観点ではなく、[`walkthrough.md`](instructions/walkthrough.md) で review の summary に常に添える。

依存関係は [`instructions/index.json`](instructions/index.json) で定義しており、`nextjs` を指定すると `frontend` + `react` も自動ロードされる。未知の観点名や `.md` の欠落は **エラーで落ちる**（黙って観点が欠けたままレビューしない）。

React、テスト、セキュリティの知識は、k8o が普段の実装でも使う [`k35o/claude-plugins`](https://github.com/k35o/claude-plugins) の `practices` プラグインのスキルを正本にしている。k8owl はこのリポジトリを `vendor/claude-plugins` に git submodule として取り込み、観点が `index.json` で指定したスキルの `SKILL.md` をプロンプトに添付する（スキル内の参照資料は Claude が `Read` で読む）。submodule のコミットは k8owl のコミットに含まれるので、caller の 1 つの pin でスキルの版も決まる。更新は Renovate が submodule の digest を上げる PR で取り込む。ローカルで CI を回すときは `git submodule update --init` で取り出しておく。

`./` で始まるエントリは対象リポジトリ内のファイルとして解決される: `instructions: default,./docs/review/backend.md` のように、fork せずにリポジトリ独自の観点を追加できる。注意: このファイルだけは **PR head の内容**が使われる（観点ファイルの追加・修正をその PR 自身で有効にするため）。観点ファイルを変更する PR は中身も diff としてレビューされる。

## レビューの動作

- 重要度は絵文字で表現: 🔴 Critical / 🟡 Warning / 🔵 Suggestion。良い実装を褒めるだけの指摘は出さない
- レビュー本文は、投稿した指摘の件数（`🔴 1 · 🟡 0 · 🔵 2`、0 件なら省略）、マージしてよいか・何を直すかの結論、折りたたんだ「確認した範囲」の順に並ぶ。件数の行は k8owl のスクリプトが実際に投稿した指摘から数える
- 各指摘には confidence (0-100) が自己採点され、**80 未満は投稿されない**。confidence は検証の到達度（反証を試みたか）に紐づけて採点される
- PR にリンクされた issue（closing references）とコミットメッセージがプロンプトに注入され、「issue の要件を満たしているか」「宣言されていない変更が紛れていないか」の判断材料になる
- `APPROVE` するかはモデルに判断させず、k8owl のスクリプトが次の条件で決める。すべて満たせば `APPROVE`（🔵 の指摘は APPROVE と同時に inline 投稿される）、1 つでも欠ければ `COMMENT` にして、スレッド・行数・読み残しが理由のときはそれを本文に書く
  1. PR の作成者がリポジトリの持ち主（`owner/repo` の `owner`）である。Renovate・リリース bot・他の人の PR は、条件に関係なく `COMMENT` だけ付ける（承認は持ち主が出す）
  2. 今回のレビューの 🔴 / 🟡 が 0 件。行に付けられなかった指摘や `min_severity` 未満で畳んだ指摘も数え、検証セッションに反証された指摘は数えない
  3. 前回までに k8owl が付けた 🔴 / 🟡 のスレッドがすべて resolve されている。k8owl 以外（作者など）が resolve したスレッドは、次のレビューで Claude が「指摘が直っているか」「直さない理由が妥当か」を判定し、認めたものだけを数える。認めたスレッドには根拠を返信し（以後は判定し直さない。返信の後に誰かが書き込んだら判定し直す）、認めなかったスレッドは未解決に戻して理由を返信する
  4. lockfile と生成物（`ignore` の glob に一致するファイル）を除いた変更行数（追加 + 削除）が 800 行以下。分けられない PR は `k8owl:large` label を付けると行数を問わない
  5. 読み残したファイルがない。読み残しは、Claude が「diff を最後まで読めなかった」と申告したファイル（`unread`）と、実行ログで `<path>.diff` を `Read` で最後の行まで読んでいないファイルを合わせたもの（再レビューでは、前回からの変更ファイルと前回の読み残しだけを確かめ、変更ファイルは interdiff を読み切れば足りる）。読み残しは承認の有無に関係なく本文に一覧で出す
- 次の 2 つの場面では、Claude でレビューし直さずに承認の条件だけを評価し直し、満たせば `APPROVE` する。前回のレビューが本文にだけ出した 🔴 / 🟡 の件数と読み残したファイルはマーカーに記録してあり、スレッド・行数・label は最新の状態を読む。PR 自身の差分が前回のレビューから変わっていれば何もしない（次のレビューに任せる）
  - スレッドへの返信を受けて、k8owl がそのスレッドを resolve したとき
  - base の取り込みや rebase だけの push で、PR 自身の差分が変わらずレビューを省いたとき（push で dismiss された承認がこれで戻る）
- `approve: false` で常に `COMMENT` にできる — **branch protection の承認数に k8owl を数えたくない場合はこれを使う**
- `k8owl:deep` label 付き PR では、レビュー後に**独立した検証セッション**が 🔴 / 🟡 の各指摘への反証を試みる。反証された指摘は「その他の観察」に降格され（反証理由付き）、判断できなかった指摘は投稿されない
- 新しいレビューの投稿後、同 bot の古い `APPROVED` レビューを dismiss する（投稿「後」なので、実行が失敗しても正当な承認が消えない）
- 機械的に適用できる小修正は GitHub の suggestion ブロック（1 クリックでコミット可能）として提案される。投稿前に検証され、現在のコードと同一の no-op suggestion や削除行への suggestion は落とされる
- suggestion で書けない修正には、`claude` CLI にそのまま渡せる Fix prompt が `<details>` で添付される
- 行アンカーが diff に載らない指摘はレビュー本文に移る（1 件の不正アンカーでレビュー全体が失われることはない）。🔴 / 🟡 は「行に付けられなかった指摘」として畳まずに出し、🔵 と `min_severity` 未満の指摘は「その他の観察」に折りたたむ
- 前回レビュー時の SHA をレビュー本文の不可視マーカーに記録し、push 時は**前回以降の差分に重点**を置く。前回からの interdiff もファイル別に渡される
- 前回のレビューで読み切れなかったファイルは、変わっていなくても次のレビューで全体を読ませる。読み残したファイルを記録していないマーカーからは差分レビューを始めず、フルレビューにする
- マーカーには PR 自身の差分の fingerprint（hunk の行番号を除いた patch のハッシュ）も記録する。base の取り込みや rebase だけの push で fingerprint が変わらなければ、再レビューせずに承認の条件だけを評価し直して run を終える。それでもレビューさせたいときは `/k8owl` とコメントする（`/k8owl` は差分が同じでも必ずレビューする）
- 解消が確認できた自分の過去指摘スレッドは自動で resolve される。ただし**そのスレッドのファイルが実際に変更された（またはスレッドが outdated になった）場合のみ** — コードが変わっていないのに「解消済み」と主張しても resolve されない
- デフォルトブランチの `CLAUDE.md` / `AGENTS.md` がプロンプトに注入され、プロジェクト規約としてレビュー基準に反映される（PR が規約ファイルを書き換えても、その PR 自身のレビュー基準は変わらない）
- 出力言語は gate が決める。`language: auto` では PR タイトルか description（HTML コメントを除く）にかなか漢字があれば日本語、なければ英語になり、レビュー本文・スレッド返信・k8owl が書く定型文がすべてその言語にそろう。Renovate の PR のように英語で立つ PR も日本語でレビューしたいリポジトリは `language: ja` で固定する
- プロンプトは claude-code-action に環境変数で渡るため、Linux の 1 変数あたりの上限（128KiB）より小さい予算に収める。大きな PR では次の順に縮め、縮めた内容をレビュー本文の末尾に書く。変更ファイルの全件の一覧はファイルで渡すので、Claude は省いた分も `Read` / `Grep` で読める
  1. 削除されたファイルと内容の変わらない rename を件数だけにまとめる
  2. 解決済みスレッドとコメント履歴を省く（未解決の自分の指摘は残す）
  3. 変更ファイルの一覧を先頭 100 件に絞る
  4. 既存の会話を省く
- それでも収まらない PR はレビューせず、その旨のコメントを 1 件だけ残して run を成功で終える（push のたびに同じコメントを更新する）

## 対象リポジトリ側の設定ファイル

caller workflow を触らずにリポジトリ側で調整したい場合、以下のファイルが読まれる。いずれも **デフォルトブランチの内容**が使われる（PR がレビュー設定を書き換えても、その PR 自身のレビューには効かない。設定変更はデフォルトブランチに merge されてから有効になる）。

- `.github/k8owl.json` — 設定。**workflow の inputs より優先**。未知のキーはエラーで落ちる（typo が黙ってデフォルト値に落ちない）

  ```json
  {
    "instructions": "default,typescript",
    "ignore": ["src/generated/**"],
    "language": "auto",
    "approve": false,
    "min_severity": "warning",
    "model": "sonnet",
    "review_drafts": false
  }
  ```

- `.github/k8owl.md` — 自由記述のリポジトリコンテキスト（`extra_prompt` と併用可）
- `.github/k8owl-learnings.md` — レビューのやり取りから蓄積される学習メモ。スレッドで「今後はこうして」と伝えると k8owl が追記し（App に `Contents: Read & write` が必要）、以後のレビューに反映される。自動追記の保存先は **`k8owl/learnings` ブランチ**（デフォルトブランチは「PR 必須」のルールセットで直コミットできないことが多いため）。読み込みは `k8owl/learnings` → デフォルトブランチの順で、手書きでデフォルトブランチに置いてもよい

## 入力リファレンス

| 入力 | デフォルト | 説明 |
| --- | --- | --- |
| `instructions` | `default` | カンマ区切りの観点名。依存は自動解決。`./` は対象 repo 相対 |
| `extra_prompt` | (なし) | リポジトリ固有の追加コンテキスト |
| `skip_label` | `k8owl:skip` | この label が付いていると k8owl をスキップ |
| `model` | `sonnet` | レビューに使うモデル。PR に `k8owl:deep` label が付くと `opus` に切り替わり、指摘の反証セッションも追加実行される |
| `language` | `auto` | 出力言語 (`auto` / `ja` / `en`) |
| `approve` | `true` | `false` で常に COMMENT（APPROVE を出さない） |
| `min_severity` | `suggestion` | inline 投稿する最低 severity。未満は本文に折りたたみ |
| `ignore_paths` | (なし) | レビュー対象外 glob の追加（lockfile 等の既定除外に加算） |
| `allow_bots` | `renovate` | PR をレビューする bot login の許可リスト（カンマ区切り）。空にすると bot の PR をすべてスキップ |
| `review_drafts` | `false` | draft PR もレビューする |

## レビューを止める

- PR 単位: `k8owl:skip` label（`skip_label` で変更可）。`/k8owl` コマンドは label より優先される
- 全体（kill switch）: org / repo の Actions variable `K8OWL_DISABLED` を `true` にすると、全実行が gate で即スキップされる
- 劣化した変更が `@main` に入ってしまったときのロールバック手順:
  1. `K8OWL_DISABLED=true` で全停止
  2. main を revert する。`@main` の caller はすぐ戻る。SHA pin の caller は、劣化した commit に pin を上げていればその pin を戻すか、revert 後の commit まで上げる
  3. 修正を merge してから variable を戻す

## バージョン管理と CI

- タグやリリース運用は持たず、ブランチか commit SHA で参照する。Renovate は SHA pin を `# main` の digest として追従する
- [`ci.yml`](.github/workflows/ci.yml) が型チェック（`tsc --noEmit`）と、index.json の整合・全観点組み合わせのプロンプト生成・gate / 投稿ロジックの単体テスト（`node --test`）を PR ごとに検証する。Node は `mise.toml` で固定したバージョンを mise で入れて使う。同じ PR で [zizmor](https://docs.zizmor.sh/) が workflow を監査し、指摘があれば落ちる（設計上必要なものは対象行の `# zizmor: ignore[...]` で除外し、理由をコメントに書く）
- `scripts/*.ts` は TypeScript のまま Node の type stripping（Node 22.18+ で標準有効）で直接実行される。ビルドステップ・ランタイム依存はない（`typescript` は型チェック用の devDependency のみ）
- [`credential-check.yml`](.github/workflows/credential-check.yml) が月次で App 鍵と OAuth token の疎通を確認し、失敗すると issue を立てる（トークン期限切れによる全リポジトリ同時停止を事前に検知）
- workflow が使う action は [`actions.lock`](.github/workflows/actions.lock)（`gh actions-lock` が生成する lockfile）でコミットを固定し、`uses:` はタグで書く。lockfile と workflow の食い違いは CI の verify action が検出する。ラップしている `claude-code-action` も Renovate で追従する（upstream はインジェクションサニタイザ等の防御を頻繁に更新するため、放置しない）

## セキュリティ

- **信頼境界**: PR description・コード・コメントはすべて「データ」としてフェンス付きでプロンプトに渡され、system.md がそれらの中の指示に従うことを禁止している。レビュー挙動を操作しようとする文章は 🔴 として報告される
- **最小ツール**: Claude に許可されるのは読み取り系ツールのみ。GitHub への書き込み（投稿・dismiss・resolve）はすべて k8owl のスクリプトが固定のエンドポイントに対して行う
- **設定ファイルの遮断**: `--setting-sources user` により、checkout した PR 内の `.claude/settings.json`（hooks = 任意コマンド実行）は読み込まれない。レビュー設定（`.github/k8owl.json` 等）はデフォルトブランチから読まれるため、PR が自分の審査基準を書き換えることもできない
- **checkout**: PR の head commit を `persist-credentials: false` で checkout する（`gh pr diff` が示すもの・`Read` が読むもの・inline コメントのアンカーが常に同一 commit になる）。`claude-code-action` 自身は App token を `.git/config` に書き込むため、Claude の `Read` / `Grep` から `.git/` 配下を deny している
- **APPROVE の扱い**: k8owl の APPROVE は branch protection の承認カウントに入る。k8owl が承認するのはリポジトリの持ち主が作った PR だけなので、持ち主以外の変更は必ず人の承認を通る。必須承認数を k8owl で満たしうる構成にしたくない場合は `approve: false` を設定する

## アーキテクチャ

### review path (`pull_request` / `/k8owl` / re-request)

1. `gate.ts` — イベント判定（draft / label / bot / association / kill switch）と設定解決（`.github/k8owl.json` > inputs > デフォルト）。全ロジックはユニットテスト済み
2. プリフライト — bot user の存在・App のインストール・PR 読み取り権限を Claude 実行前に検証（失敗は具体的なエラーで即 fail）
3. PR head を checkout
4. `collect-context.ts` — GraphQL で全スレッド（resolve 状態・人間の返信込み）・レビュー履歴・コメントを収集し、前回レビュー SHA をマーカーから復元、compare API で差分ファイルを特定。ファイル別 diff と変更ファイルの全件の一覧を runner の一時ディレクトリに書く。PR 自身の差分が前回のレビューから変わっていなければ、`reevaluate.ts` が承認の条件だけを評価し直して終える
5. `build-review-prompt.ts` — system + formatting + 観点 + repo 設定 + learnings + 会話コンテキスト + 出力要件を結合し、予算を超えれば変更ファイルの一覧と会話を段階的に縮める。縮めても収まらなければ `post-oversize-notice.ts` が PR にコメントを残し、以降の Claude 実行と投稿を飛ばす
6. `claude-code-action` — 読み取り専用ツールで diff とコードを調査し、`--json-schema` で検証された構造化 JSON（summary / comments / unread / resolved_comment_ids / resolution_checks）を返す
7. （`k8owl:deep` のみ）`build-verify-prompt.ts` + 2 回目の `claude-code-action` — 独立セッションが 🔴 / 🟡 の各指摘への反証を試み、verdict（confirmed / refuted / uncertain）を返す
8. `post-review.ts` — confidence・ignore・min_severity・アンカー検証・検証 verdict・suggestion 検証でフィルタし、承認の条件（作成者・🔴 / 🟡・スレッド・行数・読み残し）から `APPROVE` / `COMMENT` を決めて Review を 1 回だけ POST（422 時は本文へ退避して再送）。成功後に古い APPROVE を dismiss、ファイルが実際に変更されたスレッドのみ resolve、k8owl 以外が resolve したスレッドへの判定を返信（認めなければ未解決に戻す）、`$GITHUB_STEP_SUMMARY` にメトリクスを出力
9. 失敗時は `diagnose-claude-failure.ts` が claude-execution-output.json から実エラー本文を `::error::` / step summary に抽出し、PR に「実行が失敗した」コメントと run URL を残す（サイレント失敗しない）

### conversation path (`pull_request_review_comment`)

1. `gate.ts` — 返信であること・association を確認
2. PR head を checkout
3. `build-conversation-prompt.ts` — thread root が自 bot か確認し、スレッド全文 + 対象 diff_hunk + repo コンテキストからプロンプトを構築
4. `claude-code-action` — 構造化 JSON（body / resolve_thread / remember）を返す
5. `post-reply.ts` — 返信を POST（JSON は stdin 渡しで shell を経由しない）。修正を確認できたか、直さない理由が妥当ならスレッドを resolve し、`reevaluate.ts` で承認の条件を評価し直す。`remember` があれば learnings に追記

### dogfooding

[`.github/workflows/k8owl.yml`](.github/workflows/k8owl.yml) は **`@main` の k8owl** で自 PR をレビューする。`uses: ./` にしない理由: review.yml・scripts・instructions を書き換える PR が「書き換え後の自分」に審査されると、レビューを骨抜きにする変更をその変更自身が承認できてしまう。PR 版のコードは ci.yml が検証する。

## トラブルシュート

| 症状 | 原因と対処 |
| --- | --- |
| `App token cannot read <repo>` | App が対象リポジトリにインストールされていない |
| `App token cannot read PR` | App の `Pull requests: Read & write` 権限が欠けている |
| レビューが来ない（run は緑） | gate のスキップ理由が Actions ログの `::notice::` に出ている（draft / label / bot / association） |
| レビューが来ない（run が赤） | PR に失敗通知コメントが付く。run URL のログを確認 |
| `--json-schema was provided but Claude did not return structured_output` | Claude 実行自体の失敗。直後の失敗診断ステップの `::error::` / step summary に result の実エラー本文が出る。cost $0 かつ 1 turn なら `CLAUDE_CODE_OAUTH_TOKEN` の失効・無効を疑う |
| `Unknown instruction: xxx` | `instructions` の typo。既知の観点名はエラーメッセージに列挙される |
| スレッドに返信しても k8owl が応答しない（app-token ステップが `permissions requested are not granted` で失敗） | App の `Contents` 権限が Read のみ。返信のイベントでは `Contents: write` のトークンを要求するので、`Read & write` に変更する |
| 「レビューに渡す情報が大きすぎるため、k8owl はレビューしませんでした」とコメントが付く | 変更ファイルの一覧と会話を縮めても、プロンプトが予算に収まらなかった。PR を分けるか description を短くする。Actions ログの `::warning::` に縮めた内容が出る |
| 全リポジトリで一斉に止めたい | Actions variable `K8OWL_DISABLED=true` |
