// 申込統計・Excelの権限と修正の往復をHTTP経由で検証する。
process.env.DB_PATH=':memory:';process.env.KTTA_APP_MODE='entry';process.env.ADMIN_KEY='statistics-http-fixture';
const{test}=require('node:test');const assert=require('node:assert/strict');const{once}=require('node:events');const XLSX=require('xlsx-js-style');const db=require('../db');const{app}=require('../server');
test('申込集計モードの統計・Excel修正は管理者専用で、同じ原票を往復する',async t=>{
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));const base='http://127.0.0.1:'+server.address().port,headers={'X-Admin-Key':process.env.ADMIN_KEY};
 const tournament=db.createTournament({name:'HTTP統計合成',date:'2025-11-01'});db.updateEntrySettings(tournament.id,{event_config:[{name:'男子シングルス',type:'singles',fee:700}]});const p=db.createPlayer({name:'架空 HTTP選手',team:'検証所属'});const e=db.createEntrant({tournament_id:tournament.id,event:'男子シングルス',name:p.name,team:p.team,player_id:null,status:'confirmed',fee:700});
 const path='/api/admin/entry-statistics/'+tournament.id;
 assert.ok([401,403].includes((await fetch(base+'/api/admin/entry-statistics?tournament_id='+tournament.id)).status));
 const response=await fetch(base+'/api/admin/entry-statistics?tournament_id='+tournament.id,{headers});assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);const json=await response.json();assert.equal(json.selected.entries,1);assert.equal(json.selected.unique_players,null);assert.equal(json.selected_series,'HTTP統計合成');assert.deepEqual(json.series.find(s=>s.key===json.selected_series).tournaments.map(x=>x.id),[tournament.id]);assert.ok(!JSON.stringify(json).includes('contact_email'));
 const query = base + '/api/admin/entry-statistics?tournament_id=' + tournament.id;
 const partial = async part => {
   const res = await fetch(query + '&part=' + part, { headers });
   assert.equal(res.status, 200);
   assert.match(res.headers.get('cache-control'), /no-store/);
   return res.json();
 };
 const [summary, details, appearances, cumulative] = await Promise.all(['summary', 'details', 'appearances', 'cumulative'].map(partial));
 assert.ok(!Object.hasOwn(summary, 'people'));
 assert.equal(details.people[0].entrant_id, e.id);
 assert.deepEqual({ ...summary, ...details, ...appearances, ...cumulative }, json);
 const ledger=await partial('ledger');
 assert.deepEqual(ledger.selected,summary.selected);
 assert.deepEqual(ledger.kinds,{singles:1,doubles:0,team:0});
 assert.ok(ledger.tournaments.every(t=>!Object.hasOwn(t,'settings')));
 assert.ok(!Object.hasOwn(ledger.participation,'records'));
 assert.ok(!Object.hasOwn(ledger,'normalized_entries'));
 for(const part of ['ledger','analysis','unmatched']){
   const res=await fetch(base+'/api/admin/entry-statistics?scope=annual&year=2025&part='+part,{headers});
   assert.match(res.headers.get('cache-control'),/no-store/);
   const result=await res.json();
   if(part==='unmatched')assert.equal(result.unmatched_entries[0].entrant_id,e.id);
   else {
     assert.ok(!Object.hasOwn(result,'unmatched_entries'));
     assert.ok(!JSON.stringify(result).includes(p.name));
     assert.ok(result.groups.some(g=>g.id===tournament.id));
   }
 }
 assert.equal((await fetch(query + '&part=details')).status, 401);
 assert.equal((await fetch(base+'/api/admin/entry-statistics?scope=annual&year=2025')).status,401);
 const annualResponse=await fetch(base+'/api/admin/entry-statistics?scope=annual&year=2025',{headers});assert.equal(annualResponse.status,200);assert.match(annualResponse.headers.get('cache-control'),/no-store/);
 const annual=await annualResponse.json();assert.equal(annual.year,2025);assert.ok(annual.tournaments.some(x=>x.tournament_id===tournament.id));assert.ok(annual.totals.entries>=1);assert.deepEqual(annual.unmatched_entries.map(x=>[x.tournament_id,x.entrant_id,x.slot,x.name]),[[tournament.id,e.id,'player',p.name]]);assert.ok(!JSON.stringify(annual).includes('contact_email'));
 const exported=await fetch(base+path+'/export.xlsx',{headers});assert.equal(exported.status,200);const book=XLSX.read(Buffer.from(await exported.arrayBuffer()),{type:'buffer'});assert.ok(book.Sheets['選手明細']);assert.ok(book.Sheets['年度統計']);for(const name of book.SheetNames)assert.equal((book.Sheets[name]['!merges']||[]).length,0,name);
 const groupId=json.groups[0].id, groupExport=await fetch(base+path+'/group/'+groupId+'/export.xlsx',{headers});assert.equal(groupExport.status,200);
 const savedName = response => decodeURIComponent(response.headers.get("content-disposition").split("filename*=UTF-8''")[1]);
 assert.equal(savedName(exported), "申込統計2025年11月01日HTTP統計合成.xlsx");
 assert.equal(savedName(groupExport), "団体別申込統計2025年11月01日HTTP統計合成_" + json.groups[0].name + ".xlsx");
 const groupBook=XLSX.read(Buffer.from(await groupExport.arrayBuffer()),{type:'buffer'});assert.deepEqual(groupBook.SheetNames,['年度別','申込明細','選手明細']);
 assert.equal((await fetch(base+path+'/group/not-found/export.xlsx',{headers})).status,404);
 assert.ok([401,403].includes((await fetch(base+path+'/group/'+groupId+'/export.xlsx')).status));
 const correction=await fetch(base+path+'/corrections.xlsx',{headers});assert.equal(correction.status,200);const wb=XLSX.read(Buffer.from(await correction.arrayBuffer()),{type:'buffer'}),ws=wb.Sheets['疑義修正'],head=XLSX.utils.sheet_to_json(ws,{header:1})[3],col=head.indexOf('ふりがな（編集値）');assert.ok(col>=0);ws[XLSX.utils.encode_cell({r:4,c:col})]={t:'s',v:'てすとしゅうせい'};
 const body=new FormData();body.append('file',new Blob([XLSX.write(wb,{type:'buffer',bookType:'xlsx'})]),'correction.xlsx');const read=await fetch(base+path+'/corrections/read',{method:'POST',headers,body});assert.equal(read.status,200);const preview=await read.json();assert.equal(preview.changes.length,1);assert.notEqual(db.getEntrant(e.id).furigana,'てすとしゅうせい');
 const send=()=>fetch(base+path+'/corrections',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({changes:preview.changes,preview:false})});const applied=await send();assert.equal(applied.status,200);assert.equal(db.getEntrant(e.id).furigana,'てすとしゅうせい');assert.equal((await send()).status,409);
 const settings=await fetch(base+path+'/settings',{method:'PUT',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({data_status:'complete',series_key:'HTTP検証'})});assert.equal(settings.status,200);
 const other=db.createTournament({name:'別HTTP大会',date:'2024-11-01'});const foreign=new FormData();foreign.append('file',new Blob([XLSX.write(wb,{type:'buffer',bookType:'xlsx'})]),'foreign.xlsx');assert.equal((await fetch(base+'/api/admin/entry-statistics/'+other.id+'/corrections/read',{method:'POST',headers,body:foreign})).status,400);
});
test('成功プレビューのop_idで認証を迂回できず、dry_runは本保存もバックアップ回避もしない',async t=>{
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));const base='http://127.0.0.1:'+server.address().port,headers={'X-Admin-Key':process.env.ADMIN_KEY,'Content-Type':'application/json'};
 const tr=db.createTournament({name:'認証検証',date:'2025-10-01'}),p=db.createPlayer({name:'架空 認証',team:'検証所属'}),e=db.createEntrant({tournament_id:tr.id,event:'男子シングルス',name:p.name,team:p.team,player_id:p.id});const row=db.getEntryStatisticsSource(tr.id).entries[0],changes=[{entrant_id:e.id,slot:'player',version:row.version,fields:{region:'札幌'}}],path='/api/admin/entry-statistics/'+tr.id+'/corrections';
 const body=JSON.stringify({changes,preview:true,op_id:'known-preview'});assert.equal((await fetch(base+path,{method:'POST',headers,body})).status,200);assert.equal((await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body})).status,401);
 const dry=await fetch(base+path,{method:'POST',headers,body:JSON.stringify({changes,dry_run:true})});assert.equal(dry.status,200);assert.equal((await dry.json()).preview,true);assert.notEqual(db.getEntrant(e.id).region,'札幌');
});
