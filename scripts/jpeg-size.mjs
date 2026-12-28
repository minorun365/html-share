/** JPEG の縦横（画素）を、ファイルの SOF マーカーから読む。JPEG でなければ例外にする */
export function jpegSize(buffer) {
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new Error('JPEG ではありません');
  let at = 2;
  while (at + 9 < buffer.length) {
    if (buffer[at] !== 0xff) throw new Error('JPEG のマーカーを読めません');
    const marker = buffer[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    // C4・C8・CC は寸法を持たない別の用途のマーカー
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5) };
    }
    at += 2 + buffer.readUInt16BE(at + 2);
  }
  throw new Error('JPEG の寸法が見つかりません');
}
