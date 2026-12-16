#!/usr/bin/node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { decode } = require("/opt/ktta/deploy/entry-mail-r2.js");

const id = /^ktta-r2-mail-proof-(\d{6,20}-\d{1,3})\.[A-Za-z0-9]+$/.exec(path.basename(__dirname))?.[1];
assert.ok(id, "試験ディレクトリからしか実行できません");
const name = "ktta-entry-mail-accepted-v1.json.gz";
const origin = "r2:ktta-mail-proof/";
const dir = "verification/mail-timer-" + id + "/";
const root = "r2:ktta-backups/";
const object = root + dir + name;
const flags = ["--contimeout", "8s", "--timeout", "20s", "--retries", "1", "--low-level-retries", "2"];
const run = args => execFileSync("/usr/bin/rclone", [...flags, ...args], {
  stdio: ["ignore", "pipe", "pipe"], timeout: 25000, maxBuffer: 8 * 1024 * 1024 + 2048,
});
const present = () => run(["lsf", root, "-R", "--max-depth", "3", "--files-only", "--include", "/" + dir + name])
  .toString().split(/\r?\n/).includes(dir + name);
const args = process.argv.slice(2);
if (flags.every((flag, i) => args[i] === flag)) args.splice(0, flags.length);

try {
  if (args[0] === "lsf") {
    assert.deepEqual(args, ["lsf", origin, "--files-only", "--include", "/" + name]);
    if (present()) process.stdout.write(name + "\n");
  } else if (args[0] === "cat") {
    assert.deepEqual(args, ["cat", origin + name, "--count", "8388609"]);
    process.stdout.write(run(["cat", object, "--count", "8388609"]));
  } else if (args[0] === "copy") {
    const file = fs.realpathSync(args[1]);
    assert.deepEqual(args, ["copy", args[1], origin, "--no-traverse", "--ignore-times"]);
    assert.match(file, /^\/tmp\/ktta-entry-mail-r2-[A-Za-z0-9]+\/ktta-entry-mail-accepted-v1\.json\.gz$/);
    // 本物の記録を間違えて送らないよう、この試験で作った二つの照合キーだけを許す。
    const { keys } = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "fixture.json")));
    const { accepted } = decode(fs.readFileSync(file));
    assert.ok(accepted.size === 1 || accepted.size === 2);
    assert.ok(accepted.has(keys.first) && [...accepted.keys()].every(key => key === keys.first || key === keys.second));
    run(["copy", file, root + dir, "--no-traverse", "--ignore-times"]);
  } else if (args[0] === "fixture-cleanup") {
    assert.deepEqual(args, ["fixture-cleanup"]);
    if (present()) run(["deletefile", object]);
    assert.equal(present(), false, "試験専用オブジェクトが残っています");
    console.log(JSON.stringify({ testObjectRemoved: dir + name }));
  } else {
    throw new Error("試験以外のR2操作は禁止");
  }
} catch (error) {
  // R2の応答やパスに認証情報が含まれても、ワークフローログには出さない。
  const category = String(error.stderr || "").match(/\b(?:AccessDenied|NoSuchKey|NoSuchBucket|InvalidRequest|SignatureDoesNotMatch|InternalError)\b/)?.[0];
  process.stderr.write("R2 fixture operation failed: " + [args[0], error.code || error.status, category].filter(Boolean).join(" ") + "\n");
  process.exitCode = 1;
}
