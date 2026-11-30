/**
 * 相手へ渡す共有URL（/s/i/・/s/p/）の先頭。CLI・画面・リンクプレビューが全部これに揃う。
 *
 * 値はインスタンスの instance.json の shareOrigin（無ければ cdk.json の context.customDomainName）。
 * 画面側（shell/index.html・shell/mobile-page-shell.js）は __SHARE_ORIGIN__ を書いておき、
 * build.mjs が同じ値へ置き換える。scripts/test-share-origin.mjs が置換の前後を検査する。
 *
 * ⚠️ CloudFront の生ドメイン（xxxx.cloudfront.net）は配信ごとに AWS が割り振る名前で、選べず、
 *    別アカウントへも持っていけない。配信を作り直したら instance.json の値を新しい配信へ替える。
 *    旧配信を消した時点で、それまでに渡した共有URLは開けなくなる。
 */
import { instanceConfig } from './instance.mjs';

export const SHARE_ORIGIN = instanceConfig().shareOrigin;
