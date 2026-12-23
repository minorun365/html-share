/**
 * 社内限定リンクを開けないときに見せる「どのネットワークから開くか」の文言。
 * instance.json の networkLabel（例: 「VPN / 社内LAN」）を括弧で添える。空なら「社内ネットワーク」だけ。
 * functions/auth.js の __NETWORK_NAME__（半角スラッシュ）・__NETWORK_NAME_WIDE__（全角スラッシュ）へ差し込む。
 * lib/my-briefs-stack.ts も同じ組み立てをする（TypeScript 側は CommonJS なので複製している）。
 */
export function networkName(label, wide = false) {
  if (!label) return '社内ネットワーク';
  return `社内ネットワーク（${wide ? label.replaceAll('/', '／') : label}）`;
}
