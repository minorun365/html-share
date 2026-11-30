// 持ち主の対応表（KeyValueStore）の更新が、配信拠点へ届くまで待つ。
//
// 更新の API が返っても拠点にはすぐ届かない（2026-11-01 の実測で25秒と48秒）。届く前に個人のページを開くと、
// 関所が仕事のページと判断して実体の無い pages/ を探し、S3 の AccessDenied が画面に出る。
// ログインしていないリクエストへの 302 は、関所が判断した持ち主を account= に載せて返すので、
// Cookie なしで拠点の判断を読める。確かめられるのは手元から届く拠点だけ。
const POLL_MS = 2000;

/** 判定の中身。login へ向かう location が個人のログインを指していれば true */
export function edgeSeesMe(location) {
  return /^\/auth\/login\?/.test(location ?? '') && /[?&]account=me(&|$)/.test(location);
}

/** slugs すべてを拠点が個人のページと判断するまで待つ。届かなかった slug の配列を返す */
export async function waitForMeOwners(siteUrl, slugs, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let pending = [...slugs];
  while (pending.length > 0) {
    const results = await Promise.all(pending.map(async (slug) => {
      try {
        const res = await fetch(`${siteUrl}/pages/${slug}/index.html`, { redirect: 'manual' });
        return edgeSeesMe(res.headers.get('location'));
      } catch {
        return false;
      }
    }));
    pending = pending.filter((_, i) => !results[i]);
    if (pending.length === 0 || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return pending;
}
