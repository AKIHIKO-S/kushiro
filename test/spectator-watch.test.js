"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const http=require("node:http");
const https=require("node:https");
const {PassThrough}=require("node:stream");
const {once}=require("node:events");

Object.assign(process.env,{NODE_ENV:"test",DB_PATH:":memory:",KTTA_APP_MODE:"spectator",
  ADMIN_KEY:crypto.randomUUID(),OWNER_KEY:crypto.randomUUID()});
const db=require("../db");
const tid=db.seedOperationDemo();
const {app}=require("../server");
const transport=require("../lib/trial-push");
const {notify}=require("../lib/spectator-push");
function device(){
  return {endpoint:"https://web.push.apple.com/"+crypto.randomUUID(),keys:{
    auth:crypto.randomBytes(16).toString("base64url"),
    p256dh:crypto.createECDH("prime256v1").generateKeys("base64url"),
  }};
}

test("公開大会の呼出から通知を開く。ペアの相方・両側・複数登録・解除を区別する",async t=>{
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port;
  const auth=db.createAuthSession({principal_type:"owner",principal_id:"fixture",scope:{}});
  async function post(url,data,admin=false) {
    const headers={"Content-Type":"application/json",Origin:base};
    if(admin) headers.Cookie="ktta_session="+auth.token;
    const response=await fetch(base+url,{method:"POST",headers,body:JSON.stringify(data)});
    return response.json();
  }
  const watch=(subscription,players)=>post("/api/public/tournaments/"+tid+"/watch",{subscription,players});
  const sent=[];
  t.mock.method(require("../lib/push-client"),"sendNotification",async(sub,body)=>sent.push({sub,...JSON.parse(body)}));
  const rows=await (await fetch(base+"/api/public/tournaments/"+tid+"/matches")).json();
  const sub=device(), both=device();

  assert.ok((await watch(sub,[crypto.randomUUID()])).error);
  for (const event of ["男子シングルス","女子シングルス","男子ダブルス","女子ダブルス","混合ダブルス"]) {
    const m=rows.find(x=>x.status==="on_table" && x.event===event);
    assert.ok(m,event);
    const pair=event.includes("ダブルス");
    if(pair) assert.ok(m.player1_partner_id && m.player2_partner_id);
    const p=pair?m.player1_partner_id:m.player1_id;
    assert.equal((await watch(sub,[p])).ok,true);
    assert.equal((await watch(both,[p,m.player1_id,m.player2_id])).ok,true);
    db.uncallMatch(m.id);
    const r=await post("/api/matches/"+m.id+"/call",{if_match:db.operationToken(db.getMatch(m.id)),table_no:m.table_no,auto_assign_referee:false},true);
    assert.ifError(r.error);
    assert.equal(sent.length,2,event);
    const a=sent.find(x=>x.sub.endpoint===sub.endpoint);
    assert.ok(a.title.startsWith(m.table_no+"番台"));
    assert.equal(a.body,"対戦相手　"+m.player2_name.split(" / ").map(n=>n.split(" ")[0]).join("・"));
    for(const name of m.player2_name.split(" / ")) {
      assert.ok(a.body.includes(name.split(" ")[0]));
      assert.ok(!a.body.includes(name));
    }
    assert.ok(sent.find(x=>x.sub.endpoint===both.endpoint).body.includes(" 対 "));
    assert.equal(a.url,"/viewer/live/?t="+tid+"&match="+m.id);
    assert.equal((await watch(sub,[])).ok,true);
    const raw=db.getMatch(m.id);
    let count=0;
    await notify(db,raw,async s=>{
      assert.equal(s.endpoint,both.endpoint);
      count++;
      throw Object.assign(Error(),{statusCode:410});
    });
    await notify(db,raw,async()=>{count++;});
    assert.equal(count,1);
    sent.length=0;
  }
  const m=rows.find(x=>x.status==="on_table");
  assert.equal((await watch(sub,[m.player1_id])).ok,true);
  db.updateTournament(tid,{public_view_enabled:false});
  try {
    assert.ok((await watch(both,[m.player1_id])).error);
    db.uncallMatch(m.id);
    const r=await post("/api/matches/"+m.id+"/call",{if_match:db.operationToken(db.getMatch(m.id)),table_no:m.table_no,auto_assign_referee:false},true);
    assert.ifError(r.error);
    assert.equal(sent.length,0);
  } finally {
    db.updateTournament(tid,{public_view_enabled:true});
    assert.equal((await watch(sub,[])).ok,true);
  }
});

test("試演環境は署名・暗号化後の本文だけを専用の送信処理に渡す",async t=>{
  const relay=http.createServer(transport.relay).listen(0,"127.0.0.1");
  t.after(()=>relay.close());
  await once(relay,"listening");
  const original=http.request;
  t.mock.method(http,"request",(opt,cb)=>original({host:"127.0.0.1",port:relay.address().port,path:opt.path,method:opt.method},cb));
  const sub=device();
  let forwarded;
  t.mock.method(https,"request",(endpoint,opt,cb)=>{
    const body=new PassThrough();
    body.once("data",buf=>{
      forwarded={endpoint,opt,buf};
      cb({resume(){},statusCode:201});
    });
    return body;
  });
  await transport.send(sub,"架空の対戦者",{TTL:120,urgency:"high",timeout:8000});
  assert.equal(forwarded.endpoint,sub.endpoint);
  assert.equal(forwarded.opt.headers["Content-Encoding"],"aes128gcm");
  assert.ok(!forwarded.buf.includes("架空の対戦者"));
  assert.equal(transport.allowed("https://example.org/no"),false);
  assert.equal(transport.allowed("https://fcm.googleapis.com/test"),true);
});

