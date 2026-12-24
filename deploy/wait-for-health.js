// 配備や再起動の後、HTTP応答とDBの稼働を確認できるまで期限付きで待つ。
const { setTimeout: wait } = require("node:timers/promises");

async function waitForHealth(port, { timeout = 60_000, interval = 1000 } = {}) {
  const until = performance.now() + timeout;
  const url = `http://127.0.0.1:${port}/api/health`;
  while (performance.now() < until) {
    try {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(1, Math.min(2000, Math.ceil(until - performance.now())))),
      });
      if (response.ok) {
        if ((await response.json())?.ok === true) return true;
      } else {
        await response.body?.cancel();
      }
    } catch (_) { /* 起動待ち・一時障害は終了時刻まで確認する。 */ }
    await wait(Math.max(0, Math.min(interval, until - performance.now())));
  }
  return false;
}

module.exports = { waitForHealth };
if (require.main === module) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) process.exitCode = 1;
  else waitForHealth(port).then(ok => {
    const log = ok ? console.info : console.error;
    log(`稼働確認（${port}）: ${ok ? "正常" : "正常応答を確認できませんでした"}`);
    if (!ok) process.exitCode = 1;
  });
}
