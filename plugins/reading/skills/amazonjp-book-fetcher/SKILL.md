---
name: amazonjp-book-fetcher
description: ログイン済みのChromeブラウザ(CDP)からAmazonの注文履歴ページ(紙書籍・Kindle)のDOMを抽出し、タイトル・著者名・取得日・取得方式(購入/Kindle+)をMarkdown等で出力するスキル。紙書籍の著者名のみopenBD APIで補完する(それ以外はAmazon自身のページから取得できる情報のみを使う)。ユーザーが「Amazonで買った本を取得して」「今月の購入書籍一覧を出して」と依頼した際に使用する。
---

# Amazon 購入書籍抽出スキル (Chrome CDP)

ログイン済みのChromeブラウザを通じてAmazon.co.jpの注文履歴およびKindleコンテンツ一覧から書籍データを抽出し、タイトル・著者名・取得日・取得方式の一覧を生成する。

## 設計意図

- **決定論的処理とLLM処理の分離**: 抽出ロジック(日付・ASINの特定、ページネーション)はスクリプトに固定し、LLMはスクリプトが出力したJSONの整形・書誌補完だけを担う。ブラウザ操作をLLMの都度の画面解釈に委ねると、件数が増えるほどトークン消費が増え結果も不安定になるため採用しない。
- **プライバシー境界**: Amazonの注文履歴ページには配送先・支払い方法・書籍以外の購入履歴などの機密情報が含まれる。ローカルのNode.jsプロセス内でISBN/ASIN・日付・タイトルだけを抽出し、それ以外はメモリ上で破棄する。外部に送信するのは紙書籍のISBN(openBDへの著者名補完のみ)で、それ以外のデータはどこにも送信しない。
- **保守性**: セレクタはAmazon.co.jpの現行マークアップに依存する。将来の画面変更で動かなくなった場合は `scripts/extract_from_chrome.mjs` 内のセレクタを直接修正する。
- **Claude in Chrome拡張は使えない**: `amazon.co.jp` へのナビゲーションは拡張機能側の安全上の制限でブロックされる(権限設定の問題ではなくツール自体のハードブロック)。そのため、Amazonを操作できる唯一の経路としてローカルのCDP接続を使う。
- **書誌APIはopenBDのみ**: Google Books APIは、匿名(APIキーなし)呼び出しのクォータが不安定で、かつKindleのASINは正規のISBNでないことが多く照会が当たらないケースも多いため採用しない。openBDはAPIキー不要で公式な利用制限の明記もなく、紙書籍の著者名補完に限って安定して使える。

## 前提条件
1. **Node.js 22以降**(npm依存なし。標準の `fetch` / `WebSocket` のみでCDPに接続する)。`node -v` で確認し、22未満ならアップデートを案内して中断する。
2. Amazon.co.jp にログイン済みのCDP専用Chromeプロファイルが用意されていること。プロファイル自体が未起動の場合は`scripts/extract_from_chrome.mjs`が自動的に起動を試みるが、そのプロファイルでのAmazon初回ログインだけは人間が一度だけ手動で行う必要がある(下記「初回セットアップ」参照)。
3. 外部APIはopenBD(紙書籍の著者名補完のみ)に限る。送信するデータは紙書籍のISBNのみとし、アカウント情報や購入金額などの個人データは一切送信しない。

## 初回セットアップ(人間が一度だけ行う: Amazonへのログイン)

普段使いのChromeとは別に、デバッグポートを開いた専用プロファイルのChromeを使う(普段使いのChromeのウィンドウ・タブ・ログイン状態には影響しない)。プロファイルは `cdp-profiles/<対象サービス名>` の階層で管理する(例: `cdp-profiles/amazon`)。将来、他サービスをCDPで操作するスキルを追加する場合も同じ親ディレクトリにサブディレクトリを増やすだけで済む。

このプロファイルのChromeプロセス自体の起動は、資格情報のやり取りを伴わない操作なので`scripts/extract_from_chrome.mjs`が自動的に行う(CDPに接続できない場合、下記と同じコマンドで起動を試み、接続可能になるまで待ってから処理を続ける)。人間が一度だけ行う必要があるのは、**起動したウィンドウでAmazon.co.jpに初回だけ手動でログインすること**だけである(Cookieがプロファイルに保存されるため、以降は再ログイン不要で、自動起動後そのままスキルが処理を続けられる)。

まだこのプロファイルでログインしたことがない場合は、以下のいずれかの方法で一度だけログインしておく。
- スキルを一度実行し、自動起動したChromeウィンドウでAmazon.co.jpにログインしてから、スキルを再実行する。
- または、下記コマンドで事前に手動起動してログインしておく。

### macOS
```sh
open -na "Google Chrome" --args \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.cdp-profiles/amazon" \
  --no-first-run \
  --no-default-browser-check
```

