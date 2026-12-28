// 閲覧面への橋渡し（cdk.json の context.contentDomainName を書いたインスタンスだけが使う）。
//
// lib/my-briefs-stack.ts が auth.js の入口 handler を adminHandler へ改名し、このファイルを後ろへ足す
// （旧ドメインへの転送 functions/legacy-redirect.js と同じ組み立て）。設定が無いインスタンスには足さない。
//
// 閲覧面を分けたインスタンスでは、管理面（一覧・API・ログインのホスト）はページの中身を返さない。
//   /pages/<ページ>/…       … 本人確認のあと、閲覧面の受け渡しのURL（/_in/…）へ送る。閲覧面が閲覧用 Cookie を渡し、
//                              https://<閲覧面>/<ページ>/… を表示する。分ける前のブックマークも、このURLから同じページへ着く
//   /s/・/public/・/shared/ … 閲覧面の同じパスへ送る（分ける前に配ったURLを、配ったURLのまま開けるようにする）
//   /sign                   … 共有URLの署名を返す（閲覧面のページの上のバーが使う）
//
// ⚠️ 本人確認は auth.js の hasAccount・ownerOf・isOwner・isMe をそのまま使う。ここで判定を書き直さない。
var CONTENT_ORIGIN = '__CONTENT_ORIGIN__';
// 受け渡しのURLの期限（秒）。転送の1往復だけ生きていればよい。閲覧面（functions/content.js）は
// HANDOFF_MAX_SECONDS より先の期限を通さない
var HANDOFF_SECONDS = 60;

async function handler(event) {
  var request = event.request;
  var uri = request.uri;

  if (/^\/(s|public|shared)\//.test(uri)) return redirectTo(CONTENT_ORIGIN + uri);

  // 共有URLの署名。閲覧面のページの上のバー（別オリジン）が頼んでくる。署名鍵は閲覧面へ渡さず、ここで署名だけ返す。
  // 本人確認は Cookie で行い、応答を読めるのは閲覧面のオリジンだけ（CORS）。期限は90日まで（auth.js の決まりと同じ）
  if (uri === '/sign') {
    var q = request.querystring || {};
    var mode = q.m && q.m.value;
    var until = q.e && q.e.value;
    var slug = q.s && q.s.value;
    var signed = { statusCode: 400, body: {} };
    if ((mode === 'p' || mode === 'i') && /^[0-9]{10}$/.test(until || '') && /^[a-z0-9-]+$/.test(slug || '')) {
      var limit = Math.floor(Date.now() / 1000) + 90 * 86400 + 3600;
      // CloudFront Functions は引数の中の await を書けない（SyntaxError: await in arguments）。いったん変数へ受ける
      var signOwner = await ownerOf(slug);
      if (!hasAccount(request, signOwner)) signed.statusCode = 401;
      else if (parseInt(until, 10) > limit) signed.statusCode = 400;
      else {
        signed.statusCode = 200;
        signed.body = { signature: crypto.createHmac('sha256', SHARE_KEY).update(mode + ':' + until + ':' + slug).digest('hex') };
      }
    }
    return {
      statusCode: signed.statusCode,
      statusDescription: signed.statusCode === 200 ? 'OK' : 'Error',
      headers: {
        'content-type': { value: 'application/json; charset=utf-8' },
        'cache-control': { value: 'no-store' },
        'access-control-allow-origin': { value: CONTENT_ORIGIN },
        'access-control-allow-credentials': { value: 'true' },
        vary: { value: 'origin' },
      },
      body: { encoding: 'text', data: JSON.stringify(signed.body) },
    };
  }

  var page = uri.match(/^\/pages\/([a-z0-9-]+)(\/.*)?$/);
  if (page) {
    var rest = page[2] || '/';
    if (/\.\.|%2[ef]|%5c/i.test(rest)) return deny('');
    var owner = await ownerOf(page[1]);
    if (!hasAccount(request, owner)) return login(request, owner === 'both' ? null : owner);
    // 閲覧用 Cookie に載せるのは、いまログインしているアカウントだけ（w = 仕事、m = 個人）
    var accounts = (isOwner(request) ? 'w' : '') + (isMe(request) ? 'm' : '');
    var expires = String(Math.floor(Date.now() / 1000) + HANDOFF_SECONDS);
    var signature = crypto
      .createHmac('sha256', SESSION_KEY)
      .update('handoff:' + accounts + ':' + expires + ':' + page[1])
      .digest('hex');
    return redirectTo(CONTENT_ORIGIN + '/_in/' + accounts + '/' + expires + '/' + signature + '/' + page[1] + rest);
  }

  return adminHandler(event);
}
