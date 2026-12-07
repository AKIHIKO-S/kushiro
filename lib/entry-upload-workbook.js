// 公開テンプレート専用。展開した同じバイト列を読むことで、ZIPを再解釈させない。
const { inflateRawSync, crc32 } = require("node:zlib");
const XLSX = require("xlsx");
const { SHEET_ROWS } = require("./entry-template");

const LIMITS = Object.freeze({ input: 1024 * 1024, expanded: 8 * 1024 * 1024, parts: 256, sheets: 48 });
class WorkbookLimit extends Error {}
function check(value, message) {
  if (!value) throw new WorkbookLimit(message || "このファイルは対応するExcelテンプレートではありません。");
}

function readZipParts(buf, limits) {
  // 通常の単巻ZIPのみ。末尾コメントは最大65535バイト。
  let end = buf.length - 22;
  const first = Math.max(0, end - 65535);
  for (; end >= first; end--) {
    if (buf.readUInt32LE(end) === 0x06054b50 && end + 22 + buf.readUInt16LE(end + 20) === buf.length) break;
  }
  check(end >= first && buf.readUInt32LE(end + 4) === 0);
  const count = buf.readUInt16LE(end + 10), start = buf.readUInt32LE(end + 16);
  check(count === buf.readUInt16LE(end + 8) && start + buf.readUInt32LE(end + 12) === end);
  check(count <= limits.parts, "Excel内のファイル数が上限を超えています。");
  const files = Object.create(null), seen = new Set();
  let pos = start, total = 0;
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50);
    const method = buf.readUInt16LE(pos + 10), crc = buf.readUInt32LE(pos + 16);
    const packed = buf.readUInt32LE(pos + 20), size = buf.readUInt32LE(pos + 24);
    const len = buf.readUInt16LE(pos + 28), local = buf.readUInt32LE(pos + 42);
    const next = pos + 46 + len + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    check(next <= end && !(buf.readUInt16LE(pos + 8) & 1) && (method === 0 || method === 8));
    const name = buf.toString("utf8", pos + 46, pos + 46 + len);
    check(!seen.has(name.toLowerCase()));
    seen.add(name.toLowerCase());
    check(local + 30 <= start && buf.readUInt32LE(local) === 0x04034b50);
    const data = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    check(data + packed <= start);
    check(size <= limits.expanded - total, "Excelの展開後の容量が上限を超えています。");
    const src = buf.subarray(data, data + packed);
    // ヘッダーの申告値だけで許可せず、解凍器自体にも出力上限を渡す。
    const content = method === 0 ? src : inflateRawSync(src, { maxOutputLength: Math.max(1, size) });
    check(content.length === size && crc32(content) === crc);
    total += content.length;
    if (/^(?:xl\/|docProps\/|_rels\/|\[Content_Types\]\.xml$)/.test(name)) {
      files[name] = { name, type: 2, content };
    }
    pos = next;
  }
  check(pos === end && files["xl/workbook.xml"] && files["[Content_Types].xml"]);
  return { files };
}

function readLimitedWorkbook(buf, limits = LIMITS) {
  check(buf.length >= 8 && buf.length <= limits.input, "Excelファイルは1 MiBまでです。");
  let read;
  if (buf.readUInt32LE(0) === 0x04034b50) {
    const zip = readZipParts(buf, limits);
    read = opts => XLSX.parse_zip(zip, opts);
  } else {
    check(buf.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1");
    // OLEは非圧縮。外側のコンテナの上限に加え、実際のBIFFストリームだけを渡す。
    const cfb = XLSX.CFB.read(buf, { type: "buffer" });
    const book = XLSX.CFB.find(cfb, "/Workbook") || XLSX.CFB.find(cfb, "/Book");
    check(book && book.content && book.content.length <= Math.min(buf.length, limits.expanded));
    check(book.content.readUInt16LE(0) === 0x0809);
    read = opts => XLSX.parse_xlscfb(book.content, { ...opts, type: "buffer" });
  }
  const names = read({ bookSheets: true }).SheetNames;
  check(names && names.length && names.length <= limits.sheets, "Excelのシート数が上限を超えているか、シートがありません。");
  return read({ cellDates: true, sheetRows: SHEET_ROWS, cellFormula: false, cellHTML: false });
}

module.exports = { readLimitedWorkbook, WorkbookLimit, LIMITS };
