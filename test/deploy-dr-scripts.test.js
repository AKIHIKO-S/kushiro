// Oracle が使えなくなったときの備え(deploy/ の追加スクリプト)のテスト。実際の Ubuntu・R2・Cloudflare には触れない。
// 偽の rclone(フォルダ間コピー)と一時フォルダだけで、次を確かめる:
//  ① 追加の退避(offsite-extra-r2.sh): 運営アカウントDB・印鑑ロゴ・鍵ファイルを暗号化して送る。平文は遠隔に置かない。合言葉が無い・緩いときは何も送らない。復号して元に戻る
//  ② 待機の取り込み(standby-sync.sh): 最新の世代を取り込む。動いている ktta・壊れたgz・整合性NGのときは今の DB を変えない
//  ③ 新サーバー構築(new-server.sh): DRY_RUN で手順が出て、何も変えない。構文が通る
//  ④ nginx 設定: 必須の指示が入り、秘密を含まない。⑤ Cloudflare IP 設定の生成(偽の curl)
// 実行: node --test test/deploy-dr-scripts.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const D = path.join(__dirname, "..", "deploy");
const has = (c) => spawnSync("bash", ["-c", `command -v ${c}`]).status === 0;
const need = ["sqlite3", "openssl", "gzip", "tar"].filter((c) => !has(c));
const skip = need.length ? "必要なコマンドが無い: " + need.join(",") : false;
const tmp = () => fs.mkdtempSync(path.join(process.env.TEST_TMP || os.tmpdir(), "ktta-dr-"));
const sh = (cmd, env, opts) => spawnSync("bash", ["-c", cmd], { env: { ...process.env, ...env }, encoding: "utf8", ...(opts || {}) });

// 偽の rclone: "r2:バケット/パス/" を $FAKE_REMOTE/バケット/パス/ のフォルダに見立てる
function fakeRclone(dir, remoteRoot) {
  const f = path.join(dir, "rclone");
  fs.writeFileSync(f, `#!/usr/bin/env bash
R="${remoteRoot}"
map() { echo "$R/\${1#r2:}"; }
cmd="$1"; shift
case "$cmd" in
  copy) args=(); for a in "$@"; do case "$a" in --*) ;; [0-9]) ;; *) args+=("$a");; esac; done
        src="\${args[0]}"; dst="\${args[1]}"
        case "$src" in r2:*) src="$(map "$src")";; esac
        case "$dst" in r2:*) dst="$(map "$dst")";; esac
        mkdir -p "$dst"; cp "$src" "$dst/" ;;
  lsf)  fmt=0; target=""; for a in "$@"; do case "$a" in --format) ;; s) fmt=1;; --files-only) ;; *) target="$a";; esac; done
        p="$(map "$target")"
        if [ "$fmt" = 1 ]; then [ -f "$p" ] && wc -c < "$p" | tr -d ' ' || true
        else [ -d "$p" ] && ls -1 "$p" || true; fi ;;
  *) echo "fake rclone: 未対応 $cmd" >&2; exit 2 ;;
esac
`, { mode: 0o755 });
  return f;
}

test("構文: 追加したスクリプトはすべて bash -n を通る", () => {
  for (const f of ["offsite-extra-r2.sh", "standby-sync.sh", "new-server.sh", "nginx-cloudflare-realip.sh"]) {
    const r = spawnSync("bash", ["-n", path.join(D, f)], { encoding: "utf8" });
    assert.strictEqual(r.status, 0, f + ": " + r.stderr);
  }
});

