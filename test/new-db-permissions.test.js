// 大会DBの作成時に、関係するファイルを所有者だけが読める状態にすることを検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("新規大会DBと書き込み中の補助ファイルは最初から所有者だけが読める", { skip: process.platform === "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-private-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["-e", `
    process.umask(0o022);
    const db = require("./db"), fs = require("node:fs"), assert = require("node:assert/strict");
    db.kvSet("test", "fixture");
    for (const suffix of ["", "-wal", "-shm"]) {
      assert.equal(fs.statSync(process.env.DB_PATH + suffix).mode & 0o777, 0o600, suffix || "DB");
    }
  `], { cwd: path.join(__dirname, ".."), encoding: "utf8",
    env: { ...process.env, DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: path.join(dir, "snapshots") } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
