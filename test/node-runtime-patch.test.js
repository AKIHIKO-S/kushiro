const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");

const sha = "a".repeat(40);
const script = readFileSync(join(__dirname, "../deploy/apply-node-runtime.sh"), "utf8")
  .replace("$EUID == 0", "1 == 1")
  .replace('"/proc/$pid/exe"', "running_node");

// システム操作は全て置き換え、実際のパッケージやサービスを使わない。
const fixture = String.raw`
version=v22.24.0
running=v22.24.0
node() { printf '%s\n' "$version"; }
running_node() { printf '%s\n' "$running"; }
runuser() {
  shift 3
  if [[ $1 == git ]]; then
    if [[ $4 == rev-parse ]]; then printf '%s\n' "$FIXTURE_SHA"; fi
  elif [[ $2 == */wait-for-health.js ]]; then
    [[ $running != v22.24.1 || $3 != 3101 || $SCENARIO != rollback ]]
  elif [[ $2 == --version ]]; then
    printf 'v22.24.1\n'
  fi
}
systemctl() {
  case $1 in
    is-active) return 0 ;;
    show) printf '123\n' ;;
    restart) running=$version; printf 'restart:%s\n' "$running" ;;
    *) return 77 ;;
  esac
}
dpkg-query() { printf '22.24.0-1nodesource1\n'; }
dpkg () {
  case $1 in
    --compare-versions) [[ $2 == 22.24.0 && $4 == 22.24.1 ]] ;;
    --print-architecture) printf 'amd64\n' ;;
    --install)
      case $2 in
        *22.24.1*) version=v22.24.1 ;;
        *22.24.0*) version=v22.24.0 ;;
        *) return 77 ;;
      esac
      printf 'install:%s\n' "$version" ;;
    *) return 77 ;;
  esac
}
apt-cache() { printf ' nodejs | 22.24.1-1nodesource1 | https://deb.nodesource.com/node_22.x nodistro/main amd64 Packages\n'; }
apt-get() {
  if [[ $1 == -s ]]; then
    printf 'Inst nodejs\n'
    if [[ $SCENARIO == unrelated ]]; then printf 'Remv unrelated\n'; fi
  fi
  return 0
}
dpkg-deb() {
  if [[ $1 == -f ]]; then
    local name=${"$"}{2##*/}
    name=${"$"}{name#nodejs_}
    printf '%s\n' "${"$"}{name%_amd64.deb}"
  fi
}
`;

function run(scenario, target = "v22.24.1") {
  const result = spawnSync("bash", ["-s", "--", target, sha], {
    input: fixture + script, encoding: "utf8", timeout: 5000,
    env: { ...process.env, SCENARIO: scenario, FIXTURE_SHA: sha },
  });
  assert.ifError(result.error);
  return result;
}

test("適用済みの版は再起動せず、別のパッケージを削除する更新は中止する", () => {
  const same = run("noop", "v22.24.0");
  assert.equal(same.status, 0, same.stderr);
  assert.doesNotMatch(same.stdout, /install:|restart:/);
  const refused = run("unrelated");
  assert.equal(refused.status, 1);
  assert.doesNotMatch(refused.stdout, /install:|restart:/);
  assert.match(refused.stderr, /Node.js以外のパッケージ/);
});

test("検査済みの版だけを適用し、観戦トライアルの起動失敗でも元のNode.jsへ戻す", () => {
  const ok = run("ok");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /install:v22.24.1\nrestart:v22.24.1/);
  const failed = run("rollback");
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /install:v22.24.1\nrestart:v22.24.1\ninstall:v22.24.0\nrestart:v22.24.0/);
});
