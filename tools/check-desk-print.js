"use strict";
// 仮想出力専用。実プリンターを使わず、本部の操作画面から連続印刷を検査する。
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");
const { unzipSync } = require("fflate");

function exercise() {
  const say = step => fetch("/__test/"+step,{method:"POST",keepalive:true});
  async function click(label,index) {
    for (let i=0;i<300;i++) {
      const b=[...document.querySelectorAll("button")].find(b=>
        b.textContent.trim()===label && b.offsetWidth && !b.disabled && !b.hidden);
      if (b) {
        await say(index);
        b.click();
        return;
      }
      await new Promise(r=>setTimeout(r,120));
    }
    throw Error(index);
  }
  (async()=>{
    if (location.search) {
      // 初回の描画が終わる前にテストを始めるとChromeが仮想出力を保留する。
      await new Promise(r=>setTimeout(r,4500));
      await click("テスト票を1枚印刷",1);
      await click("用紙を確認して大会運営へ",2);
    } else {
      await click("D 原本照合",3);
      await click("自動印刷を設定",4);
      await click("台に呼び出した時だけ印刷",5);
    }
  })().catch(e=>say("error-"+Number(e.message)));
}

async function check() {
  const mac=process.platform==="darwin";
  assert.ok(mac ? process.env.KTTA_PDF_TEST_DIR :
    process.platform==="win32" && process.env.GITHUB_ACTIONS==="true" && process.env.KTTA_PRINT_RUNNER==="github-hosted",
    "仮想印刷用の検査環境でのみ実行できます");
  const root=fs.mkdtempSync(path.join(mac?process.env.KTTA_PDF_TEST_DIR:process.env.RUNNER_TEMP,"KTTA-A5-"));
  const out=path.join(root,"PDF"), profile=path.join(root,"Chrome");
  fs.mkdirSync(path.join(profile,"Default"),{recursive:true});
  fs.mkdirSync(out);
  const prefs={recentDestinations:[{id:"Save as PDF",origin:"local",account:""}],selectedDestinationId:"Save as PDF",
    version:2,isHeaderFooterEnabled:false,mediaSize:{height_microns:210000,width_microns:148000,name:"ISO_A5",custom_display_name:"A5"}};
  fs.writeFileSync(path.join(profile,"Default","Preferences"),JSON.stringify({
    printing:{print_preview_sticky_settings:{appState:JSON.stringify(prefs)}},
    savefile:{default_directory:out},download:{default_directory:out}}));
  Object.assign(process.env,{NODE_ENV:"test",DB_PATH:":memory:",KTTA_APP_MODE:"spectator",SNAPSHOT_DIR:root,
    TZ:"Asia/Tokyo",ADMIN_KEY:crypto.randomUUID()});
  const db=require("../db"), tid=db.seedOperationDemo();
  const state=()=>db.getOperationState(tid,true);
  for (const m of state().on_table) assert.ok(!db.uncallMatch(m.id).error);
  const {app}=require("../server");
  const session=db.createAuthSession({principal_type:"admin",principal_id:"trial-test-ops",scope:{},ttl_seconds:300});
  const page=fs.readFileSync(path.join(__dirname,"../public/admin/index.html"),"utf8")
    .replace("</body>","<script>("+exercise.toString()+")()</script></body>");
  let failed;
  const stages=[];
  const files=()=>fs.readdirSync(out).filter(n=>n.endsWith(".pdf")).map(n=>path.join(out,n));
  const server=http.createServer((req,res)=>{
    if(req.url.startsWith("/__test/")) {
      const step=req.url.slice(8);
      if(step.startsWith("error")) failed="テスト画面の操作 "+step;
      else stages.push(Number(step));
      process.stdout.write("画面の操作 "+step+"\n");
      // 実際の係員と同様に、練習票が出てから運営画面へ移る。
      if (step==="2" && !files().length) {
        const timer=setInterval(()=>{if(files().length){clearInterval(timer);res.end();}},150);
      } else res.end();
    } else if (req.url.split("?")[0]==="/admin/") {
      res.setHeader("Content-Type","text/html; charset=utf-8");
      res.setHeader("Set-Cookie","ktta_session="+session.token+"; HttpOnly; Path=/; SameSite=Strict");
      res.end(page);
    } else app(req,res);
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  let child;
  try {
    const port=server.address().port;
    const zip=require("../lib/print-launcher")(mac?"mac":"windows","local",port);
    const script=Buffer.from(Object.values(unzipSync(zip))[0]).toString("utf8");
    const flags=script.match(/--(?:no-first-run|no-default-browser-check|disable-sync|disable-background-mode|kiosk-printing)\b/g);
    assert.ok(flags.includes("--kiosk-printing"));
    const url=script.match(/--app="([^"]+)"/)[1].replace("localhost","127.0.0.1");
    assert.equal(url,"http://127.0.0.1:"+port+"/admin/?printDesk=1#operations/paper/test");
    const binary=mac?"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome":
      path.join(process.env.ProgramFiles,"Google/Chrome/Application/chrome.exe");
    child=spawn(binary,[...flags,"--use-mock-keychain","--user-data-dir="+profile,"--app="+url],{
      stdio:"ignore",env:{...process.env,HOME:root,CUPS_SERVER:"127.0.0.1:1",LPDEST:"VIRTUAL_ONLY",PRINTER:"VIRTUAL_ONLY"}});
    child.on("error",e=>{failed=e.message;});
    async function until(test,limit) {
      for(let i=0;i<limit;i++) {
        if(failed) throw Error(failed);
        if(test()) return;
        await wait(100);
      }
      throw Error("仮想印刷が時間切れ　PDF "+files().length+" 件");
    }
    await until(()=>db.matchPapers.hasPrinter(tid),2100);
    assert.deepEqual(stages,[1,2,3,4,5]);
    const calls=[];
    for(let i=0;i<3;i++) {
      const {match,table}=state().call_plan;
      const result=db.callMatch(match,table,null,i===0?{}:{desk_print:true});
      assert.ok(!result.error,result.error);
      calls.push(match);
    }
    await until(()=>files().length>=4,800);
    await wait(1600);
    assert.equal(files().length,4);
    const unique=new Set(), scanned=new Set();
    for (const file of files()) {
      const pdf=fs.readFileSync(file);
      assert.match(pdf.toString("latin1"),/^%PDF-/);
      assert.equal(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length,1);
      unique.add(crypto.createHash("sha256").update(pdf).digest("hex"));
      if (!mac || !process.env.KTTA_QR_READER) continue;
      const base=file.slice(0,-4);
      execFileSync("pdftoppm",["-scale-to","1400","-singlefile","-png",file,base]);
      const read=execFileSync(process.env.KTTA_QR_READER,[base+".png"],{encoding:"utf8"}).trim();
      const code=read.split("/").pop();
      if (code!=="test") scanned.add(db.matchPapers.scan(code).id);
    }
    assert.equal(unique.size,4);
    if(mac && process.env.KTTA_QR_READER) {
      assert.deepEqual(scanned,new Set(calls));
      process.stdout.write("QRと3件の呼び出しが一致\n");
    }
    process.stdout.write("練習1枚、連続呼び出し3枚のPDFを出力\n");
  } finally {
    child?.kill();
    server.close();
    server.closeAllConnections();
  }
}
check().then(()=>process.exit(0)).catch(e=>{process.stderr.write(e.message+"\n"+e.stack.split("\n").filter(line=>line.includes("check-desk-print")).join("\n")+"\n");process.exit(1);});
