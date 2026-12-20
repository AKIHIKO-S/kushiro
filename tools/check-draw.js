"use strict";

// Codexで転記した大会前の組合せを、DB・通信を使わず紙の順番と照合する。
const fs = require("node:fs");
const check = require("../lib/original-draw");
try {
  const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
  const parts = data.brackets || [data], seen = new Set();
  if (!Array.isArray(parts) || !parts.length) throw Error();
  const refs=process.argv[3] && JSON.parse(fs.readFileSync(process.argv[3],"utf8").replace(/^\uFEFF/,"")).events;
  if (process.argv[3] && (!Array.isArray(refs) || refs.length!==parts.length)) throw Error();
  for (const [i,part] of parts.entries()) {
    if (refs) part.paper_draw=refs.find(r=>r.event===part.event);
    const event = String(part.event || "").normalize("NFKC").replace(/\s/g,"");
    const result = !event || seen.has(event) ? {error:"種目名が空欄または重複しています"} :
      (data.verify_draw ?? part.verify_draw) !== true ? {error:"原本照合の verify_draw を true にしてください"} :
      !part.paper_draw ? {error:"独立に読んだ原本照合表が必要です"} : check(part);
    seen.add(event);
    delete result.hashes;
    process.stdout.write(JSON.stringify({ event_index:i+1, ...result }) + "\n");
    if (result.error) process.exitCode = 1;
  }
  // 個人情報を含む結合ファイルは指定時だけ新規作成し、既存ファイルは上書きしない。
  if (!process.exitCode && process.argv[4]) fs.writeFileSync(process.argv[4],JSON.stringify(data),{flag:"wx",mode:0o600});
} catch {
  process.stderr.write("取込用JSON、原本照合用JSONの種目数と、新規出力先を確認してください。\n");
  process.exitCode = 1;
}
