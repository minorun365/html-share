# HTML共有くん

HTML共有くんは、AIコーディングエージェントに作らせたHTMLを1か所にためて、PCとスマホの両方から読めるようにするツールです。自分のAWSアカウントで動かすセルフホスト型なので、ページの中身が作者や第三者のサービスへ送られることはありません。

このリポジトリはコード（エンジン）だけを持ちます。ページの一覧・設定・秘密値は、別のフォルダに作る「インスタンス」に置き、エンジンはそのフォルダを読んで動きます。1つのエンジンで、仕事用と個人用のように複数の共有くんを動かせます。

## 主な機能

- ページの一覧：エージェントが作ったHTMLを自分専用の一覧へ載せ、テーマごとにまとめて表示する
- スマホ表示：ホーム画面に追加するとアプリのように開け、はみ出す表はスマホ幅に並べ直す。スター付きと直近1週間のページは端末に保存し、電波の無いところでも読める
- 期限付きの共有URL：ページごとに、期限を決めたURLをその場で発行できる。期限前に止めることも、配ったURLのまま期限を延ばすこともできる
- 保管庫：更新が止まったページを決めた日数で配信から外し、題だけを残す。要るときは1コマンドで戻せる
- インボックス：スマホから依頼やメモを置き、PCのエージェントに引き取らせる。PCからの確認依頼にスマホで答えることもできる

## AWSの構成

CDKで1つのスタックを作ります。ページはS3に置き、CloudFrontが配ります。アクセスの可否はCloudFront Functionsが判定し、ログインはCognito、一覧の索引はDynamoDB、APIはLambdaが受け持ちます。

一覧やAPIを出す管理面と、ページだけを配る閲覧面は、別のドメインに分けられます。ページは外から来た文章をもとに作ることがあるため、紛れ込んだスクリプトが本人としてAPIを呼べないよう、ログインのCookieを持つホストからページを離しておくためです。

## 必要なもの

- Node.js 22 以上
- AWSアカウントと、AWS CLI の profile
- 独自ドメインと、そのドメインを含む us-east-1 の ACM 証明書（無くても `*.cloudfront.net` で動きます）

## セットアップ

1. このリポジトリを clone し、エンジンのフォルダで依存を入れます

   ```bash
   npm ci
   ```

2. インスタンスのフォルダを別に作り、`scripts/engine.mjs` に、エンジンのコマンドを呼び出す小さなスクリプトを置きます。エンジンの場所は環境変数 `MY_BRIEFS_ENGINE` で渡します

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

3. インスタンスに `instance.json` を置きます。`account` は誤配備を防ぐための必須項目です

   ```json
   {
     "account": "<アカウントID>",
     "profile": "my-profile",
     "region": "ap-northeast-1",
     "stackName": "KyoyukunStack",
     "resourcePrefix": "kyoyukun",
     "pageIndex": "live",
     "linkPageStyle": true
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

5. インスタンスの `package.json` に、よく使うコマンドを手順2のスクリプト経由で並べます

   ```json
   {
     "private": true,
     "scripts": {
       "deploy": "node scripts/engine.mjs build.mjs && node scripts/engine.mjs cdk.mjs deploy",
       "publish": "node scripts/engine.mjs publish.sh",
       "page:put": "node scripts/engine.mjs page-put.mjs",
       "page:remove": "node scripts/engine.mjs page-remove.mjs",
       "stream:set": "node scripts/engine.mjs stream-set.mjs",
       "shell:put": "node scripts/engine.mjs shell-put.mjs",
       "share": "node scripts/engine.mjs share.mjs",
       "url": "node scripts/engine.mjs show-url.mjs",
       "test": "node scripts/engine.mjs npm-test"
     }
   }
   ```

6. インスタンスの `.gitignore` に、秘密値と生成物を入れます

   ```text
   .share-salt
   .signing-key
   site/
   cdk.out/
   cdk-outputs.json
   node_modules
   ```

7. セッション署名の鍵を SSM Parameter Store の SecureString で作ります。値はインスタンスの `.share-salt` と同じにします。`.share-salt` は初回の deploy で自動生成されるので、先に `npm run synth` を1回打ってから作ると揃えやすくなります。値が食い違うと、deploy の前の検査が止めて直し方を出します

8. インスタンスのフォルダで deploy します。`cdk-outputs.json` がインスタンスに書かれ、以降のコマンドがこれを読みます

   ```bash
   MY_BRIEFS_ENGINE=/path/to/html-share npm run deploy
   ```

9. 独自ドメインを使う場合は、DNS の A・AAAA を deploy の出力にある CloudFront のドメインへ向けます

## ページの載せ方

ページは1ページずつ載せます。題・テーマ・出し先は、ページの `<head>` に書いた `<meta>` から読みます。`<meta>` を書けないページは、コマンドの引数で渡します。

```html
<meta name="brief-title" content="週次の振り返り">
<meta name="brief-stream" content="weekly">
```

| やること | コマンド |
|---|---|
| ページを載せる・更新する | `npm run page:put -- <HTML> [--stream テーマ] [--title 題]` |
| 期限付きで公開する | `npm run page:put -- <HTML> --share public --until 2026-12-31` |
| ページを消す | `npm run page:remove -- <slug>` |
| テーマの見出しと期限 | `npm run stream:set -- <キー> --label 見出し --due 2026-12-01=本番` |
| 画面の部品を送り直す | `npm run shell:put` |
| 期限付きの共有URLを出す | `npm run share -- <slug> [--days 7]` |

同じパスのHTMLを載せ直すと、前と同じ slug とURLのまま中身が替わります。消したページの slug は索引に残るので、あとで別のページに付くことはありません。

## instance.json の主な項目

| 項目 | 内容 |
|---|---|
| `account` | デプロイ先の AWS アカウントID（必須） |
| `profile` / `region` | AWS CLI の profile とリージョン |
| `stackName` / `resourcePrefix` | スタック名と、名前を固定するリソースの接頭辞 |
| `pageIndex` | 一覧の正本。`live` で DynamoDB の索引を正本にする |
| `linkPageStyle` | `true` で、配る写しの既定スタイルシートを `/brief.css` への参照にする |
| `siteTheme` | 画面のテーマ。既定は `glass` |
| `themesDir` | インスタンスが足すテーマの置き場 |
| `contentRoots` | ページと画像を取ってよいフォルダの範囲 |
| `shareOrigin` | 共有URLの先頭。無ければ `customDomainName` |
| `allowedCidrsFile` | 特定のネットワークだけに見せる共有URLを使うときの、許可するIPの一覧 |
| `authText` | ログイン画面と再閲覧のお願いの画面に出す例文と連絡先 |

## 閲覧面を分ける

`cdk.json` の context に `contentDomainName` を書くと、ページだけを配る配信をもう1つ作ります。本人のページは `https://<閲覧面>/<ページ>/` で開き、一覧・API・ログインは管理面に残ります。証明書は両方のドメインを含むものを `certificateArn` に指定し、閲覧面のDNSも deploy の出力へ向けます。

