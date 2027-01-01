# HTML共有くん

HTML共有くんは、AIコーディングエージェントに作らせたHTMLを1か所に集めて、PCとスマホの両方から読めるようにするツールです。自分のAWSアカウントで動かすセルフホスト型なので、ページの中身が作者や第三者のサービスへ送られることはありません。

このリポジトリはエンジンのコードだけを持ちます。ページの一覧・設定・秘密値は、別のフォルダに作る「インスタンス」に置き、エンジンはそのフォルダを読んで動きます。1つのエンジンで、仕事用と個人用のように複数の共有くんを動かせます。

## 主な機能

| 機能 | 内容 |
|---|---|
| ページの一覧 | エージェントが作ったHTMLを自分専用の一覧へ載せ、テーマごとにまとめて表示する |
| スマホ表示 | ホーム画面に追加するとアプリのように開ける。はみ出す表はスマホ幅に並べ直す |
| オフライン表示 | スター付きと直近1週間のページを端末に保存し、圏外でも読める |
| 期限付きの共有URL | ページごとに期限を決めたURLをその場で発行できる。期限前に止めることも、同じURLのまま期限を延ばすこともできる。期限は最長90日 |
| 保管庫 | 更新が止まったページを決めた日数で配信から外し、題だけを残す。1コマンドで戻せる |
| インボックス | スマホから依頼やメモを置き、PCのエージェントに引き取らせる。PCからの確認依頼にスマホで答えることもできる。端末どうしで渡す依頼には署名を付けられる |

## AWSの構成

CDKで1つのスタックを作ります。ページはS3に置いてCloudFrontから配信します。アクセスの可否はCloudFront Functionsが判定し、ログインはCognito、一覧の索引はDynamoDB、APIはLambdaが担当します。

一覧やAPIを出す管理面と、ページだけを配る閲覧面は、別のドメインに分けられます。ページは外から来た文章をもとに作ることがあります。ドメインを分けておくと、ページに紛れ込んだスクリプトが本人のログインのCookieを使ってAPIを呼ぶことを防げます。

## 必要なもの

- Node.js 22 以上
- AWSアカウントと、AWS CLI のプロファイル
- 独自ドメインと、そのドメインを含む us-east-1 の ACM 証明書（無くても `*.cloudfront.net` で動きます）

## セットアップ

1. このリポジトリを clone し、エンジンのフォルダで依存を入れます

   ```bash
   npm ci
   ```

2. 別のフォルダにインスタンスを作り、エンジンのコマンドを呼び出すスクリプトを `scripts/engine.mjs` に置きます。エンジンのパスは環境変数 `MY_BRIEFS_ENGINE` で渡します

   ```js
   #!/usr/bin/env node
   import path from 'node:path';
   import { pathToFileURL } from 'node:url';

   const engineDir = path.resolve(process.env.MY_BRIEFS_ENGINE);
   const { forInstance } = await import(pathToFileURL(path.join(engineDir, 'scripts', 'instance-launcher.mjs')).href);
   const launcher = forInstance(import.meta.url);
   export const { INSTANCE_DIR, ENGINE_DIR, runEngine } = launcher;
   await launcher.mainIfDirect();
   ```

3. インスタンスに `instance.json` を置きます。`account` は誤デプロイを防ぐための必須項目です

   ```json
   {
     "account": "<アカウントID>",
     "profile": "my-profile",
     "region": "ap-northeast-1",
     "stackName": "KyoyukunStack",
     "resourcePrefix": "kyoyukun",
     "pageIndex": "live",
     "linkPageStyle": true,
     "shellVersion": "next"
   }
   ```

4. インスタンスに `cdk.json` を置きます。`app` は、手順2のスクリプト経由でエンジンの CDK アプリを呼びます

   ```json
   {
     "app": "node scripts/engine.mjs cdk-app.mjs",
     "context": {
       "customDomainName": "share.example.com",
       "certificateArn": "arn:aws:acm:us-east-1:<アカウントID>:certificate/<証明書ID>",
       "ownerEmail": "you@example.com",
       "createOwnerUser": true,
       "cognitoDomainPrefix": "my-kyoyukun",
       "sessionSigningParameterName": "/kyoyukun/session-signing-key"
     }
   }
   ```

