"use strict";

// Codexで転記した大会前の組合せを、DB・通信を使わず紙の順番と照合する。
const fs = require("node:fs");
const check = require("../lib/original-draw");
try {
  const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
  const parts = data.brackets || [data], seen = new Set();
  if (!Array.isArray(parts) || !parts.length) throw Error();
  for (const [i,part] of parts.entries()) {
    const event = String(part.event || "").normalize("NFKC").replace(/\s/g,"");
    const result = !event || seen.has(event) ? {error:"種目名が空欄または重複しています"} :
      (data.verify_draw ?? part.verify_draw) !== true ? {error:"原本照合の verify_draw を true にしてください"} : check(part);
    seen.add(event);
    process.stdout.write(JSON.stringify({ event_index:i+1, ...result }) + "\n");
    if (result.error) process.exitCode = 1;
  }
} catch {
  process.stderr.write("原本照合用のJSONファイルを指定してください。\n");
  process.exitCode = 1;
}
