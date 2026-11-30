// 索引の置き場。ページ1件・テーマ1つ・棚をそれぞれ1項目として持つ。
//
//   PAGE#<slug>    … ページ（index-items.mjs の pageItem の形）
//   SRC#<元のパス> … そのパスが持つ slug。slug を一度決めたら変えない・他のページへ渡さないための控え
//   STREAM#<key>   … テーマの定義（見出し・チップ・出し先・期限）
//   SHELF          … 進行中の棚（shelf.yaml の items）
//
// 置き場は2種類。本番は DynamoDB の表（スタックの出力 PageIndexTableName）、テストと手元の確認は JSON ファイル。
// どちらも同じ5つの操作（scan / get / put / remove / createPage）だけを持つ。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export class SlugTakenError extends Error {}

/** YAML が日付として読んだ値（Date）を YYYY-MM-DD の文字列へそろえ、JSON にできる形にする */
export function plain(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

export const pageKey = (slug) => `PAGE#${slug}`;
export const sourceKey = (source) => `SRC#${source}`;
export const streamKey = (key) => `STREAM#${key}`;
export const SHELF_KEY = 'SHELF';

/** JSON ファイルの置き場（テスト・手元の確認用） */
export function fileStore(file) {
  const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  const save = (items) => writeFileSync(file, `${JSON.stringify(items, null, 2)}\n`);
  return {
    async scan() { return Object.values(load()); },
    async get(pk) { return load()[pk] ?? null; },
    async put(item) { const items = load(); items[item.pk] = plain(item); save(items); },
    async remove(pk) { const items = load(); delete items[pk]; save(items); },
    /** ページと「パス→slug」の控えを同時に作る。どちらかが既にあれば何も書かずに失敗する */
    async createPage(page) {
      const items = load();
      if (items[pageKey(page.slug)] || items[sourceKey(page.source)]) throw new SlugTakenError(page.slug);
      items[pageKey(page.slug)] = plain({ pk: pageKey(page.slug), kind: 'page', ...page });
      items[sourceKey(page.source)] = { pk: sourceKey(page.source), kind: 'src', slug: page.slug };
      save(items);
    },
  };
}

/** DynamoDB の置き場。client は @aws-sdk/lib-dynamodb の DynamoDBDocumentClient */
export async function dynamoStore({ tableName, region, profile }) {
  if (profile) process.env.AWS_PROFILE = profile;
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const lib = await import('@aws-sdk/lib-dynamodb');
  const client = lib.DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } });
  return {
    async scan() {
      const items = [];
      let ExclusiveStartKey;
      do {
        const page = await client.send(new lib.ScanCommand({ TableName: tableName, ExclusiveStartKey, ConsistentRead: true }));
        items.push(...(page.Items ?? []));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return items;
    },
    async get(pk) {
      return (await client.send(new lib.GetCommand({ TableName: tableName, Key: { pk }, ConsistentRead: true }))).Item ?? null;
    },
    async put(item) { await client.send(new lib.PutCommand({ TableName: tableName, Item: plain(item) })); },
    async remove(pk) { await client.send(new lib.DeleteCommand({ TableName: tableName, Key: { pk } })); },
    async createPage(page) {
      const fresh = { ConditionExpression: 'attribute_not_exists(pk)' };
      try {
        await client.send(new lib.TransactWriteCommand({ TransactItems: [
          { Put: { TableName: tableName, Item: plain({ pk: pageKey(page.slug), kind: 'page', ...page }), ...fresh } },
          { Put: { TableName: tableName, Item: { pk: sourceKey(page.source), kind: 'src', slug: page.slug }, ...fresh } },
        ] }));
      } catch (error) {
        if (error.name === 'TransactionCanceledException') throw new SlugTakenError(page.slug);
        throw error;
      }
    },
  };
}

/** 置き場の中身を、index-items.mjs が読む形（pages・streams）と棚へ組み立てる */
export function indexFromItems(items) {
  const strip = ({ pk, kind, ...rest }) => rest;
  // 消したページ（removed）は slug を持ったまま残す（同じ slug を別のページへ渡さないため）。一覧には出さない
  const pages = items.filter((item) => item.kind === 'page' && !item.removed).map(strip);
  const streams = Object.fromEntries(items.filter((item) => item.kind === 'stream')
    // テーマの並びは定義した順（order）。一覧の streamDuesUnset の並びを保つ
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.key.localeCompare(b.key))
    .map((item) => [item.key, item.def]));
  const shelf = items.find((item) => item.pk === SHELF_KEY);
  return { index: { pages, streams }, shelfItems: shelf ? shelf.items : null };
}

/** index（pages・streams）と棚を、置き場の項目の並びへ直す */
export function itemsFromIndex(index, shelfItems) {
  const items = [];
  for (const page of index.pages) {
    items.push({ pk: pageKey(page.slug), kind: 'page', ...page });
    items.push({ pk: sourceKey(page.source), kind: 'src', slug: page.slug });
  }
  Object.entries(index.streams ?? {}).forEach(([key, def], order) => {
    items.push({ pk: streamKey(key), kind: 'stream', key, order, def });
  });
  if (Array.isArray(shelfItems)) items.push({ pk: SHELF_KEY, kind: 'shelf', items: shelfItems });
  return items.map(plain);
}

/**
 * ページの slug を決める。同じパスなら前と同じ slug、初めてのパスなら空いている名前を取る。
 * want は希望の slug（無ければ baseSlug）。空いていなければハッシュ付き（hashed）を取る。
 */
export async function resolveSlug(store, { source, movedFrom, want, baseSlug, hashed }) {
  for (const from of [source, movedFrom].filter(Boolean)) {
    const kept = await store.get(sourceKey(from));
    if (kept) return { slug: kept.slug, isNew: false, from };
  }
  for (const candidate of [want, baseSlug, hashed].filter(Boolean)) {
    if (!(await store.get(pageKey(candidate)))) return { slug: candidate, isNew: true };
  }
  throw new SlugTakenError(`${want ?? baseSlug} も ${hashed} も別のページが使っています`);
}