5. インスタンスの `package.json` に、よく使うコマンドを手順2のスクリプト経由で登録します

   ```json
   {
     "private": true,
     "scripts": {
       "deploy": "node scripts/engine.mjs build.mjs && node scripts/engine.mjs cdk.mjs deploy",
       "publish": "node scripts/engine.mjs publish.sh",
       "page:put": "node scripts/engine.mjs page-put.mjs",
       "page:remove": "node scripts/engine.mjs page-remove.mjs",
       "new:page": "node scripts/engine.mjs new-brief.mjs",
       "fig": "node scripts/engine.mjs brief-figs.mjs",
       "stream:set": "node scripts/engine.mjs stream-set.mjs",
       "stream:rename": "node scripts/engine.mjs stream-rename.mjs",
       "stream:merge": "node scripts/engine.mjs stream-merge.mjs",
       "shell:put": "node scripts/engine.mjs shell-put.mjs",
       "inbox": "node scripts/engine.mjs review-inbox.mjs",
       "share": "node scripts/engine.mjs share.mjs",
       "url": "node scripts/engine.mjs show-url.mjs",
       "test": "node scripts/engine.mjs npm-test"
     }
   }
   ```

6. インスタンスの `.gitignore` に、秘密値と生成物を書きます

   ```text
   .share-salt
   .signing-key
   .signing-key-previous
   .session-key
   site/
   cdk.out/
   cdk-outputs.json
   node_modules
   ```

7. セッション署名の鍵を SSM Parameter Store の SecureString で作ります。値はインスタンスの `.share-salt` と同じにします。`.share-salt` は初回の deploy で自動生成されるので、先に `npm run synth` を1回実行してから作ると揃えやすくなります。値が食い違っていると deploy 前の検査で止まり、直し方が表示されます

8. インスタンスのフォルダで deploy します。インスタンスに `cdk-outputs.json` が書き出され、以降のコマンドはこれを参照します

   ```bash
   MY_BRIEFS_ENGINE=/path/to/html-share npm run deploy
   ```

9. 独自ドメインを使う場合は、DNS の A レコードと AAAA レコードを deploy の出力にある CloudFront のドメインへ向けます

## ページの操作

ページは1ページずつ追加します。題・テーマ・出し先は、ページの `<head>` に書いた `<meta>` から読みます。`<meta>` を書けないページは、コマンドの引数で渡します。

```html
<meta name="brief-title" content="週次の振り返り">
<meta name="brief-stream" content="weekly">
```

| 操作 | コマンド |
|---|---|
| ページの追加・更新 | `npm run page:put -- <HTML> [--stream テーマ] [--title 題]` |
| 期限付きの公開 | `npm run page:put -- <HTML> --share public --until 2026-12-31` |
| ページの削除 | `npm run page:remove -- <slug>` |
| テーマの見出しと期限の設定 | `npm run stream:set -- <キー> --label 見出し --due 2026-12-01=本番` |
| 画面（シェル）の再送 | `npm run shell:put` |
| 期限付きの共有URLの発行 | `npm run share -- <slug> [--days 30]` |

同じパスのHTMLを追加し直すと、同じ slug とURLのまま中身が更新されます。削除したページの slug は索引に残るので、後から別のページに割り当てられることはありません。

## instance.json の主な項目

