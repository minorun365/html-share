#!/usr/bin/env python3
"""共有くんのページの更新日（ファイルの mtime）を、git の履歴から元へ戻す。

共有くんの一覧の日付はファイルの mtime から取る（build.mjs の lastModified）。
一括の書き換え（デザイン移行など）で mtime が今日になると、全部が「今日更新」に見える。

戻し方：
  - v2（<html data-brief=...>）のページ … 履歴のうち v2 化される前の最新の版を探し、その中身が初めてコミットされた日時
  - それ以外のページ … いまの中身が初めてコミットされた日時（中身が未コミットなら触らない）
  中身の一致は blob のハッシュで見る。personal へ移したページは work 側の履歴にも同じ中身があるので、
  複数のリポジトリの履歴を横断して一番古い日時を採る（移設コミットの日付に化けない）。

使い方：
  restore-mtime.py --since 2026-11-15 --repos <repo>... --files-from <一覧> [--write] [--log <記録.tsv>]
  既定は書き込まずに件数だけ出す。--write で mtime を戻し、--log に「パス・元のmtime・戻したmtime」を残す（巻き戻し用）。
"""
import argparse
import datetime as dt
import os
import re
import subprocess
import sys

HTML_V2 = re.compile(rb'<html\b[^>]*\bdata-brief\s*=', re.I)


def git(repo, *args, binary=False):
    r = subprocess.run(['git', '-C', repo, *args], capture_output=True)
    if r.returncode:
        return None
    return r.stdout if binary else r.stdout.decode('utf-8', 'replace')


def blob_index(repos):
    """各 blob が初めて現れたコミットの作成日時（author date）を、全リポジトリ横断で引く表を作る。"""
    first = {}
    for repo in repos:
        out = subprocess.run(
            ['git', '-C', repo, 'log', '--all', '--reverse', '--no-renames', '--format=C %aI', '--raw', '--no-abbrev'],
            capture_output=True).stdout.decode('utf-8', 'replace')
        date = None
        for line in out.splitlines():
            if line.startswith('C '):
                date = dt.datetime.fromisoformat(line[2:])
            elif line.startswith(':'):
                parts = line.split()
                if len(parts) >= 4:
                    blob = parts[3]
                    if blob != '0' * 40 and (blob not in first or date < first[blob]):
                        first[blob] = date
    return first


def toplevel(path):
    out = git(os.path.dirname(path), 'rev-parse', '--show-toplevel')
    return out.strip() if out else None


def reference_blob(path):
    """戻す基準になる中身の blob を返す。(blob, 理由) か (None, 理由)。"""
    top = toplevel(path)
    if not top:
        return None, 'git の外'
    rel = os.path.relpath(path, top)
    with open(path, 'rb') as f:
        data = f.read()
    tracked = git(top, 'ls-files', '--error-unmatch', '--', rel) is not None
    if not tracked:
        return None, '未コミット（履歴なし）'
    # 1回の log で、各コミットでのこのファイルの blob を得る（--raw の4列目）。新しい順。
    out = git(top, 'log', '--follow', '--format=format:C', '--raw', '--no-abbrev', '-n', '60', '--', rel) or ''
    blobs = [l.split()[3] for l in out.splitlines() if l.startswith(':') and l.split()[3] != '0' * 40]
    if HTML_V2.search(data[:4000]):
        start = next((i for i, b in enumerate(blobs) if not HTML_V2.search(blob_bytes(top, b)[:4000])), None)
        if start is None:
            return None, '最初から v2（新しいページ）'
        why = 'v2化の前の版'
    else:
        cur = git(top, 'hash-object', '--', rel)
        if not cur or cur.strip() not in blobs:
            return None, '中身が未コミット（今日の編集）'
        start, why = blobs.index(cur.strip()), 'いまの中身'
    # リンクの付け替え・体裁だけの一括修正は飛ばし、画面の文字が最後に変わった版まで遡る
    text = visible_text(blob_bytes(top, blobs[start]))
    pick = start
    for i in range(start + 1, len(blobs)):
        if visible_text(blob_bytes(top, blobs[i])) != text:
            break
        pick = i
    return blobs[pick], why + ('（文字が同じ古い版まで遡った）' if pick != start else '')


def blob_bytes(top, blob):
    return git(top, 'cat-file', 'blob', blob, binary=True) or b''


def visible_text(data):
    s = data.decode('utf-8', 'replace')
    s = re.sub(r'<!--.*?-->', '', s, flags=re.S)
    s = re.sub(r'<(style|script)\b[^>]*>.*?</\1\s*>', '', s, flags=re.S | re.I)
    s = re.sub(r'<[^>]*>', '', s)
    return re.sub(r'\s+', ' ', s).strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--since', required=True, help='この日（JST）以降の mtime を戻す対象にする。例 2026-11-15')
    ap.add_argument('--repos', nargs='+', required=True)
    ap.add_argument('--files-from', required=True)
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--log')
    a = ap.parse_args()
    jst = dt.timezone(dt.timedelta(hours=9))
    since = dt.datetime.fromisoformat(a.since).replace(tzinfo=jst).timestamp()
    files = sorted({os.path.realpath(p) for p in open(a.files_from, encoding='utf-8').read().splitlines() if p.strip()})
    index = blob_index(a.repos)
    counts, skipped, log = {}, [], []
    for path in files:
        try:
            st = os.stat(path)
        except FileNotFoundError:
            continue
        if st.st_mtime < since:
            counts['対象外（今日より前）'] = counts.get('対象外（今日より前）', 0) + 1
            continue
        blob, why = reference_blob(path)
        when = index.get(blob) if blob else None
        if not when:
            key = f'戻せない：{why if not blob else "中身が履歴に無い（今日の編集）"}'
            counts[key] = counts.get(key, 0) + 1
            skipped.append((key, path))
            continue
        ts = when.timestamp()
        if ts >= since:
            counts['今日の編集（そのまま）'] = counts.get('今日の編集（そのまま）', 0) + 1
            continue
        counts[f'戻す：{why}'] = counts.get(f'戻す：{why}', 0) + 1
        log.append((path, st.st_mtime, ts))
        if a.write:
            os.utime(path, (st.st_atime, ts))
    for k, v in sorted(counts.items()):
        print(f'{v:5d}  {k}')
    for key, path in skipped[:40]:
        print(f'  {key}: {path}')
    if a.log:
        with open(a.log, 'w', encoding='utf-8') as f:
            for path, old, new in log:
                f.write(f'{path}\t{dt.datetime.fromtimestamp(old, jst).isoformat()}\t{dt.datetime.fromtimestamp(new, jst).isoformat()}\n')
    print('書き込み済み' if a.write else '（書き込みなし。--write で戻す）')


if __name__ == '__main__':
    sys.exit(main())
