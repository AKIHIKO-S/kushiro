#!/usr/bin/env node
// 退避と読み戻しの検証で、外部のR2を使わずにファイルをやり取りする代替プログラム。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const name = "ktta-entry-mail-accepted-v1.json.gz";
const root = "r2:ktta-fixture/";
const file = path.join(__dirname, name);
const [operation, input, ...rest] = process.argv.slice(10);

if (fs.existsSync(path.join(__dirname, "connection-failed"))) process.exit(1);
if (operation === "lsf") {
  assert.deepEqual([input, ...rest], [root, "--files-only", "--include", "/" + name]);
  if (fs.existsSync(file)) process.stdout.write(name + "\n");
} else if (operation === "cat") {
  assert.deepEqual([input, ...rest], [root + name, "--count", "8388609"]);
  process.stdout.write(fs.readFileSync(file));
} else if (operation === "copy") {
  assert.deepEqual(rest, [root, "--no-traverse", "--ignore-times"]);
  assert.equal(path.basename(input), name);
  fs.copyFileSync(input, file);
} else {
  throw new Error("試験用の操作ではありません");
}
