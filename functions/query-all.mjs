/**
 * Query を最後のページまで読む。
 * カードの sk は UUID で、途中で切ると古い順ではなく無作為に欠ける。済んだカードも90日残るので、
 * 件数の上限を付けると、待っているカードが一覧にも Mac の受付にも出なくなる。
 */
export async function queryAll(ddb, QueryCommand, input) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}
