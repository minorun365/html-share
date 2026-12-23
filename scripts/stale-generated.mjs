// 原稿から作った生成物のページが、原稿より古くなっていないかを見る。
//
//   発表用ページ（<名前>.present.html）と書体の画像は .gitignore に入っていて、作った Mac にしか無い。
//   別の環境に昔の生成物が残ったまま原稿だけが git で新しくなり、そこから publish すると、
//   古いページが配られ、書体の画像も `s3 sync --delete` で消える。
//   原稿のほうが新しい生成物は送らず、前に載せた版を残す（build は見つからないページと同じ扱いにする）。
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/** 生成物の末尾 → 原稿の末尾 */
const GENERATED = [['.present.html', '.md']];

// 書き出しの途中で原稿を保存し直すことがあるので、1秒までの差は同じとみなす
const SLACK_MS = 1000;

/** 古ければ理由の文、問題なければ null */
export function staleGeneratedReason(absPath) {
  const base = path.basename(absPath);
  for (const [genSuffix, srcSuffix] of GENERATED) {
    if (!base.endsWith(genSuffix)) continue;
    const source = path.join(path.dirname(absPath), base.slice(0, -genSuffix.length) + srcSuffix);
    if (!existsSync(source)) return null;
    const lag = statSync(source).mtimeMs - statSync(absPath).mtimeMs;
    if (lag <= SLACK_MS) return null;
    return `原稿 ${path.basename(source)} のほうが新しいので、古い生成物は送らず前に載せた版を残します。`
      + `この環境で作り直してから publish してください（発表用ページは deck.py check）`;
  }
  return null;
}