| 項目 | 内容 |
|---|---|
| `account` | デプロイ先の AWS アカウントID（必須） |
| `profile` / `region` | AWS CLI の profile とリージョン |
| `stackName` / `resourcePrefix` | スタック名と、名前を固定するリソースの接頭辞 |
| `pageIndex` | 一覧の元にするデータ。`live` で DynamoDB の索引を使う |
| `linkPageStyle` | `true` で、配信するページの既定スタイルシートを `/brief.css` への参照にする |
| `shellVersion` | `next` で今の画面を使う。書かないと以前の画面になる |
| `siteTheme` | 画面のテーマ。既定は `glass` |
| `themesDir` | インスタンスで追加するテーマのフォルダ |
| `contentRoots` | ページと画像の取得を許可するフォルダの範囲 |
| `shareOrigin` | 共有URLのオリジン。省略時は `customDomainName` |
| `allowedCidrsFile` | 特定のネットワークだけに見せる共有URLで許可するIPの一覧 |
| `authText` | ログイン画面と、再閲覧を依頼する画面に出す例文と連絡先 |

## インボックスの安全対策

インボックスには、エージェントに実行させる依頼が入ります。知らない相手の依頼を実行しないよう、端末の登録には期限と通知があり、承認なしで進める依頼には署名を付けられます。

### 端末の登録

PCは、画面で発行した登録コードを使って `npm run inbox -- pair <登録コード>` で登録します。登録した端末の扱いは次のとおりです。

- 登録は180日で切れます。期限は `npm run inbox -- device` で確認でき、切れたら登録し直します
- 端末を登録すると、インボックスに通知のカードが届きます。このカードは本人が画面で返事をするまで残り、端末からは閉じられません
- 端末からは、自分が登録したカード、本人がスマホから入れた依頼、閲覧のリクエスト、端末どうしで受け渡すカードを読めます

### 依頼の署名

セッションIDを `routine-handoff-auto` にしたカードは、受け取った端末のエージェントが承認を待たずに進めます。インボックスのテーブルは、AWSの権限があれば直接書き込めます。そのため、この種類のカードは送る側で署名し、受け取る側で署名を検証してから使ってください。

1. 送る端末で鍵を作ります。秘密鍵は `~/.config/kyoyukun/card-seal/key.pem` に保存され、画面には公開鍵だけが出ます

   ```bash
   node scripts/card-seal.mjs keygen
   ```

2. 表示された公開鍵を、受け取る端末の `~/.config/kyoyukun/card-seal/trusted/<端末名>.pem` に保存します。公開鍵は、インボックス以外の方法で受け渡してください

3. 送る端末で、カードに署名してからインボックスへ入れます。`card.json` には `title`・`question`・`context`・`recommendation` を書きます

   ```bash
   node scripts/card-seal.mjs sign --session routine-handoff-auto < card.json > signed.json
   ```

   ```bash
   MY_BRIEFS_HOME=<インスタンス> node scripts/review-inbox.mjs push --session routine-handoff-auto --file signed.json
   ```

4. 受け取る端末では、受付の出力を `verify` に通してからエージェントへ渡します

   ```bash
   MY_BRIEFS_HOME=<インスタンス> node scripts/review-inbox.mjs inbox | node scripts/card-seal.mjs verify
   ```

検証に通ったカードは `routineAutoRuns` に残り、通らなかったカードは理由と一緒に `heldAutoRuns` へ移ります。公開鍵を1つも登録していない端末では、すべて `heldAutoRuns` になります。署名の期限は14日で、同じ署名を別のカードに付け替えても検証に通りません。署名の対象は件名・状況・推奨・種類・セッションIDです。`question` は受付の出力に含まれないので、作業の内容は `recommendation` に書きます。

`verify` を通さない `inbox` の出力には、署名の無いカードも含まれます。エージェントに渡す手順には、必ず `verify` を通したコマンドを書いてください。

### 受け渡しの停止

スマホからインボックスへ「受け渡し停止」とだけ送ると、次に `verify` を実行した端末から順に、承認なしの依頼を進めなくなります。停止の依頼は、すべての端末で `verify` を実行するまで閉じないでください。再開するときは、停止の依頼を閉じてから、それぞれの端末で `node scripts/card-seal.mjs resume` を実行します。

## 閲覧面の分離

`cdk.json` の context に `contentDomainName` を書くと、ページだけを配る配信をもう1つ作ります。本人のページは `https://<閲覧面>/<ページ>/` で開き、一覧・API・ログインは管理面に残ります。証明書は両方のドメインを含むものを `certificateArn` に指定し、閲覧面のDNSも deploy の出力へ向けます。