### 本人の閲覧を CloudFront の署名付き Cookie にする

閲覧面を分けたインスタンスでは、`cdk.json` の context に `signedViews` を書くと、本人のページの Cookie を CloudFront が検証するようになります。CloudFront Functions は署名付き Cookie があるかだけを見るので、関数の中で署名を確かめる処理が要らなくなります。1つの Cookie で閲覧面のすべてのページが開くため、ログインできるアカウントが1つのインスタンスだけで使えます。

1. 鍵の組を作ります。秘密鍵は SSM Parameter Store の SecureString にだけ入り、ファイルには書かれません。公開鍵と SSM の名前は `cdk.json` の `signedViews` に書き込まれます

   ```bash
   MY_BRIEFS_HOME=<インスタンス> node scripts/view-key.mjs
   ```

2. deploy します。本人は一度ログインし直します

Cookie が切れたときは、管理面のログインを通ってページへ戻ります。共有URL・公開ページ・プレビュー画像は今までどおり関数で判定するので、配ったURLの形は変わりません。戻すときは `cdk.json` から `signedViews` を消して deploy します。

## テーマを足す

画面のテーマは `shell/themes/<名前>.css`、ページのテーマは既定スタイルシート `page-style/brief.css` の後ろへ足す節です。エンジンには `glass` が入っています。自分のテーマを使うときは、インスタンスの `themesDir` に `shell/<名前>.css` と `page/<名前>.css` を置き、`siteTheme` にその名前を書きます。ページのテーマの書き方は `examples/themes/page/` に例があります。

## 署名鍵を替える

`.share-salt` は、署名鍵と公開ページのURLの末尾の両方に使われています。書き換えると配ったURLが開けなくなるので、署名鍵だけを替えるときはインスタンスに `.signing-key` を作ります。

1. `.signing-key` に24文字以上のランダムな値を書く
2. `instance.json` に `legacyShareKeyUntil`（替えた時刻に30日と1時間を足した unix 秒）を書く
3. SSM のセッション署名の鍵を `.signing-key` の値で上書きする
4. deploy と publish を打つ

替える前に配った共有URLは、期限が `legacyShareKeyUntil` までのものだけ開けます。

## テスト

```bash
MY_BRIEFS_HOME=<インスタンス> npm test
```

## 0.3.0 から移るとき

0.3.0 までの版とは、フォルダの構成と設定ファイルの形が違います。設定を1か所に持つ形から、エンジンとインスタンスを分ける形へ変えたためで、0.3.0 の設定ファイルをそのまま読む道はありません。新しいインスタンスを作って deploy し直してください。0.3.0 のコードは、このリポジトリの Releases（タグ v0.3.0）から取り出せます。

## ライセンス

Apache License 2.0
