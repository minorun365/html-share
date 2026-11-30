#!/usr/bin/env node
/**
 * 名簿への閲覧申請（インボックスのカード、source=member-request）を名簿へ反映する。
 *   npm run member:approve            承認済みの申請を cdk.json の名簿へ足し、deploy してカードを「済み」にする
 *   npm run member:approve -- --list  承認待ち・承認済みの申請を一覧するだけ
 * カードに入っているのはハッシュとコメントだけで、アドレスは持っていない。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { awsProfile, awsRegion, enginePath, INSTANCE_DIR, instancePath, stackOutputs } from './instance.mjs';

process.env.AWS_PROFILE ??= awsProfile();
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: awsRegion() }));
const table = stackOutputs()?.ReviewTableName;
if (!table) throw new Error('cdk-outputs.json に ReviewTableName がありません');

const items = [];
let key;
do {
  const r = await ddb.send(new QueryCommand({ TableName: table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': 'TASK' }, ExclusiveStartKey: key }));
  items.push(...(r.Items ?? []).filter((i) => i.source === 'member-request'));
  key = r.LastEvaluatedKey;
} while (key);

const approved = items.filter((i) => i.status === 'answered' && i.responseKind === 'approve');
const waiting = items.filter((i) => i.status === 'waiting');
for (const i of waiting) console.log(`⏳ 承認待ち  ${i.memberGroup}  ${i.createdAt.slice(0, 10)}  ${i.question.replace(/\s+/g, ' ').slice(0, 60)}`);
for (const i of approved) console.log(`✅ 承認済み  ${i.memberGroup}  ${i.createdAt.slice(0, 10)}  ${i.question.replace(/\s+/g, ' ').slice(0, 60)}`);
if (process.argv.includes('--list') || approved.length === 0) {
  if (!approved.length) console.log('名簿へ足す承認済みの申請はありません');
  process.exit(0);
}

const file = instancePath('cdk.json');
const cdk = JSON.parse(readFileSync(file, 'utf8'));
let added = 0;
for (const i of approved) {
  const group = cdk.context?.guests?.[i.memberGroup];
  if (!group || !Array.isArray(group.members)) throw new Error(`cdk.json の guests.${i.memberGroup}.members がありません`);
  if (!group.members.includes(i.memberHash)) { group.members.push(i.memberHash); added += 1; }
}
writeFileSync(file, `${JSON.stringify(cdk, null, 2)}\n`);
console.log(`📝 名簿へ ${added} 件足しました。deploy します`);
execFileSync('node', [enginePath('scripts', 'build.mjs')], { cwd: INSTANCE_DIR, stdio: 'inherit' });
execFileSync('node', [enginePath('scripts', 'cdk.mjs'), 'deploy'], { cwd: INSTANCE_DIR, stdio: 'inherit', env: { ...process.env, KYOYUKUN_NO_SIBLINGS: '1' } });
const iso = new Date().toISOString();
for (const i of approved) {
  await ddb.send(new UpdateCommand({
    TableName: table, Key: { pk: 'TASK', sk: i.sk },
    UpdateExpression: 'SET #s = :c, completedAt = :iso, updatedAt = :iso',
    ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':c': 'completed', ':iso': iso },
  }));
}
console.log(`✅ ${approved.length} 件の申請を「済み」にしました。cdk.json を commit してください`);