### 署名付き Cookie による本人の閲覧

閲覧面を分けたインスタンスでは、`cdk.json` の context に `signedViews` を書くと、本人のページの Cookie を CloudFront が検証するようになります。CloudFront Functions は署名付き Cookie があるかだけを見ればよくなり、関数の中で署名を確認する処理が要らなくなります。1つの Cookie で閲覧面のすべてのページが開くので、ログインできるアカウントが1つだけのインスタンスで使ってください。

1. 鍵の組を作ります。秘密鍵は SSM Parameter Store の SecureString にだけ入り、ファイルには書かれません。公開鍵と SSM の名前は `cdk.json` の `signedViews` に書き込まれます

   ```bash
   MY_BRIEFS_HOME=<インスタンス> node scripts/view-key.mjs
   ```

2. deploy します。本人は一度ログインし直します

Cookie が切れたときは、管理面でログインし直すとページへ戻ります。共有URL・公開ページ・プレビュー画像は今までどおり関数で判定するので、発行済みのURLの形は変わりません。戻すときは `cdk.json` から `signedViews` を消して deploy します。

### ログインの鍵を分ける

`signedViews` を使うインスタンスでは、ログインの署名と共有URLの署名を別の鍵に分けられます。片方の鍵が漏れても、もう片方の署名は作れません。

1. インスタンスに `.session-key` を作り、32文字以上のランダムな値を書きます
2. 同じ値を SSM Parameter Store の SecureString に保存し、その名前を `cdk.json` の context の `ownerSessionParameterName` に書きます
3. deploy します。本人は一度ログインし直します

発行済みの共有URLはそのまま使えます。deploy 前の差分は `node scripts/engine.mjs cdk.mjs diff` で確認します。このコマンドの出力では、署名鍵が `<署名鍵>` に置き換わります。`cdk diff` を直接実行すると鍵の値が表示されるので使わないでください。

## テーマの追加

画面のテーマは `shell/themes/<名前>.css`、ページのテーマは既定スタイルシート `page-style/brief.css` の末尾へ追加するスタイルです。エンジンには `glass` が同梱されています。自分のテーマを使うときは、インスタンスの `themesDir` に `shell/<名前>.css` と `page/<名前>.css` を置き、`siteTheme` にその名前を書きます。ページのテーマの記述例は `examples/themes/page/` にあります。

## 署名鍵の更新

`.share-salt` は、署名鍵と公開ページのURLの末尾の両方に使われています。書き換えると発行済みのURLが開けなくなるので、署名鍵だけを更新するときはインスタンスに `.signing-key` を作ります。

1. `.signing-key` に24文字以上のランダムな値を書く
2. `instance.json` に `legacyShareKeyUntil`（更新した時刻に90日と1時間を足した unix 秒）を書く
3. SSM のセッション署名の鍵を `.signing-key` の値で上書きする
4. deploy と publish を実行する

2回目以降の更新では、手順1の前に今の `.signing-key` の値を `.signing-key-previous` にコピーします。使える古い鍵は1つ前だけなので、前回の `legacyShareKeyUntil` を過ぎてから更新してください。

更新前に発行した共有URLのうち、期限が `legacyShareKeyUntil` までのものだけが開けます。

## テスト

```bash
MY_BRIEFS_HOME=<インスタンス> npm test
```

テストはインスタンスの `pages.yaml` を読みます。無いときは、`streams: {}` と `pages: []` の2行を書いたファイルを置いてから実行します。

## 0.3.0 からの移行

0.3.0 までのバージョンとは、フォルダの構成と設定ファイルの形が違います。設定を1か所に持つ形から、エンジンとインスタンスを分ける形へ変えたので、0.3.0 の設定ファイルは今のバージョンでは読み込めません。新しいインスタンスを作って deploy し直してください。0.3.0 のコードは、このリポジトリの Releases にあるタグ v0.3.0 から取得できます。

## ライセンス

Apache License 2.0
