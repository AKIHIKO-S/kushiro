// 領収書用の印影・ロゴを受け付ける。画像の実際の形式を確かめ、印刷に使える形式に限定する。
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { crc32 } = require("node:zlib");
const multer = require("multer");

const MAX_BYTES = 2 * 1024 * 1024;
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const sizeOK = (w, h) => w > 0 && h > 0 && w <= 4096 && h <= 4096 && w * h <= 8 * 1024 * 1024;

function isPng(b) {
  if (!b.subarray(0, 8).equals(PNG)) return false;
  let data = false;
  for (let p = 8; p + 12 <= b.length;) {
    const n = b.readUInt32BE(p), end = p + 8 + n;
    if (end + 4 > b.length || crc32(b.subarray(p + 4, end)) !== b.readUInt32BE(end)) return false;
    const tag = b.toString("latin1", p + 4, p + 8);
    if (p === 8 && (tag !== "IHDR" || n !== 13 || !sizeOK(b.readUInt32BE(p + 8), b.readUInt32BE(p + 12)))) return false;
    if (tag === "IHDR" && p !== 8) return false;
    if (tag === "IDAT" && n) data = true;
    if (tag === "IEND") return data && n === 0 && end + 4 === b.length;
    p = end + 4;
  }
  return false;
}

function isJpeg(b) {
  if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return false;
  let frame = false, scan = false, inScan = false;
  for (let p = 2; p < b.length;) {
    if (inScan) p = b.indexOf(0xff, p);
    if (p < 0 || b[p++] !== 0xff) return false;
    while (b[p] === 0xff) p++;
    const tag = b[p++];
    if (inScan && (tag === 0 || (tag >= 0xd0 && tag <= 0xd7))) continue;
    inScan = false;
    if (tag === 0xd9) return scan && p === b.length;
    if (p + 2 > b.length) return false;
    const n = b.readUInt16BE(p);
    if (n < 2 || p + n > b.length) return false;
    if (tag >= 0xc0 && tag <= 0xc2) {
      if (frame || n < 11 || n !== 8 + 3 * b[p + 7] || !sizeOK(b.readUInt16BE(p + 5), b.readUInt16BE(p + 3))) return false;
      frame = true;
    }
    if (tag === 0xda) {
      if (!frame || n < 8 || n !== 6 + 2 * b[p + 2]) return false;
      inScan = scan = true;
    }
    p += n;
  }
  return false;
}

function imageExtension(file) {
  if (!file || !file.buffer.length || file.buffer.length > MAX_BYTES) return null;
  const ext = path.extname(file.originalname).toLowerCase(), mime = file.mimetype;
  const expected = ext === ".png" ? "image/png" : [".jpg", ".jpeg"].includes(ext) ? "image/jpeg" : "";
  if (!expected || (mime && mime !== "application/octet-stream" && mime !== expected)) return null;
  return (ext === ".png" ? isPng(file.buffer) : isJpeg(file.buffer)) ? ext : null;
}

function receiptImageUpload(name, dir, urlBase) {
  const receive = multer({ storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BYTES + 1, files: 1, fields: 0, parts: 2 } }).single(name);
  return (req, res, next) => receive(req, res, async err => {
    if (err) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400)
      .json({ error: "画像は1ファイル、2 MiBまでです。" });
    const ext = imageExtension(req.file);
    if (!ext) return res.status(400).json({ error: "PNGまたはJPEGの画像を選んでください（各辺4096px、合計8メガピクセルまで）。" });
    try {
      await fs.mkdir(dir, { recursive: true });
      // 同じディスクに書き切ってから差し替える。検証や保存の途中で既存画像を壊さない。
      const temp = path.join(dir, "." + randomUUID() + ".tmp");
      const file = await fs.open(temp, "wx");
      try {
        try { await file.writeFile(req.file.buffer); } finally { await file.close(); }
        await fs.rename(temp, path.join(dir, name + ext));
      } finally { await fs.rm(temp, { force: true }); }
      res.json({ ok: true, path: urlBase + "/" + name + ext, size: req.file.buffer.length });
    } catch (e) { next(e); }
  });
}

module.exports = { receiptImageUpload, imageExtension, MAX_BYTES };
