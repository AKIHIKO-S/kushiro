const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const SNAP = /^(auto|manual|prerestore)_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d(?:_[a-f0-9]{16})?\.db$/;
const fail = () => { throw new Error("スナップショット保存先の所有者・権限・専用用途を確認できません。"); };
const mode = st => st.mode & 0o7777;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

function absolute(p) {
  const abs = path.resolve(p);
  // macOSが提供するルート所有の標準別名だけを展開する。任意の親リンクは許さない。
  return process.platform === "darwin" ? abs.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : abs;
}

function openStore(dbPath, configured) {
  const uid = process.geteuid();
  const db = absolute(dbPath), parent = path.dirname(db);
  const tmp = absolute(os.tmpdir());
  const id = crypto.createHash("sha256").update(db).digest("hex").slice(0, 32);
  const memory = dbPath === ":memory:";
  const temporary = parent === tmp || parent === absolute("/tmp");
  const defaultDir = memory ? path.join(tmp, "ktta-memory-" + crypto.randomUUID())
    : path.join(parent, temporary ? "ktta-snapshots-" + id : "snapshots");
  const dir = configured ? absolute(configured) : defaultDir;
  const marker = ".ktta-snapshots-" + id;
  const dedicatedDefault = !memory && !temporary && dir === defaultDir;
  let identity;

  function checkParents() {
    if ([tmp, absolute("/tmp"), absolute("/tmp/snapshots")].includes(dir) ||
        dir === "/" || db === dir || db.startsWith(dir + "/")) fail();
    for (let p = path.dirname(dir); ; p = path.dirname(p)) {
      const s = fs.lstatSync(p);
      if (!s.isDirectory() || (s.uid !== uid && s.uid !== 0)) fail();
      // stickyなOSの一時置場の子は使えるが、一時置場自身は決して変更しない。
      if ((s.mode & 0o022) && !(s.uid === 0 && (s.mode & 0o1000))) fail();
      if (p === path.dirname(p)) break;
    }
  }
  function entries() {
    return fs.readdirSync(dir).map(name => {
      const file = path.join(dir, name), st = fs.lstatSync(file);
      const base = name.replace(/-(?:journal|wal|shm)$/, "").replace(/^\.pending-/, "");
      if ((name !== marker && !SNAP.test(base)) || !st.isFile() || st.nlink !== 1 || st.uid !== uid) fail();
      return { name, file, st };
    });
  }
  function protect(file, before, bits, directory) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK |
      (directory ? fs.constants.O_DIRECTORY : 0));
    try {
      const st = fs.fstatSync(fd);
      if (!same(st, before) || st.uid !== uid || (!directory && (!st.isFile() || st.nlink !== 1))) fail();
      if (process.platform === "darwin") {
        // POSIXモードだけではmacOSの追加ACLを打ち消せない。検証済みの同じinodeだけを対象にする。
        const r = require("node:child_process").spawnSync("/bin/chmod", ["-N", "/dev/fd/3"], { stdio: ["ignore", "ignore", "ignore", fd] });
        if (r.status !== 0) fail();
      }
      if (mode(st) !== bits) fs.fchmodSync(fd, bits);
      if (mode(fs.fstatSync(fd)) !== bits) fail();
    } finally { fs.closeSync(fd); }
  }
  function inspect(create = false, boot = false) {
    checkParents();
    let st = fs.lstatSync(dir, { throwIfNoEntry: false });
    const existing = !!st;
    if (!st) {
      if (identity) fail();
      if (!create) return [];
      fs.mkdirSync(dir, { mode: 0o700 });
      st = fs.lstatSync(dir);
      boot = true;
    }
    if (!st.isDirectory() || st.uid !== uid || (identity && !same(st, identity))) fail();
    if (!dedicatedDefault && mode(st) !== 0o700) fail();
    const all = entries(); // 不明な共有物やリンクが一つでもあれば、chmodより先に止める。
    const marked = all.some(e => e.name === marker);
    const customEmpty = !dedicatedDefault && existing && !marked && all.length === 0;
    if ((!dedicatedDefault && existing && !marked && !customEmpty) || (identity && !marked)) fail();
    if (boot) {
      if (mode(st) !== 0o700 && !(dedicatedDefault && (mode(st) & 0o700) === 0o700 &&
          fs.lstatSync(parent).uid === uid && !(fs.lstatSync(parent).mode & 0o022))) fail();
      if (!customEmpty) protect(dir, st, 0o700, true);
      else if (process.platform === "darwin") {
        // 明示された空の0700をそのまま使う。追加ACLがある場所は勝手に解除しない。
        const r = require("node:child_process").spawnSync("/usr/bin/find",
          [dir, "-prune", "-acl", "-exec", "/usr/bin/false", "{}", "+"], { stdio: "ignore" });
        if (r.status !== 0) fail();
      }
      for (const e of entries()) protect(e.file, e.st, 0o600, false);
      if (!marked) fs.closeSync(fs.openSync(path.join(dir, marker), "wx", 0o600));
      identity = st;
    } else if (!identity || mode(st) !== 0o700 || all.some(e => mode(e.st) !== 0o600)) fail();
    return all.filter(e => SNAP.test(e.name));
  }
  inspect(false, true); // SQLiteが起動復旧候補を開く前に旧世代を保護する。
  function reserve(kind) {
    inspect(true);
    const ts = new Date().toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");
    const name = kind + "_" + ts + "_" + crypto.randomBytes(8).toString("hex") + ".db";
    const pending = path.join(dir, ".pending-" + name);
    const fd = fs.openSync(pending, "wx", 0o600);
    let reserved;
    try { reserved = fs.fstatSync(fd); } finally { fs.closeSync(fd); }
    function current() {
      checkParents();
      const parent = fs.lstatSync(dir);
      if (!same(parent, identity) || !parent.isDirectory() || mode(parent) !== 0o700) fail();
      const st = fs.lstatSync(pending, { throwIfNoEntry: false });
      if (st && (!same(st, reserved) || !st.isFile() || st.nlink !== 1)) fail();
      return st;
    }
    return { name, pending, publish() {
      const st = current();
      if (!st) fail();
      protect(pending, st, 0o600, false);
      fs.renameSync(pending, path.join(dir, name));
    }, discard() { if (current()) fs.unlinkSync(pending); } };
  }
  return { inspect, reserve };
}
function snapshotStorage(dbPath, configured) {
  let store, disabled;
  function disable() {
    if (!disabled) {
      disabled = new Error("安全網スナップショットを停止しました。保存先の専用用途・命名・OS権限を確認して再起動してください。");
      disabled.code = "SNAPSHOT_STORAGE_DISABLED";
      console.warn("[snapshot] " + disabled.message);
    }
    return disabled;
  }
  // ファイル機能を停止しても、健全な大会DBは通常どおり開ける。
  try {
    if (!["linux", "darwin"].includes(process.platform) || typeof process.geteuid !== "function") fail();
    store = openStore(dbPath, configured);
  } catch (_) { disable(); }
  function guarded(method, arg) {
    if (disabled) throw disabled;
    try { return store[method](arg); } catch (_) { throw disable(); }
  }
  return { inspect: () => guarded("inspect"), reserve: kind => guarded("reserve", kind) };
}
module.exports = { snapshotStorage };