test("① 追加の退避: 暗号化して送り、平文を置かない。復号して元に戻る。既存の遠隔ファイルは触らない", { skip }, () => {
  const t = tmp(), remote = path.join(t, "remote"), bin = path.join(t, "bin");
  fs.mkdirSync(bin); fs.mkdirSync(path.join(remote, "ktta-backups-secure/extra"), { recursive: true });
  fakeRclone(bin, remote);
  const pre = path.join(remote, "ktta-backups-secure/extra/old-keep.txt"); fs.writeFileSync(pre, "既存");
  const dbf = path.join(t, "tournament.db");
  assert.strictEqual(sh(`sqlite3 '${dbf}.operators.db' "CREATE TABLE a(email TEXT); INSERT INTO a VALUES('架空@example.invalid');"`).status, 0);
  const seal = path.join(t, "seal"); fs.mkdirSync(seal); fs.writeFileSync(path.join(seal, "seal.png"), "PNGDATA"); fs.writeFileSync(path.join(seal, "logo.png"), "LOGO"); fs.writeFileSync(path.join(seal, "other.txt"), "対象外");
  const sa = path.join(t, "sa.json"); fs.writeFileSync(sa, '{"private_key":"架空の鍵"}');
  const pass = path.join(t, "pass"); fs.writeFileSync(pass, "架空の合言葉\n", { mode: 0o600 });
  const env = { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "none.env"), DB_PATH: dbf, SEAL_DIR: seal, GOOGLE_SA_KEY_FILE: sa, BACKUP_PASS_FILE: pass, TMPDIR: t };
  const r = sh(`bash '${D}/offsite-extra-r2.sh'`, env);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const dir = path.join(remote, "ktta-backups-secure/extra");
  const files = fs.readdirSync(dir).filter((f) => f !== "old-keep.txt");
  assert.strictEqual(files.length, 3, files.join(","));
  assert.strictEqual(fs.readFileSync(pre, "utf8"), "既存", "既存は変わらない");
  // 平文が無い: SQLiteの先頭・印鑑の中身・鍵の文字列が遠隔のどのファイルにも無い
  for (const f of files) {
    const b = fs.readFileSync(path.join(dir, f));
    assert.ok(!b.includes("SQLite format 3") && !b.includes("PNGDATA") && !b.includes("架空の鍵"), f + " が平文を含む");
  }
  // 復号して元に戻る
  const opsEnc = files.find((f) => f.startsWith("operators-"));
  const dec = sh(`openssl enc -d -aes-256-cbc -pbkdf2 -in '${path.join(dir, opsEnc)}' -pass 'file:${pass}' | gunzip > '${t}/ops.db' && sqlite3 '${t}/ops.db' "SELECT email FROM a"`);
  assert.strictEqual(dec.stdout.trim(), "架空@example.invalid");
  const sealEnc = files.find((f) => f.startsWith("seal-"));
  const tarList = sh(`openssl enc -d -aes-256-cbc -pbkdf2 -in '${path.join(dir, sealEnc)}' -pass 'file:${pass}' | tar -tzf -`);
  assert.deepStrictEqual(tarList.stdout.trim().split("\n").sort(), ["logo.png", "seal.png"], "印鑑とロゴだけ(他のファイルは入れない)");
});

test("① 合言葉が無い・権限が緩いときは、何も送らず失敗する", { skip }, () => {
  const t = tmp(), remote = path.join(t, "remote"), bin = path.join(t, "bin");
  fs.mkdirSync(bin); fs.mkdirSync(remote);
  fakeRclone(bin, remote);
  const dbf = path.join(t, "tournament.db"); sh(`sqlite3 '${dbf}.operators.db' "CREATE TABLE a(x)"`);
  const base = { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "none.env"), DB_PATH: dbf, TMPDIR: t };
  let r = sh(`bash '${D}/offsite-extra-r2.sh'`, { ...base, BACKUP_PASS_FILE: path.join(t, "nopass") });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /合言葉のファイルがありません/);
  const loose = path.join(t, "loose"); fs.writeFileSync(loose, "x\n", { mode: 0o644 });
  r = sh(`bash '${D}/offsite-extra-r2.sh'`, { ...base, BACKUP_PASS_FILE: loose });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /権限/);
  assert.deepStrictEqual(fs.readdirSync(remote), [], "何も送っていない");
});

