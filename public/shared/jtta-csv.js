"use strict";
// JTTA Parkの会員一覧CSV(または貼り付け表)を、取込用の行(氏名・ふりがな・会員ID)へ読み替える。
// 列名「会員ID・姓・名・姓(カナ)・名(カナ)」を自動で見つけ、状況・請求などその他の列は無視する。
// 文字コードはUTF-8(BOM付き可)とShift_JISの両方。括弧の全角/半角・空白の違いは吸収する。
(function (root) {
  function decode(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, ""); }
    catch (_) { return new TextDecoder("shift_jis").decode(bytes); }
  }
  // 引用符・改行入りの欄に対応した簡易CSV(区切りはタブかカンマ)
  function parseTable(text) {
    const src = String(text || "").replace(/^﻿/, "");
    const first = src.split(/\r?\n/, 1)[0] || "";
    const sep = first.includes("\t") ? "\t" : ",";
    const rows = []; let row = [], cell = "", quoted = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (quoted) {
        if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === sep) { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && src[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim() !== ""));
  }
  const key = (s) => String(s || "").normalize("NFKC").replace(/[\s　]+/g, "").replace(/（/g, "(").replace(/）/g, ")");
  function toRows(text) {
    const table = parseTable(text);
    const want = { id: "会員ID", sei: "姓", mei: "名", seiK: "姓(カナ)", meiK: "名(カナ)" };
    for (let h = 0; h < Math.min(table.length, 5); h++) {
      const heads = table[h].map(key);
      const at = {};
      for (const [k, label] of Object.entries(want)) at[k] = heads.indexOf(key(label));
      if (at.id >= 0 && at.sei >= 0 && at.mei >= 0 && at.seiK >= 0 && at.meiK >= 0) {
        const cell = (r, i) => String(r[i] ?? "").trim();
        return { mode: "header", rows: table.slice(h + 1).map(r => ({
          name: [cell(r, at.sei), cell(r, at.mei)].filter(Boolean).join(" "),
          furigana: [cell(r, at.seiK), cell(r, at.meiK)].filter(Boolean).join(" "),
          jtta_id: cell(r, at.id) })).filter(r => r.name || r.furigana || r.jtta_id) };
      }
    }
    // 見出しが無い表: 氏名 / ふりがな / 会員ID の3列
    const body = table.filter(r => r.length >= 3 && !/^(氏名|名前|name)$/i.test(String(r[0]).trim()));
    return { mode: "plain", rows: body.map(r => ({ name: String(r[0]).trim(), furigana: String(r[1]).trim(), jtta_id: String(r[2]).trim() })) };
  }
  root.JttaCsv = { decode, parseTable, toRows };
  if (typeof module !== "undefined") module.exports = root.JttaCsv;
})(typeof window !== "undefined" ? window : globalThis);
