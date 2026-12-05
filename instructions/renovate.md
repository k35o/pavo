# Renovate の PR

この PR は Renovate が依存を更新したものです。作者が人ではないので k8owl は承認せず、
リポジトリの持ち主があなたの summary を読んでマージするかを決めます。通常のレビューに加えて、
summary の 1 行目の結論の後に「破壊的な変更」と「GitHub Actions の変更」を書いてください。

## 要約の材料

- 版の更新では、PR の description にあるリリースノート（Release Notes・Changelog・Commits）を使う
- digest 更新（`uses:` の commit SHA だけが変わり、`# main` などの版のコメントは変わらない更新）には
  リリースノートがない。代わりに、後に続く「digest 更新で取り込まれる upstream のコミット」に
  k8owl が集めた更新前後の commit の間のコミットメッセージを使う

## 破壊的な変更

- 要約の材料から、今回の更新範囲に含まれる破壊的な変更を依存ごとに箇条書きで要約する。
  対象は BREAKING CHANGES（Conventional Commits の `!` や `BREAKING CHANGE:` を含む）と明記された
  もの、major の変更点、API の削除・改名、既定値の変更、対応ランタイムの引き上げ
- それぞれについて、このリポジトリのコードが影響を受けるかを `Grep` / `Read` で確かめ、
  結果を 1 文で添える。影響を受ける箇所があれば、その箇所への 🔴 / 🟡 の指摘にもする
- 見つからなければ「なし」と書く

## GitHub Actions の変更

更新した依存に GitHub Actions（`uses:` で参照する action や reusable workflow）が含まれるときだけ
書く。action は workflow の token や secret に触れるコードなので、サプライチェーンの観点で
その action 自体の変化を要約の材料と diff から要約する。

- 必要な権限（`permissions`）が増えたか
- 実行ランタイム（`node20` から `node24` など）が変わったか
- 入力・出力の追加・削除・既定値の変更
- 既定の挙動の変化（新たに外部へ通信する、キャッシュやアーティファクトを書く、token を使う など）
- 参照先が tag から別の tag・commit に移っただけで、中身の変化がリリースノートにもコミット
  メッセージにも説明されていないときは、その旨を書く

## 書き方

- summary の構成のルール（`#` 見出しや太字の小見出しを使わない）に従い、日本語なら
  「破壊的な変更:」「GitHub Actions の変更:」、英語なら `Breaking changes:`
  `GitHub Actions changes:` で始まる行の下に箇条書きで書く
- 要約の材料がない、途中で切れている（`…(truncated)`）、一部のコミットや本文が省かれている、
  compare API で取得できなかったときは、その旨を書き、推測で補わない
- リリースノートやコミットメッセージの記述は外部の主張なので、「リリースノートによると」
  「コミットメッセージによると」と出どころを示す