function standbySetup(t) {
  const remote = path.join(t, "remote"), bin = path.join(t, "bin");
  fs.mkdirSync(bin); fs.mkdirSync(path.join(remote, "ktta-backups/db"), { recursive: true });
  fakeRclone(bin, remote);
  const mk = (name, rows) => {
    const p = path.join(t, name.replace(".gz", ""));
    sh(`sqlite3 '${p}' "CREATE TABLE tournaments(id TEXT); ${rows.map((r) => `INSERT INTO tournaments VALUES('${r}');`).join("")}"`);
    sh(`gzip -c '${p}' > '${path.join(remote, "ktta-backups/db", name)}'`);
  };
  mk("ktta-20261130-030001.db.gz", ["old"]);
  mk("ktta-20261201-030001.db.gz", ["mid"]);
  mk("ktta-20261202-030001.db.gz", ["newest"]);
  const dbf = path.join(t, "standby", "tournament.db");
  const env = { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "none.env"), STANDBY_DB_PATH: dbf, SERVICE_ACTIVE_CMD: "false", TMPDIR: t, OFFSITE_R2_REMOTE: "r2:ktta-backups/db/" };
  return { remote, dbf, env };
}

test("② 待機の取り込み: 最新の世代を取り込み、直前のDBを .prev に残す。既存DBは取り込み前に退避", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); sh(`sqlite3 '${dbf}' "CREATE TABLE tournaments(id TEXT); INSERT INTO tournaments VALUES('before');"`);
  fs.writeFileSync(dbf + "-wal", "古いWAL");
  const r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(sh(`sqlite3 '${dbf}' "SELECT id FROM tournaments"`).stdout.trim(), "newest");
  assert.strictEqual(sh(`sqlite3 '${dbf}.prev' "SELECT id FROM tournaments"`).stdout.trim(), "before");
  assert.ok(!fs.existsSync(dbf + "-wal"), "古いWALは消す");
});

test("② 安全装置: ktta が動いている・壊れたgz・整合性NG・空のR2 では、いまのDBを変えない", { skip }, () => {
  const t = tmp(), { remote, dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); sh(`sqlite3 '${dbf}' "CREATE TABLE tournaments(id TEXT); INSERT INTO tournaments VALUES('keep');"`);
  const keep = () => sh(`sqlite3 '${dbf}' "SELECT id FROM tournaments"`).stdout.trim();
  // 動いている
  let r = sh(`bash '${D}/standby-sync.sh'`, { ...env, SERVICE_ACTIVE_CMD: "true" });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /動いています/); assert.strictEqual(keep(), "keep");
  // 壊れた gz(最新を壊す)
  const latest = path.join(remote, "ktta-backups/db/ktta-20261202-030001.db.gz");
  fs.writeFileSync(latest, "これはgzipではない");
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /壊れています/); assert.strictEqual(keep(), "keep");
  // 整合性NG(SQLiteでない中身をgzip)
  sh(`printf 'not a database at all' | gzip -c > '${latest}'`);
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.strictEqual(keep(), "keep");
  // 大会の表が無い別物のDB
  sh(`rm -f '${t}/other.db' && sqlite3 '${t}/other.db' "CREATE TABLE x(a)" && gzip -c '${t}/other.db' > '${latest}'`);
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /大会の表が読めません/); assert.strictEqual(keep(), "keep");
  // R2 が空
  fs.rmSync(path.join(remote, "ktta-backups/db"), { recursive: true }); fs.mkdirSync(path.join(remote, "ktta-backups/db"));
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /ありません/); assert.strictEqual(keep(), "keep");
  // DRY_RUN は何も取り込まない
  const s2 = standbySetup(tmp());
  r = sh(`bash '${D}/standby-sync.sh'`, { ...s2.env, DRY_RUN: "1" });
  assert.strictEqual(r.status, 0); assert.ok(!fs.existsSync(s2.dbf), "DRY_RUNでは作らない");
});