### Windows
```bat
"C:\Program Files\Google\Chrome\Application\chrome.exe" ^
  --remote-debugging-port=9222 ^
  --user-data-dir="%USERPROFILE%\cdp-profiles\amazon" ^
  --no-first-run ^
  --no-default-browser-check
```
Chromeのインストール先が異なる場合は `C:\Program Files (x86)\...` も確認する。`start chrome` 経由だと既存のChromeプロセスに吸収されフラグが無視される場合があるため、`chrome.exe` のフルパスを直接起動する。

### Linux
```sh
google-chrome \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.config/cdp-profiles/amazon" \
  --no-first-run \
  --no-default-browser-check \
  > /dev/null 2>&1 &
```
ディストリビューションによっては `google-chrome-stable` や `chromium-browser` / `chromium` の場合がある。

起動したウィンドウで一度Amazon.co.jpに手動でログインする(Cookieがプロファイルに保存されるため、以降は基本的に再ログイン不要)。

## 実行ワークフロー

### ステップ1: 書籍データの抽出
`scripts/extract_from_chrome.mjs` を実行する(ユーザーの既存タブには触れず、新規タブを開いて操作・後始末する)。CDPに接続できない場合は、このプロファイルで自動的にChromeの起動を試み、接続可能になるまで待ってから続行する(起動済みなら何もしない)。

```
node scripts/extract_from_chrome.mjs 2026-12   # 対象月を指定
node scripts/extract_from_chrome.mjs           # 省略時は直近30日
```

抽出対象と各フィールド:

1. **紙書籍・通常注文** (`https://www.amazon.co.jp/gp/your-account/order-history`): 注文カードから `orderDate` / `rawTitle` / `asin` を抽出し、ASINが10桁のISBN形式(数字9桁+数字またはX)のものに絞る。対象期間より古い日付に到達するか次ページが無くなるまでページ送りする。著者名はこの画面にないため `author: null`。
2. **Kindle本** (`https://www.amazon.co.jp/hz/mycd/digital-console/contentlist/booksAll/dateDsc/`): ASINごとの `content-title-{ASIN}` / `content-author-{ASIN}` / `content-acquired-date-{ASIN}` 要素から `orderDate` / `rawTitle` / `author` / `asin` を抽出する。日付ラベルが「レンタル日:」なら `isRental: true`(Kindle Unlimitedでのレンタル)、「取得日:」なら `false`。一覧は `#page-RIGHT_PAGE` のクリックによるページネーションで、対象期間より古い日付に到達するか最終ページまで進める。

CDP接続に失敗した場合は自動起動を試みた上で再度接続し(上記参照)、それでも接続できない場合や未ログイン画面が表示された場合、開いたタブ・WebSocket接続を後始末した上でエラー(`CDP_CONNECTION_FAILED` / `NOT_LOGGED_IN`)をJSONで返す。その場合はユーザーに、Chromeがインストールされているか確認するか、またはAmazon.co.jpにログインした状態にしてください、と案内して中断する。

### ステップ2: 紙書籍の著者補完(openBD)
紙書籍は `author: null` のため、ISBN(`asin`)をまとめて `https://api.openbd.jp/v1/get?isbn={ISBNのカンマ区切り}` に問い合わせ、`summary.author` を著者名とする。取得できない場合は `不明` とする。Kindleは画面から著者名を直接取得済みのため、この手順は行わない。

### ステップ3: 結果の出力
取得日の降順でソートする。出力形式(表形式/箇条書き/ファイル保存など)についてユーザーから指示がない場合は、出力前にどちらの形式を希望するか確認する(表形式は列幅の都合で長いタイトルが折り返され、ターミナルからのコピーがしにくい場合があるため)。

各項目のフィールド定義:

- 取得日: `orderDate` を `YYYY/MM/DD` 形式に変換する(Notionの日付プロパティへの貼り付けを想定)。
- 形式: `type` が `paper` なら「紙」、`kindle` なら「Kindle」。
- 取得方式: `paper` は常に「購入」。`kindle` は `isRental: true` なら「Kindle+」、`false` なら「購入」。
- タイトル: `rawTitle`。
- 著者: `kindle` は `author`。`paper` はステップ2で補完した著者名(取得できなければ `不明`)。

#### 表形式
| 取得日 | 形式 | 取得方式 | タイトル | 著者 | ASIN/ISBN |
| :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY/MM/DD | 紙 / Kindle | 購入 / Kindle+ | 書籍タイトル | 著者名 | XXXXXXXXXX |

#### 箇条書き形式
プロパティ単位でコピーしやすいよう、1項目ごとにYAML風のキー・値を1行ずつ並べる。

```yaml
- 取得日: YYYY/MM/DD
  形式: 紙 / Kindle
  取得方式: 購入 / Kindle+
  タイトル: 書籍タイトル
  著者: 著者名
  ASIN: XXXXXXXXXX
```

