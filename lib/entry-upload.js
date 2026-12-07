// 公開Excelの同期解析は使い捨ての子プロセス内だけで行う。待ち行列にファイルを溜めない。
const { fork } = require("node:child_process");
const { LIMITS, WorkbookLimit, readLimitedWorkbook } = require("./entry-upload-workbook");
const INPUT_BYTES = LIMITS.input;
const TIMEOUT_MS = 5000;
const FAILED = "Excelファイルを読み取れませんでした。";
let active = 0;

async function readPublicEntry(buf, config, timeoutMs = TIMEOUT_MS) {
  if (!buf.length || buf.length > INPUT_BYTES) return { error: "Excelファイルは1 MiBまでです。" };
  if (active >= 2) return { busy: true, error: "ほかのExcelを読み取り中です。少し待ってからお試しください。" };
  active++;
  try {
    return await new Promise(resolve => {
      const child = fork(__filename, [], {
        env: {}, execArgv: ["--max-old-space-size=96"], serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      let result;
      const timer = setTimeout(() => {
        result = { error: "Excelの読み取りが制限時間を超えました。" };
        child.kill("SIGKILL");
      }, timeoutMs);
      child.once("message", msg => { if (!result) result = msg; });
      child.once("error", () => { child.kill("SIGKILL"); });
      child.once("close", () => {
        clearTimeout(timer);
        resolve(result || { error: FAILED });
      });
      child.send({ buf, config }, err => { if (err) child.kill("SIGKILL"); });
    });
  } finally { active--; }
}

if (require.main === module) {
  process.once("message", ({ buf, config }) => {
    let result;
    try {
      const { readEntryWorkbook } = require("./entry-template");
      result = readEntryWorkbook(readLimitedWorkbook(buf), config);
      if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) {
        result = { error: "記入内容が多すぎます。ファイルを分けてください。" };
      }
    } catch (e) { result = { error: e instanceof WorkbookLimit ? e.message : FAILED }; }
    process.send(result, () => process.disconnect());
  });
}
module.exports = { readPublicEntry, INPUT_BYTES };