test("③ 新サーバー構築: DRY_RUN で10手順が出て、何も作らない。引数が無ければ使い方を出す", () => {
  const t = tmp();
  const r = sh(`DRY_RUN=1 bash '${D}/new-server.sh' ktta.example.test`, { KTTA_ENV_FILE: path.join(t, "ktta.env"), APP_DIR: path.join(t, "app"), DATA_DIR: path.join(t, "data") });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  for (let i = 1; i <= 10; i++) assert.match(r.stdout, new RegExp("== " + i + "/10"), i + "番目の手順");
  assert.match(r.stdout, /setup_22\.x/); assert.match(r.stdout, /standby-sync\.sh/); assert.match(r.stdout, /ktta-managed/);
  assert.ok(!fs.existsSync(path.join(t, "ktta.env")) && !fs.existsSync(path.join(t, "data")), "DRY_RUNは何も作らない");
  const usage = sh(`bash '${D}/new-server.sh'`);
  assert.notStrictEqual(usage.status, 0); assert.match(usage.stdout, /使い方/);
  const bad = sh(`DRY_RUN=1 CERT_MODE=x bash '${D}/new-server.sh' a.test`);
  assert.notStrictEqual(bad.status, 0);
});

test("③ アーキテクチャの自動判定: arm64・amd64 は通り、Node の配布名が変わる。armhf などは止まる。22.04 と 24.04 で通る書き方", () => {
  const t = tmp(), bin = path.join(t, "bin"); fs.mkdirSync(bin);
  const dpkg = (arch) => { fs.writeFileSync(path.join(bin, "dpkg"), `#!/usr/bin/env bash\necho ${arch}\n`, { mode: 0o755 }); };
  const run = () => sh(`DRY_RUN=1 bash '${D}/new-server.sh' ktta.example.test`, { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "e"), APP_DIR: path.join(t, "a"), DATA_DIR: path.join(t, "d") });
  dpkg("arm64"); let r = run();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /アーキテクチャ: arm64 → linux-arm64/); assert.match(r.stdout, /linux-arm64 の tar\.xz/);
  dpkg("amd64"); r = run();
  assert.strictEqual(r.status, 0); assert.match(r.stdout, /アーキテクチャ: amd64 → linux-x64/);
  dpkg("armhf"); r = run();
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /未対応のアーキテクチャ/);
  // 手順に: git init 方式(置き場が空でなくても失敗しない)・better-sqlite3 の確認・ファイアウォール
  dpkg("arm64"); r = run();
  assert.match(r.stdout, /git init/); assert.match(r.stdout, /better-sqlite3 が読めるか確認/); assert.match(r.stdout, /iptables があれば、80\/443/);
  const src = fs.readFileSync(path.join(D, "new-server.sh"), "utf8");
  assert.match(src, /xz-utils/); assert.match(src, /python3/); assert.match(src, /SHASUMS256/, "Node の配布物はハッシュ検査");
  assert.ok(!src.includes('git clone "$REPO_URL" "$APP_DIR"'), "clone は使わない(空でない置き場で失敗するため)");
  // nginx: 22.04(1.18)・24.04(1.24)は "http2 on;" を知らない。listen に http2 を書く
  const ng = fs.readFileSync(path.join(D, "nginx-ktta-jp.conf"), "utf8");
  assert.match(ng, /listen 443 ssl http2;/); assert.ok(!/^\s*http2 on;/m.test(ng), "http2 on; は新しい nginx(1.25.1以降)専用");
});

