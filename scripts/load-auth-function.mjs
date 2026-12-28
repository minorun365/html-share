// テスト用に functions/auth.js（CloudFront Function）を Node の vm で動かす。
//
// 本番の CloudFront Functions（cloudfront-js-2.0）は ES モジュールの import で crypto と
// cloudfront（KeyValueStore）を読む。vm.Script は import を解釈できないので、ここで
// require と偽の KeyValueStore に差し替える。差し込み値（署名鍵・社内IP帯）は lib/my-briefs-stack.ts と同じ。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { networkName } from './network-name.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

/**
 * @param {object} options
 * @param {string} options.shareKey 署名鍵
 * @param {number[][]} options.ranges 社内IPの範囲（整数の [開始, 終了]）
 * @param {Record<string, string>} [options.owners] ページの持ち主の対応表（slug → 'me'）
 * @param {object} [options.legacyRedirect] 旧ドメインへの転送（cdk.json の context.legacyRedirect と同じ形）
 * @returns {(event: object) => Promise<object>} handler
 */
export function loadAuthFunction({
  shareKey, ranges, owners = {}, ogVersion = 'test1234',
  emails = { work: 'work@example.com', me: 'me@example.com' },
  guests = ['guest1'], altHosts = ['d111.cloudfront.net'],
  shareOrigin = 'https://d000.cloudfront.net', networkLabel = '', legacyRedirect = null, openInternalShares = [],
  contentOrigin = null, sessionKey = shareKey, oldShareKey = '', oldShareUntil = 0,
}) {
  let template = readFileSync(path.join(ROOT, 'functions', 'auth.js'), 'utf8');
  // 閲覧面を分けたインスタンス（lib/my-briefs-stack.ts の withContentSplit と同じ組み立て）
  if (contentOrigin) {
    template = `${template
      .replace(/^\/\/ @split-drop-begin\n[\s\S]*?^\/\/ @split-drop-end\n/gm, '')
      .replace('async function handler(event)', 'async function adminHandler(event)')}\n`
      + readFileSync(path.join(ROOT, 'functions', 'view-bridge.js'), 'utf8')
        .replace('__CONTENT_ORIGIN__', contentOrigin);
  }
  // 旧ドメインへの転送（lib/my-briefs-stack.ts の withLegacyRedirect と同じ組み立て）
  if (legacyRedirect) {
    template = `${template.replace('async function handler(event)', 'async function gateHandler(event)')}\n`
      + readFileSync(path.join(ROOT, 'functions', 'legacy-redirect.js'), 'utf8')
        .replace('__LEGACY_REDIRECT__', JSON.stringify(legacyRedirect));
  }
  const source = template
    .replaceAll('__SHARE_KEY__', shareKey)
    .replaceAll('__SESSION_KEY__', sessionKey)
    .replaceAll('__OLD_SHARE_KEY__', oldShareKey)
    .replaceAll('__OLD_SHARE_UNTIL__', String(oldShareUntil))
    .replaceAll('__RANGES__', JSON.stringify(ranges))
    .replaceAll('__OPEN_INTERNAL_SHARES__', JSON.stringify(openInternalShares))
    .replaceAll('__OG_INTERNAL_VER__', ogVersion)
    .replaceAll('__ACCOUNT_EMAILS__', JSON.stringify(emails))
    .replaceAll('__GUESTS__', JSON.stringify(guests))
    .replaceAll('__ALT_HOSTS__', JSON.stringify(altHosts))
    .replaceAll('__SHARE_ORIGIN__', shareOrigin)
    .replaceAll('__NETWORK_NAME_WIDE__', networkName(networkLabel, true))
    .replaceAll('__NETWORK_NAME__', networkName(networkLabel, false))
    .replace("import crypto from 'crypto';", "var crypto = require('crypto');")
    .replace("import cf from 'cloudfront';", 'var cf = __cloudfront;');
  if (/^\s*import\s/m.test(source)) {
    throw new Error('functions/auth.js に差し替えていない import があります。load-auth-function.mjs を直してください');
  }
  // 本番の get() は、キーが無いと例外を投げる（AWS ドキュメント「Helper methods for key value stores」）
  const kvs = {
    async get(key) {
      if (Object.hasOwn(owners, key)) return owners[key];
      throw new Error(`The key ${key} does not exist`);
    },
  };
  const context = vm.createContext({
    require, Date, Math, isFinite, parseInt, __cloudfront: { kvs: () => kvs },
  });
  return new vm.Script(`${source}\nhandler;`).runInContext(context);
}

/**
 * 閲覧面の関所（functions/content.js）を Node の vm で動かす。差し込み値は lib/my-briefs-stack.ts と同じ。
 * @returns {(event: object) => Promise<object>} handler
 */
export function loadContentFunction({
  shareKey, ranges, owners = {}, ogVersion = 'test1234', adminOrigin = 'https://admin.example.com',
  shareOrigin = 'https://share.example.com', networkLabel = '', openInternalShares = [],
  oldShareKey = '', oldShareUntil = 0, signedView = false,
}) {
  const source = readFileSync(path.join(ROOT, 'functions', 'content.js'), 'utf8')
    .replaceAll('__SIGNED_VIEW__', signedView ? 'true' : 'false')
    .replaceAll('__SHARE_KEY__', shareKey)
    .replaceAll('__OLD_SHARE_KEY__', oldShareKey)
    .replaceAll('__OLD_SHARE_UNTIL__', String(oldShareUntil))
    .replaceAll('__RANGES__', JSON.stringify(ranges))
    .replaceAll('__OPEN_INTERNAL_SHARES__', JSON.stringify(openInternalShares))
    .replaceAll('__OG_INTERNAL_VER__', ogVersion)
    .replaceAll('__ADMIN_ORIGIN__', adminOrigin)
    .replaceAll('__SHARE_ORIGIN__', shareOrigin)
    .replaceAll('__NETWORK_NAME_WIDE__', networkName(networkLabel, true))
    .replaceAll('__NETWORK_NAME__', networkName(networkLabel, false))
    .replace("import crypto from 'crypto';", "var crypto = require('crypto');")
    .replace("import cf from 'cloudfront';", 'var cf = __cloudfront;');
  if (/^\s*import\s/m.test(source) || /__[A-Z][A-Z_]+__/.test(source)) {
    throw new Error('functions/content.js に差し替えていない import かプレースホルダがあります');
  }
  const kvs = {
    async get(key) {
      if (Object.hasOwn(owners, key)) return owners[key];
      throw new Error(`The key ${key} does not exist`);
    },
  };
  const context = vm.createContext({
    require, Date, Math, isFinite, isNaN, parseInt, String, JSON, __cloudfront: { kvs: () => kvs },
  });
  return new vm.Script(`${source}\nhandler;`).runInContext(context);
}
