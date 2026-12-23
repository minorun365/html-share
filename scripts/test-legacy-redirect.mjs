#!/usr/bin/env node
// 旧ドメインへの転送（cdk.json の context.legacyRedirect → functions/legacy-redirect.js）の回帰テスト。
//
//   - paths は prefixes より先に見て、転送先URLの始まりへ送る（クエリは付けない。旧 html-share と同じ）
//   - prefixes はクエリごと origin の同じパスへ 301 で送る
//   - /s/ はこのインスタンス自身も使う。自分の鍵で署名が合う URL は転送しない
//   - 設定が無ければ関所のコードは1バイトも変わらない（仕事用の挙動を守る）
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAuthFunction } from './load-auth-function.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shareKey = 'test-share-signing-key';
const legacyRedirect = {
  origin: 'https://old.example.net',
  prefixes: ['/s/', '/shared/'],
  paths: { '/public/old-drill-ad8d9fd6/': 'https://new.example.com/public/old-drill/', '/public/own-1234abcd/': '/public/own/', '/app/': '/' },
};
const handler = loadAuthFunction({ shareKey, ranges: [], legacyRedirect });
const plain = loadAuthFunction({ shareKey, ranges: [] });

function event(uri, querystring = {}) {
  return { viewer: { ip: '203.0.113.9' }, request: { uri, cookies: {}, querystring, headers: {}, method: 'GET' } };
}
function timed(key, slug = 'demo') {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  const sig = createHmac('sha256', key).update(`p:${expires}:${slug}`).digest('hex');
  return `/s/p/${expires}/${sig}/${slug}/index.html`;
}

// paths: 個別の転送先へ
{
  const res = await handler(event('/public/old-drill-ad8d9fd6/index.html'));
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, 'https://new.example.com/public/old-drill/index.html');
}
// paths: 転送先はこのインスタンス内のパスでもよい（10KB の上限対策）
{
  const res = await handler(event('/public/own-1234abcd/index.html'));
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, '/public/own/index.html');
}
// paths: 転送先はトップでもよい（旧 html-share の一覧 /app/ → 新しい一覧）
{
  const res = await handler(event('/app/index.html'));
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, '/index.html');
}
// prefixes: クエリごと旧ドメインへ
{
  const res = await handler(event('/shared/abc-12345678/index.html', { a: { value: '1' }, b: { value: 'x', multiValue: [{ value: 'x' }, { value: 'y' }] } }));
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, 'https://old.example.net/shared/abc-12345678/index.html?a=1&b=x&b=y');
}
// /s/: 他人の鍵で署名された URL は旧ドメインへ
{
  const uri = timed('another-key');
  const res = await handler(event(uri));
  assert.equal(res.statusCode, 301);
  assert.equal(res.headers.location.value, `https://old.example.net${uri}`);
}
// /s/: 自分の鍵で署名された URL は自分で処理する（本人用のページへ書き換える）
{
  const res = await handler(event(timed(shareKey)));
  assert.equal(res.statusCode, undefined, '転送しない');
  assert.equal(res.uri, '/pages/demo/index.html');
}
// 対象外のパスは関所へ（未ログインならログインへ 302）
{
  const res = await handler(event('/public/other/index.html'));
  assert.equal(res.uri, '/public/other/index.html');
  const login = await handler(event('/index.html'));
  assert.equal(login.statusCode, 302);
}
// 設定なしでは転送しない
{
  const res = await plain(event('/shared/abc-12345678/index.html'));
  assert.equal(res.statusCode, 403);
}
// スタックは設定が無いときに関所のコードへ触らない（仕事用の挙動を守る）
{
  const stack = readFileSync(path.join(ROOT, 'lib', 'my-briefs-stack.ts'), 'utf8');
  // 閲覧面を分けたインスタンスでは、橋渡しを足した後の関所（splitTemplate）の外側に挟む。分けていなければ splitTemplate は authTemplate そのもの
  assert.match(stack, /const splitTemplate = contentOrigin \? withContentSplit\(authTemplate, contentOrigin\) : authTemplate;/);
  assert.match(stack, /props\.legacyRedirect \? withLegacyRedirect\(splitTemplate, props\.legacyRedirect\) : splitTemplate/);
}

console.log('✅ 旧ドメインへの転送: paths・prefixes・/s/ の自分の署名の見分け・設定なしで素通し');
