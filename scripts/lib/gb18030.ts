/**
 * GB18030 字节构造（压测集用）。
 *
 * Node 内置的 `TextDecoder` 能**解** GB 系编码，却没有对应的编码器；
 * 要造出「归档按 GB18030 投递的序列描述」这类脏数据，得自己把汉字翻成双字节。
 *
 * 做法：GBK 区（首字节 0x81–0xFE、次字节 0x40–0xFE）共 2 万余个组合，
 * 逐个用 `TextDecoder('gb18030')` 解一次，建「字符 → 双字节」反查表。
 * 全表构建约 10ms，进程内缓存复用。
 *
 * 用途仅一处：给压测集里的「归档按 GB18030 投递描述」脏数据提供真实字节，
 * 让产品的解码分支（`server/src/dicomweb/metadata.ts` 的 `decodeTextBytes`）
 * 在真实字节上被验证，而不是在假编码上自证。
 */

/** 字符 → GB18030 双字节（十六进制字符串，如「髁」→ "f7c1"）。 */
let reverseTable: Map<string, string> | null = null;

function buildReverseTable(): Map<string, string> {
  const decoder = new TextDecoder('gb18030', { fatal: false });
  const table = new Map<string, string>();
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) {
        continue;
      }
      const text = decoder.decode(Buffer.from([lead, trail]));
      if (text.length === 1 && !table.has(text)) {
        table.set(text, `${lead.toString(16)}${trail.toString(16)}`);
      }
    }
  }
  return table;
}

/** 取字符的 GB18030 双字节；查不到时抛错（不静默写成 ASCII 近似）。 */
export function gb18030Bytes(char: string): Buffer {
  if (reverseTable === null) {
    reverseTable = buildReverseTable();
  }
  const hex = reverseTable.get(char);
  if (hex === undefined) {
    throw new Error(`GB18030 单字节双码表里没有该字符：${char}`);
  }
  return Buffer.from(hex, 'hex');
}

/** 把字符串按 GB18030 编码成字节；任一字符不可编码即抛错。 */
export function encodeGb18030(text: string): Buffer {
  const parts: Buffer[] = [];
  for (const char of text) {
    // ASCII 在 GB 系里就是单字节，不在双字节表内。
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      parts.push(Buffer.from([code]));
      continue;
    }
    parts.push(gb18030Bytes(char));
  }
  return Buffer.concat(parts);
}
