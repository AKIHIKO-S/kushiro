const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const express = require("express");
const { PNG } = require("pngjs");
const XLSX = require("xlsx");
const { receiptImageUpload, imageExtension, MAX_BYTES } = require("../lib/receipt-image-upload");

function png(width, height, opts) {
  return PNG.sync.write({ width, height, data: Buffer.alloc(width * height * 4, 255) }, opts);
}
// 8x8の無地JPEG。外部の画像・印影を使わない。
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAA//Z", "base64");

test("画像の中身・寸法・バイト数を確認し、JPEGの両方の拡張子を維持する", () => {
  const inspect = (buffer, originalname, mimetype) => imageExtension({ buffer, originalname, mimetype });
  assert.equal(inspect(jpeg, "sample.jpg", "image/jpeg"), ".jpg");
  assert.equal(inspect(jpeg, "sample.jpeg", "application/octet-stream"), ".jpeg");
  assert.equal(inspect(jpeg, "sample.png", "image/png"), null);
  assert.equal(inspect(png(4096, 1), "sample.png", "image/png"), ".png");
  assert.equal(inspect(png(4097, 1), "sample.png", "image/png"), null);
  const large = png(750, 750, { deflateLevel: 0 });
  assert.ok(large.length > MAX_BYTES);
  assert.equal(inspect(large, "sample.png", "image/png"), null);
});

test("印鑑・ロゴの既存URLと画像を維持し、通常のExcel文書は保存しない", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ktta-image-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = express();
  app.post("/seal", receiptImageUpload("seal", dir, "/uploads"));
  app.post("/logo", receiptImageUpload("logo", dir, "/shared/assets"));
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (name, filename, type, content) => {
    const form = new FormData();
    form.append(name, new Blob([content], { type }), filename);
    return fetch("http://127.0.0.1:" + server.address().port + "/" + name, { method: "POST", body: form });
  };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["テスト"]]), "合成");
  const doc = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  for (const [name, ext, buf, type, base] of [
    ["seal", ".png", png(16, 16), "image/png", "/uploads"],
    ["logo", ".jpeg", jpeg, "image/jpeg", "/shared/assets"],
  ]) {
    const result = await post(name, "sample" + ext, type, buf);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, path: base + "/" + name + ext, size: buf.length });
    const refusal = await post(name, "sample.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", doc);
    assert.equal(refusal.status, 400);
    assert.deepEqual(await fs.readFile(path.join(dir, name + ext)), buf);
  }
  assert.deepEqual((await fs.readdir(dir)).sort(), ["logo.jpeg", "seal.png"]);
});
