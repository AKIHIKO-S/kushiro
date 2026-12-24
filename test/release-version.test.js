// 配備時に見せる版番号の管理を検証する。通常更新とメジャー更新で進め方が異なる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { publishReleaseVersion } = require("../lib/release-version");

test("表示版は通常配備ごとに進み、メジャー配備だけで先頭が変わる", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-release-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "version");
  assert.equal(publishReleaseVersion("minor", file), "ver1.01");
  assert.equal(publishReleaseVersion("minor", file), "ver1.02");
  fs.writeFileSync(file, "1.99\n");
  assert.equal(publishReleaseVersion("minor", file), "ver1.100");
  assert.equal(publishReleaseVersion("major", file), "ver2.00");
  assert.equal(publishReleaseVersion("minor", file), "ver2.01");
  assert.equal(fs.readFileSync(file, "utf8"), "2.01\n");
  assert.throws(() => publishReleaseVersion("unknown", file), /更新区分/);
  assert.equal(fs.readFileSync(file, "utf8"), "2.01\n");

  fs.writeFileSync(file, "broken\n");
  assert.throws(() => publishReleaseVersion("minor", file), /形式/);
  assert.equal(fs.readFileSync(file, "utf8"), "broken\n");
});