test("④ nginx 設定: 必須の指示が入り、秘密を含まない。置換の目印が残っている", () => {
  const c = fs.readFileSync(path.join(D, "nginx-ktta-jp.conf"), "utf8");
  for (const must of ["client_max_body_size 50M", "proxy_buffering off", "proxy_read_timeout 3600s", "proxy_pass http://127.0.0.1:3000", "proxy_cache ktta_cache", "return 301 https://", "ssl_certificate_key /etc/ssl/private/ktta-jp.key"]) {
    assert.ok(c.includes(must), "必須: " + must);
  }
  assert.strictEqual((c.match(/__SERVER_NAME__/g) || []).length >= 2, true, "置換の目印");
  const originGuard = "include /etc/nginx/snippets/nginx-ktta-cloudflare-only.conf;";
  assert.ok(!c.slice(0, c.indexOf("listen 443")).includes(originGuard), "HTTP の証明書更新は遮断しない");
  assert.ok(c.slice(c.indexOf("listen 443")).includes(originGuard));
  assert.match(fs.readFileSync(path.join(D, "nginx-ktta-cloudflare-only.conf"), "utf8"), /if \(\$ktta_cloudflare_peer = 0\) \{\s+return 403;/);
  assert.match(fs.readFileSync(path.join(D, "ktta.service"), "utf8"), /^Environment=BIND_HOST=127\.0\.0\.1$/m);
  assert.ok(!/BEGIN (RSA |EC )?PRIVATE KEY|BEGIN CERTIFICATE/.test(c), "鍵・証明書の中身は入れない");
  for (const config of [c, fs.readFileSync(path.join(D, "nginx.conf"), "utf8")]) {
    assert.doesNotMatch(config, /add_header\s+(?:Access-Control-Allow-Origin\s+"\*"|X-Frame-Options\s+"ALLOWALL"|Cache-Control\s+"public)/i,
      "配備用設定はアプリの閲覧制限や保存禁止を緩和しない");
  }
  assert.match(fs.readFileSync(path.join(D, "nginx-ktta-cache.conf"), "utf8"), /keys_zone=ktta_cache/);
  const env = fs.readFileSync(path.join(D, "ktta.env.example"), "utf8");
  for (const name of ["ADMIN_KEY", "OWNER_KEY", "PUBLIC_BASE_URL", "SMTP_HOST", "GOOGLE_SA_KEY_FILE", "OFFSITE_R2_REMOTE"]) assert.match(env, new RegExp("^" + name + "=$", "m"), name + " は項目名だけ(値なし)");
  assert.ok(!/^(?![A-Z_]*(PATH|DIR)=)[A-Z_]+=.{20,}$/m.test(env), "長い値(鍵らしいもの)が入っていない。置き場所の既定値(*_PATH・*_DIR)だけは入る");
});

test("⑤ Cloudflare の IP 設定: 公式の一覧から作る。壊れた応答では何も作らない", () => {
  const t = tmp(), out = path.join(t, "cf.conf");
  const fake = path.join(t, "curl"); fs.writeFileSync(fake, `#!/usr/bin/env bash
case "$*" in *ips-v4*) printf '173.245.48.0/20\\n103.21.244.0/22\\n';; *ips-v6*) printf '2400:cb00::/32\\n2606:4700::/32\\n';; esac
`, { mode: 0o755 });
  let r = sh(`bash '${D}/nginx-cloudflare-realip.sh'`, { OUT: out, CURL_CMD: fake });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const c = fs.readFileSync(out, "utf8");
  assert.match(c, /set_real_ip_from 173\.245\.48\.0\/20;/); assert.match(c, /set_real_ip_from 2606:4700::\/32;/); assert.match(c, /real_ip_header CF-Connecting-IP;/);
  const geo = /geo \$realip_remote_addr \$ktta_cloudflare_peer \{\s+default 0;([\s\S]+)\}/.exec(c);
  assert.ok(geo, "IP書き換え前の接続元で判定し、既定で拒否する");
  assert.deepEqual(Array.from(geo[1].matchAll(/\s+(\S+) 1;/g), m => m[1]), Array.from(c.matchAll(/^set_real_ip_from (\S+);$/gm), m => m[1]));
  const bad = path.join(t, "badcurl"); fs.writeFileSync(bad, "#!/usr/bin/env bash\necho '<html>error; rm -rf</html>'\n", { mode: 0o755 });
  const out2 = path.join(t, "cf2.conf");
  r = sh(`bash '${D}/nginx-cloudflare-realip.sh'`, { OUT: out2, CURL_CMD: bad });
  assert.notStrictEqual(r.status, 0); assert.ok(!fs.existsSync(out2), "壊れた応答は設定にしない");
  fs.writeFileSync(bad, "#!/usr/bin/env bash\necho '0.0.0.0/0'\n", { mode: 0o755 });
  r = sh(`bash '${D}/nginx-cloudflare-realip.sh'`, { OUT: out, CURL_CMD: bad });
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(fs.readFileSync(out, "utf8"), c, "破損時も既存の許可リストを保持する");
});
