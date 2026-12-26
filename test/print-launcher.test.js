// 対戦票の自動印刷に使う起動ファイルの内容と、ダウンロードできる画面を検証する。
"use strict";

const { test }=require("node:test");
const assert=require("node:assert/strict");
const { unzipSync }=require("fflate");
const launcher=require("../lib/print-launcher");
const modes=require("../app-mode");

for (const system of ["mac","windows"]) {
  const mac=system==="mac", file=mac?"KTTA-Print.command":"KTTA-Print.cmd";
  test(system+" の専用起動は既定プリンターを確認し、専用のChromeで印刷テストを開く",()=>{
    for(const [site,base] of [
      ["live","https://ktta.kushirotta.jp"],
      ["trial","https://ktta-platform-trial.sakusaku-pate.workers.dev"],
      ["local","http://localhost:4301"],
    ]) {
      const data=launcher(system,site,4301);
      const archive=unzipSync(data);
      assert.deepEqual(Object.keys(archive),[file]);
      const code=Buffer.from(archive[file]).toString("utf8");
      assert.equal(code.match(/--app="([^"]+)"/)?.[1],base+"/admin/?printDesk=1#operations/paper/test");
      assert.match(code,/--kiosk-printing\b/);
      assert.match(code,/--user-data-dir="[^"]+KTTA-Print-/);
      assert.ok(code.includes("KTTA-Print-"+site+'"'));
      assert.doesNotMatch(code,/__SITE__|__DESK_URL__|--no-sandbox|--disable-web-security|--ignore-certificate-errors/i);
      if (mac) {
        const start=data.readUInt32LE(data.length-6);
        assert.equal(data[start+5],3);
        assert.equal(data.readUInt32LE(start+38)>>>16,0o100755);
        assert.ok(code.startsWith("#!/bin/zsh\n"));
        assert.match(code,/lpstat -d/);
      } else {
        assert.doesNotMatch(code,/(?<!\r)\n/);
        assert.match(code,/Win32_Printer/);
        assert.match(code,/if errorlevel 1 goto printer/);
      }
    }
  });
}

test("申込集計と観戦トライアルは指定された起動ファイルの取得だけを許可",()=>{
  for (const allow of [modes.isApiAllowedInEntryMode,modes.isApiAllowedInSpectatorMode]) {
    for (const name of ["mac","windows"]) {
      const url="/api/public/match-paper/"+name+".zip";
      assert.ok(allow("GET",url));
      assert.ok(allow("HEAD",url));
      assert.ok(!allow("POST",url));
      assert.ok(!allow("GET",url+"/extra"));
    }
    assert.ok(!allow("GET","/api/public/match-paper/other.zip"));
  }
  assert.throws(()=>launcher("../escape","live"));
  assert.throws(()=>launcher("mac","unknown"));
  assert.throws(()=>launcher("windows","local","9000&exit"));
});

test("ブラウザから送られたホスト名を起動ファイルに含めない",async t=>{
  Object.assign(process.env,{DB_PATH:":memory:",KTTA_APP_MODE:"entry",ADMIN_KEY:require("node:crypto").randomUUID()});
  const {app}=require("../server");
  const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  for(const [mode,site] of [["entry","live"],["full","live"],["spectator","trial"]]) {
    process.env.KTTA_APP_MODE=mode;
    for(const system of ["mac","windows"]) {
      const result=await fetch("http://127.0.0.1:"+server.address().port+"/api/public/match-paper/"+system+".zip?site=wrong",
        {headers:{"X-Forwarded-Host":"wrong.example.invalid"}});
      assert.equal(result.status,200);
      // Express 5 は空白を含まない英数字の保存名を引用符なしで返す。配信先とOSを含めて検査する。
      const file = "KTTA-Print-" + site + "-" + system + ".zip";
      assert.ok(["attachment; filename=" + file, 'attachment; filename="' + file + '"'].includes(result.headers.get("content-disposition")));
      assert.match(result.headers.get("cache-control"),/no-store/);
      assert.equal(Buffer.from(await result.arrayBuffer()).equals(launcher(system,site)),true);
    }
  }
});