test("観戦通知のタップで対象試合に移動し、外部サイトへの誘導はしない",async()=>{
  const handlers={};
  let shown,opened,pending;
  const origin="https://example.test";
  const self={
    location:{origin},
    addEventListener:(type,handler)=>{handlers[type]=handler;},
    registration:{showNotification:async(title,options)=>{shown={title,...options};}},
    clients:{openWindow:async url=>{opened=url;}},
  };
  require("node:vm").runInNewContext(require("node:fs").readFileSync(require.resolve("../public/viewer/live/sw.js"),"utf8"),
    {self,URL,importScripts(){}});
  const url="/viewer/live/?t=demo&match=demo-1";
  const waitUntil=p=>{pending=p;};
  handlers.push({data:{json:()=>({title:"12番台",body:"対戦相手　試演",url,tag:"demo"})},waitUntil});
  await pending;
  assert.equal(shown.body,"対戦相手　試演");
  handlers.notificationclick({notification:{...shown,close(){}},waitUntil});
  await pending;
  assert.equal(opened,origin+url);
  opened=null;
  handlers.notificationclick({notification:{data:{url:"https://elsewhere.test"+url},close(){}},waitUntil});
  assert.equal(opened,null);
});

test("テスト通知は公開デモの進行台からこの端末にだけ送り、試合や他の購読を変更しない",async t=>{
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port;
  const live=async id=>(await fetch(base+"/api/public/tournaments/"+id+"/live")).json();
  const state=await live(tid);
  assert.equal(state.watch_demo,true);
  const m=state.on_table.find(x=>x.event.includes("混合"));
  const before=db.getMatch(m.id);
  const sub=device(),other=device(),sent=[];
  db.spectatorPush.update(tid,other,[m.player1_id]);
  t.after(()=>db.spectatorPush.remove(tid,other));
  t.mock.method(require("../lib/push-client"),"sendNotification",async(target,body,opts)=>{
    sent.push({target,data:JSON.parse(body),opts});
  });
  async function send(overrides={},id=tid,origin=base) {
    return fetch(base+"/api/public/tournaments/"+id+"/watch/test",{
      method:"POST",headers:{"Content-Type":"application/json",Origin:origin},
      body:JSON.stringify({match_id:m.id,table_no:m.table_no,subscription:sub,...overrides}),
    });
  }
  const otherTournament=db.createTournament({name:"大会運営デモ（別の公開大会）",public_view_enabled:true});
  assert.equal((await live(otherTournament.id)).watch_demo,false);
  assert.equal((await send({subscription:device()},otherTournament.id)).status,404);
  assert.equal((await send({},tid,"https://example.test")).status,403);
  assert.equal((await send({subscription:{...sub,endpoint:"https://example.test/test"}})).status,400);
  assert.equal((await send({table_no:999,subscription:device()})).status,409);
  assert.equal((await send({match_id:crypto.randomUUID(),subscription:device()})).status,409);
  assert.equal(sent.length,0);
  const r=await send({title:"任意のタイトル",url:"https://example.test/",body:"任意の本文"});
  assert.equal(r.status,200);
  const names=n=>m["player"+n+"_name"].split(" / ").map(name=>name.split(" ")[0]).join("・");
  assert.deepEqual(await r.json(),{ok:true,table_no:m.table_no,opponent:"対戦相手　"+names(2)});
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].target,sub);
  assert.deepEqual(sent[0].data,{
    title:"【テスト】"+m.table_no+"番台",body:"対戦相手　"+names(2),
    url:"/viewer/live/?t="+tid+"&match="+m.id+"&test=1",tag:"ktta-test-"+m.id,
  });
  assert.equal((await send({player_id:m.player2_partner_id})).status,200);
  assert.equal(sent[1].data.body,"対戦相手　"+names(1));
  assert.equal((await send()).status,200);
  assert.equal((await send()).status,429);
  assert.equal(sent.length,3);
  assert.deepEqual(db.getMatch(m.id),before);
  assert.deepEqual(db.spectatorPush.targets(tid,[m.player1_id,m.player2_id,m.player1_partner_id,m.player2_partner_id]),
    [{sub:other,players:[m.player1_id]}]);
  db.updateTournament(tid,{public_view_enabled:false});
  try {
    assert.equal((await send({subscription:device()})).status,404);
    assert.equal(sent.length,3);
  } finally {db.updateTournament(tid,{public_view_enabled:true});}
  const service=require("../lib/push-client");
  service.sendNotification.mock.mockImplementation(async()=>{throw Object.assign(Error(),{statusCode:410});});
  assert.equal((await send({subscription:device()})).status,410);
  service.sendNotification.mock.mockImplementation(async()=>{throw Error();});
  assert.equal((await send({subscription:device()})).status,502);
});
