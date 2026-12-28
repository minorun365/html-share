// 索引（DynamoDB の表）から、画面が読む一覧のファイルを作り直す。
//
// 起動するのは、表が変わったとき（DynamoDB Streams）と、毎日 0:05 JST（期限の繰り上がり。過ぎた日を一覧から落とす）。
// 表を全部読み、manifest.json・list.json・archive.json を仕事と個人のぶん作って S3 へ置く。
// 一覧を組み立てる関数は、台帳から作る build.mjs と同じ scripts/manifest-build.mjs。
//
// VIEW_PREFIX … 置き先の接頭辞。並べて動かすあいだは "index-view/"（画面は読まない）、切り替えたら ""（画面が読む場所）
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { viewsFromIndex } from '../scripts/index-items.mjs';
import { indexFromItems } from '../scripts/index-store.mjs';
import { manifestViews } from '../scripts/manifest-views.mjs';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

export async function readAll(client, tableName) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await client.send(new ScanCommand({ TableName: tableName, ExclusiveStartKey, ConsistentRead: true }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/** 表の中身から、置くファイル（キー → 本文）を作る。now は Date */
export function renderViews(items, now, prefix = '', { compact = false } = {}) {
  const { index, shelfItems } = indexFromItems(items);
  const today = new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  const views = viewsFromIndex(index, { shelfItems, today, generatedAt: now.toISOString(), manifestViews: (m) => manifestViews(m, { compact }) });
  return Object.fromEntries(Object.entries(views).map(([key, body]) => [`${prefix}${key}`, body]));
}

export async function handler() {
  const items = await readAll(db, process.env.PAGE_INDEX_TABLE_NAME);
  const files = renderViews(items, new Date(), process.env.VIEW_PREFIX ?? '', { compact: process.env.COMPACT_LIST === '1' });
  await Promise.all(Object.entries(files).map(([Key, Body]) => s3.send(new PutObjectCommand({
    Bucket: process.env.SITE_BUCKET_NAME, Key, Body, ContentType: 'application/json',
  }))));
  return { written: Object.keys(files).length, items: items.length };
}
