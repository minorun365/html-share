// 旧ドメインへの転送（cdk.json の context.legacyRedirect を書いたインスタンスだけが使う）。
//
// 独自ドメインを別の配信から引き継いだとき、前の持ち主が配った古いリンクを生かすための部品。
// lib/my-briefs-stack.ts が auth.js の入口 handler を gateHandler へ改名し、このファイルを後ろへ足す。
// 設定が無いインスタンス（仕事用）には足さないので、関所のコードは1バイトも変わらない。
//
//   paths    … 「旧パスの始まり → 転送先の始まり」。いちばん先に見る（別の場所へ移したページ用）。
//              転送先は https の URL か、このインスタンス内のパス（/public/new/）。CloudFront Function は
//              10KB までなので、自分のドメインへの転送はパスで書くと短く済む
//   prefixes … このパスで始まるアクセスを、クエリごと origin の同じパスへ 301 で送る
//
// ⚠️ /s/（期限付き共有URL）は、このインスタンス自身も使う。自分の鍵で署名が合うものは自分で処理し、
//    合わないもの（前の持ち主が発行したURL）だけを転送する。
var LEGACY = __LEGACY_REDIRECT__;

// 301 はブラウザに覚えられてよい（旧ドメインの持ち主はもう変わらない）ので cache-control は付けない。
// 10KB の上限が近いので、ヘッダーは location だけにする
function legacyResponse(location) {
  return { statusCode: 301, headers: { location: { value: location } } };
}

function ownTimedShare(uri) {
  var m = uri.match(/^\/s\/([ip])\/(\d{10})\/([a-f0-9]{64})\/([a-z0-9-]+)/);
  if (!m) return false;
  var payload = m[1] + ':' + m[2] + ':' + m[4];
  // 替える前の鍵で署名した自分のURLも、自分の物として扱う（前の持ち主の配信へ送らない）
  return m[3] === crypto.createHmac('sha256', SHARE_KEY).update(payload).digest('hex')
    || (!!OLD_SHARE_KEY && m[3] === crypto.createHmac('sha256', OLD_SHARE_KEY).update(payload).digest('hex'));
}

function legacyQuery(request) {
  var query = [];
  for (var key in request.querystring) {
    var item = request.querystring[key];
    var values = item.multiValue ? item.multiValue : [item];
    for (var j = 0; j < values.length; j++) query.push(key + '=' + values[j].value);
  }
  return query.length ? '?' + query.join('&') : '';
}

async function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var paths = LEGACY.paths;
  for (var from in paths) {
    if (uri.indexOf(from) === 0) return legacyResponse(paths[from] + uri.slice(from.length));
  }
  var prefixes = LEGACY.prefixes;
  for (var i = 0; i < prefixes.length; i++) {
    if (uri.indexOf(prefixes[i]) !== 0) continue;
    if (prefixes[i] === '/s/' && ownTimedShare(uri)) break;
    return legacyResponse(LEGACY.origin + uri + legacyQuery(request));
  }
  return gateHandler(event);
}
