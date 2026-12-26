// PDF.js 更新時に、原本順・氏名・所属と、次の読込の両方を確認する。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { once } = require("node:events");
const PDFDocument = require("pdfkit");
const { parsePdfBuffer } = require("../tools/parse_pdf_bracket");

test("合成の対戦表を連続で読み込んでも枠と選手・所属の対応が変わらない", async () => {
  const players = ["甲", "乙", "丙", "丁"].map((suffix, i) => ({
    seed: i + 1, name: "合成 " + suffix, team: i % 2 ? "架空西卓球部" : "架空東卓球部",
  }));
  const doc = new PDFDocument();
  const chunks = [];
  doc.on("data", chunk => chunks.push(chunk));
  const finished = once(doc, "end");
  doc.font(path.join(__dirname, "../assets/fonts/NotoSansCJKjp-Regular.otf")).fontSize(14);
  doc.text("男子シングルス", 80, 60);
  players.forEach(({ seed, name, team }, i) => doc.text(seed + " " + name + "（" + team + "）", 80, 120 + i * 40));
  doc.end();
  await finished;
  const bytes = Buffer.concat(chunks);
  for (let i = 0; i < 2; i++) {
    const bracket = await parsePdfBuffer(bytes, { format: "singles" });
    assert.equal(bracket.event, "男子シングルス");
    assert.equal(bracket.placement, "as_drawn");
    assert.deepEqual(bracket.players.map(({ seed, name, team }) => ({ seed, name, team })), players);
  }
});
