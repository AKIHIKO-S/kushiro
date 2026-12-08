// rootで実行。認証値は引数やログに出さず、保護された標準入力から受け取る。
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
if (process.getuid() !== 0) throw new Error("rootで実行してください");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
if (!/^[0-9a-f]{64}$/.test(input.gateway_key) || !/^[0-9a-f]{64}$/.test(input.admin_key) ||
    input.trial_host !== "ktta-platform-trial.sakusaku-pate.workers.dev") throw new Error("専用環境の設定が不正です");
try { execFileSync("id", ["ktta-trial"], { stdio: "ignore" }); }
catch (_) { execFileSync("useradd", ["--system", "--home-dir", "/var/lib/ktta-spectator-trial", "--shell", "/usr/sbin/nologin", "ktta-trial"]); }
execFileSync("install", ["-d", "-m", "700", "-o", "ktta-trial", "-g", "ktta-trial", "/var/lib/ktta-spectator-trial"]);
const env = {
  NODE_ENV: "production", TZ: "Asia/Tokyo", KTTA_APP_MODE: "spectator", PORT: "3101", BIND_HOST: "127.0.0.1", TRUST_PROXY: "loopback",
  DB_PATH: "/var/lib/ktta-spectator-trial/tournament.db", SNAPSHOT_DIR: "/var/lib/ktta-spectator-trial/snapshots",
  SEAL_DIR: "/var/lib/ktta-spectator-trial/images", ADMIN_KEY: input.admin_key, OWNER_KEY: "",
  ALLOW_LEGACY_KEY_HEADERS: "0", PUBLIC_BASE_URL: "https://" + input.trial_host,
  GEO_ALLOW_COUNTRIES: "JP", GEO_REQUIRE_COUNTRY_HEADER: "1", SSE_MAX: "60", SSE_PER_IP: "20", SNAPSHOT_INTERVAL_MS: "3600000",
};
fs.writeFileSync("/etc/ktta-spectator-trial.env", Object.entries(env).map(([k, v]) => k + "=" + v).join("\n") + "\n", { mode: 0o600 });
fs.chmodSync("/etc/ktta-spectator-trial.env", 0o600);
const snippet = `location ^~ /__ktta_spectator_trial/ {
  if ($http_x_ktta_trial_gateway != "${input.gateway_key}") { return 404; }
  rewrite ^/__ktta_spectator_trial/(.*)$ /$1 break;
  proxy_pass http://127.0.0.1:3101;
  proxy_http_version 1.1;
  proxy_set_header Host ${input.trial_host};
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header X-Forwarded-For $http_x_ktta_trial_client_ip;
  proxy_set_header X-Real-IP $http_x_ktta_trial_client_ip;
  proxy_set_header CF-IPCountry JP;
  proxy_set_header Connection "";
  proxy_set_header X-KTTA-Trial-Gateway "";
  proxy_buffering off;
  proxy_read_timeout 120s;
}
`;
fs.writeFileSync("/etc/nginx/snippets/ktta-spectator-trial.conf", snippet, { mode: 0o600 });
fs.chmodSync("/etc/nginx/snippets/ktta-spectator-trial.conf", 0o600);
const main = fs.realpathSync("/etc/nginx/sites-enabled/ktta-jp");
const original = fs.readFileSync(main, "utf8");
const include = "include /etc/nginx/snippets/ktta-spectator-trial.conf;";
if (!original.includes(include)) {
  const anchor = "include /etc/nginx/snippets/nginx-ktta-cloudflare-only.conf;";
  if (original.split(anchor).length !== 2) throw new Error("本番nginxの挿入位置を確認できません");
  fs.copyFileSync(main, main + ".pre-spectator-" + Date.now() + "-" + process.pid, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(main, original.replace(anchor, anchor + "\n    " + include));
}
fs.copyFileSync(path.join(__dirname, "ktta-spectator-trial.service"), "/etc/systemd/system/ktta-spectator-trial.service");
try { execFileSync("nginx", ["-t"], { stdio: "inherit" }); }
catch (e) { fs.writeFileSync(main, original); throw e; }
execFileSync("systemctl", ["daemon-reload"]);
execFileSync("systemctl", ["enable", "ktta-spectator-trial"]);
execFileSync("systemctl", ["restart", "ktta-spectator-trial"]);
execFileSync("curl", ["--retry", "10", "--retry-connrefused", "--retry-delay", "1", "--max-time", "10", "-fsS", "http://127.0.0.1:3101/api/health"], { stdio: "ignore" });
execFileSync("systemctl", ["reload", "nginx"]);
console.log("観戦トライアルの専用サービスと配信経路を作成しました。認証値は出力していません。");
