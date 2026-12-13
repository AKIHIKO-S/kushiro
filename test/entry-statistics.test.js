// 合成データで、申込枠・実人数・参加費の粒度と修正の楽観ロックを検証する。
process.env.DB_PATH = (process.env.TEST_TMP || '/tmp') + '/ktta_entry_stats_' + process.pid + '.db';
const {test,after}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
const db=require('../db');const stats=require('../lib/entry-statistics');
after(()=>{for(const x of['','-wal','-shm'])try{fs.rmSync(process.env.DB_PATH+x,{force:true});}catch(_){}});
const EV=[{name:'男子シングルス',type:'singles',fee:700},{name:'男子ダブルス',type:'doubles',fee:1400}];
function setup(year){const t=db.createTournament({name:'統計合成大会'+year,date:year+'-10-10'});db.updateEntrySettings(t.id,{entries_open:1,event_config:EV});return t;}
function person(n){return db.createPlayer({name:'架空 '+n,team:'統計クラブ',furigana:'かくう'});}
function entry(t,p,opts={}){return db.createEntrant({tournament_id:t.id,event:EV[0].name,name:p.name,team:p.team,player_id:p.id,status:'confirmed',fee:700,applied_at:t.date+'T10:00:00+09:00',...opts});}
function settings(t,extra={}){return stats.saveSettings(db,t.id,{series_key:'統計テスト',data_status:'complete',...extra});}
test('年度全体は4月始まりで複数大会を合算し、選手ID・取消・参加費不明を区別する',()=>{
 const a=db.createTournament({name:'年度集計A',date:'2035-04-01'}),b=db.createTournament({name:'年度集計B',date:'2036-03-31'}),next=db.createTournament({name:'翌年度大会',date:'2036-04-01'});
 const archive=db.createTournament({name:'集計に混ぜない過去結果',date:'2035-09-01',state:{historical_results_only:true}});
 for(const t of [a,b,next])db.updateEntrySettings(t.id,{event_config:EV});
 const p=person('年度集計一'),q=person('年度集計二');
 entry(a,p);entry(a,p);entry(b,p);entry(b,q,{event:'料金未設定',player_id:null,fee:0});entry(b,q,{status:'cancelled'});entry(next,q);
 entry(archive,q);
 settings(a);
 const r=stats.buildAnnualStatistics(db,2035);
 assert.deepEqual(r.tournaments.map(t=>t.tournament_id),[a.id,b.id]);
 assert.equal(r.totals.tournaments,2);assert.equal(r.totals.entries,4);assert.equal(r.totals.person_slots,4);
 assert.equal(r.totals.unique_players,null);assert.equal(r.totals.unmatched_players,1);
 assert.equal(r.totals.known_fee,2100);assert.equal(r.totals.unknown_fee_entries,1);
 assert.equal(r.totals.unverified_tournaments,1);
 assert.equal(stats.buildAnnualStatistics(db,2036).totals.unique_players,1);
 assert.equal(stats.buildAnnualStatistics(db,2040).status,404);
 assert.ok(!JSON.stringify(r).includes('contact_email'));
});
test('年度の未照合枠から既存の確認付き修正で選手IDを紐づけ、全道大会は除外する',()=>{
 const district=db.createTournament({name:'地区の合成大会',date:'2045-05-10',level:'district'});
 const hokkaido=db.createTournament({name:'全道の合成大会',date:'2045-08-10',level:'hokkaido'});
 db.updateTournament(hokkaido.id,{level:'hokkaido'});
 for(const t of [district,hokkaido])db.updateEntrySettings(t.id,{event_config:EV});
 const p=person('年度未照合'),q=person('全道除外');
 const pending=entry(district,p,{player_id:null});entry(hokkaido,q);
 db.participation.apply({format:'ktta-participation-v1',season:'2045',tournaments:[{id:'princess-stats-2045',name:'北海道プリンセス卓球大会',date:'2045-09-26',records:[{name:q.name,event:'一般女子シングルス',team:q.team,type:'singles'}]}]});
 const before=stats.buildAnnualStatistics(db,2045);
 assert.deepEqual(before.tournaments.map(t=>t.tournament_id),[district.id]);
 assert.equal(before.excluded_tournaments,2);
 assert.equal(before.totals.entries,1);assert.equal(before.totals.unmatched_players,1);
 assert.deepEqual(before.unmatched_entries.map(x=>[x.tournament_id,x.entrant_id,x.slot,x.name]),[[district.id,pending.id,'player',p.name]]);
 assert.equal(stats.buildStatistics(db,hokkaido.id).status,404);
 const row=db.getEntryStatisticsSource(district.id).entries.find(x=>x.id===pending.id);
 const change={entrant_id:pending.id,slot:'player',version:row.version,fields:{player_id:p.player_no}};
 assert.equal(db.applyEntryStatisticsCorrections(district.id,[change],{preview:true}).preview,true);
 assert.equal(db.applyEntryStatisticsCorrections(district.id,[change]).ok,true);
 const after=stats.buildAnnualStatistics(db,2045);
 assert.equal(after.totals.unmatched_players,0);assert.equal(after.totals.unique_players,1);
 assert.equal(after.unmatched_entries.length,0);
});
test('同大会の出場回数は選手IDと開催回で重複除去し、取消・未照合・将来回を加算しない',()=>{
 const a=setup(2022),b=setup(2023),future=setup(2024),p=person('出場回数'),q=person('相方回数');
 for(const t of [a,b,future])settings(t,{series_key:'出場回数専用'});
 entry(a,p);entry(a,p,{event:EV[1].name,is_doubles:1,partner_name:q.name,partner_player_id:q.id});
 entry(b,p);entry(b,q,{status:'cancelled'});entry(b,q,{player_id:null});entry(future,p);
 const s=stats.buildStatistics(db,b.id);
 assert.equal(s.player_appearances.find(x=>x.player_id===p.id).count,2);
 assert.equal(s.player_appearances.find(x=>x.player_id===q.id).count,1);
 assert.equal(s.appearance_unlinked,1);
 assert.deepEqual(s.player_appearances.find(x=>x.player_id===p.id).tournaments.map(x=>x.id),[a.id,b.id]);
 assert.equal(s.player_appearances.find(x=>x.player_id===p.id).group_counts[stats.groupKey('統計クラブ')],2);
});
test('紐づけ済み選手のかなは申込修正で上書きしない',()=>{
 const t=setup(2025),p=person('かな正本'),e=entry(t,p),row=db.getEntryStatisticsSource(t.id).entries[0];
 const change=[{entrant_id:e.id,slot:'player',version:row.version,fields:{furigana:'別のかな'}}];
 assert.equal(db.applyEntryStatisticsCorrections(t.id,change,{preview:true}).status,400);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,change).status,400);
 assert.equal(db.getEntryStatisticsSource(t.id).entries[0].people[0].furigana,p.furigana);
});
test('マスタの氏名・かなと統合先IDを過去の単複・団体明細へ反映し、古い版の修正は拒否する',()=>{
 const t=setup(2023),p=person('履歴更新'),q=person('統合先');
 const e=entry(t,p,{furigana:'もうしこみかな'});
 entry(t,q,{event:EV[1].name,is_doubles:1,partner_name:p.name,partner_player_id:p.id});
 db.createEntrant({tournament_id:t.id,event:'団体戦',name:'合成団体',team:'当時所属',team_members:[p.name],extra_json:JSON.stringify({members:[{name:p.name,player_id:p.id}]})});
 const old=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);
 db.updatePlayer(p.id,{name:'架空 改名',furigana:'かいめいかな',team:'現在所属'});
 let rows=db.getEntryStatisticsSource(t.id).entries;
 assert.equal(rows.find(x=>x.id===e.id).people[0].name,'架空 改名');
 assert.equal(rows.find(x=>x.id===e.id).people[0].furigana,'かいめいかな');
 assert.equal(rows.find(x=>x.id===e.id).people[0].team,'統計クラブ');
 assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:old.version,fields:{furigana:'古いかな'}}]).status,409);
 assert.equal(db.mergePlayers(q.id,p.id).ok,true);
 rows=db.getEntryStatisticsSource(t.id).entries;
 assert.ok(rows.flatMap(x=>x.people).every(x=>x.player_id===q.id));
 assert.ok(rows.flatMap(x=>x.people).every(x=>x.name===q.name));
 assert.equal(db.getEntrant(e.id).furigana,'もうしこみかな');
});
test('実人数は選手IDで重複排除。複と単の参加費は各枠で1回、取消は除外',()=>{
 const t=setup(2024),a=person('統計一'),b=person('統計二');entry(t,a);entry(t,a,{event:EV[1].name,is_doubles:1,partner_name:b.name,partner_team:b.team,partner_player_id:b.id,fee:1400});entry(t,b,{status:'cancelled'});
 const r=stats.buildStatistics(db,t.id);assert.equal(r.selected.entries,2);assert.equal(r.selected.unique_players,2);assert.equal(r.selected.person_slots,3);assert.equal(r.selected.known_fee,2100);assert.ok(!r.selected.comparable);assert.equal(r.comparisons.unique_players.delta,null);
 assert.ok(r.people.every(p=>!('fee'in p)&&!('contact_email'in p)));assert.equal(r.selected.unmatched_players,0);
});
test('金額不明を0とせず、実ID未照合も実人数を確定させない',()=>{
 const t=setup(2024),p=person('統計三');entry(t,p,{player_id:null,event:'料金未設定',fee:0});const r=stats.buildStatistics(db,t.id);assert.equal(r.selected.unique_players,null);assert.equal(r.selected.unmatched_players,1);assert.equal(r.selected.unknown_fee_entries,1);assert.equal(r.selected.known_fee,0);
});
test('同一シリーズ・原本確認済み・締切後だけを前年比と最高値に含める',()=>{
 const a=setup(2024),b=setup(2025),p=person('統計四');entry(a,p);entry(b,p);entry(b,person('統計五'));settings(a);assert.equal(settings(b,{previous_tournament_id:a.id}).ok,true);
 const r=stats.buildStatistics(db,b.id);assert.equal(r.selected.closed,true);assert.equal(r.comparisons.unique_players.delta,1);assert.equal(r.comparisons.unique_players.rate,1);assert.equal(r.records.unique_players.value,2);
 stats.saveSettings(db,a.id,{data_status:'results_only'});const q=stats.buildStatistics(db,b.id);assert.match(q.comparisons.unique_players.reason,/全件確認/);
 assert.equal(stats.saveSettings(db,a.id,{previous_tournament_id:b.id}).status,400);
});
test('年度を除いた大会名で開催回をまとめ、改称回は手動の系列名で接続できる',()=>{
 const a=db.createTournament({name:'2024年度 第16回 釧路ジュニア杯',date:'2024-11-01'});
 const b=db.createTournament({name:'2025年度 第17回 釧路ジュニア杯',date:'2025-11-01'});
 const c=db.createTournament({name:'2026年度 第18回 新ジュニア杯',date:'2026-11-01'});
 assert.equal(stats.seriesName(a.name),'釧路ジュニア杯');
 let r=stats.buildStatistics(db,b.id);
 assert.equal(r.selected_series,'釧路ジュニア杯');
 assert.deepEqual(r.series.find(s=>s.key===r.selected_series).tournaments.map(t=>t.id),[b.id,a.id]);
 assert.deepEqual(r.history.map(x=>x.tournament_id),[a.id,b.id]);
 assert.equal(stats.saveSettings(db,c.id,{series_key:'釧路ジュニア杯',previous_tournament_id:b.id}).ok,true);
 r=stats.buildStatistics(db,c.id);
 assert.deepEqual(r.series.find(s=>s.key===r.selected_series).tournaments.map(t=>t.id),[c.id,b.id,a.id]);
 assert.deepEqual(r.history.map(x=>x.tournament_id),[a.id,b.id,c.id]);
});
test('大会の年度は4月開始で、3月開催の前年大会との比較指定を受け付ける',()=>{
 const a=db.createTournament({name:'春季大会 2024年度',date:'2025-03-10'});
 const b=db.createTournament({name:'春季大会 2025年度',date:'2026-03-10'});
 assert.equal(stats.fiscalYear(a.date),2024);
 assert.equal(stats.fiscalYear(b.date),2025);
 assert.equal(stats.saveSettings(db,b.id,{previous_tournament_id:a.id}).ok,true);
 const r=stats.buildStatistics(db,b.id);
 assert.equal(r.selected.year,2025);
 assert.equal(r.previous.year,2024);
});
test('実申込日をJSTの受付経過日で月跨ぎ累積。日付未確認は比較不可',()=>{
 const t=setup(2025),p=person('統計六');entry(t,p,{applied_at:'2025-09-30 23:59:00'});entry(t,p,{applied_at:'2025-10-01 00:00:00'});settings(t,{series_key:'cumulative-only',registration_start:'2025-09-30',dates_verified:true});
 const r=stats.buildStatistics(db,t.id);assert.equal(r.cumulative.available,true);const days=r.cumulative.series.find(s=>s.tournament_id===t.id).days;assert.equal(days[0].entries,1);assert.equal(days[1].entries,2);assert.equal(days[1].unique_players,1);
 stats.saveSettings(db,t.id,{dates_verified:false});assert.equal(stats.buildStatistics(db,t.id).cumulative.available,false);
 assert.equal(stats.saveSettings(db,t.id,{registration_start:'2026-99-99'}).status,400);
});
test('画面/Excel修正はプレビューで書き込まず、全行版照合後に適用。別大会と古い版を拒否',()=>{
 const t=setup(2024),other=setup(2025),p=person('統計七'),e=entry(t,p,{player_id:null});let source=db.getEntryStatisticsSource(t.id);const row=source.entries.find(x=>x.id===e.id),changes=[{entrant_id:e.id,slot:'player',version:row.version,fields:{furigana:'とうけいしゅうせい',region:'釧路'}}];
 assert.equal(db.applyEntryStatisticsCorrections(t.id,changes,{preview:true}).preview,true);assert.notEqual(db.getEntrant(e.id).furigana,'とうけいしゅうせい');assert.equal(db.applyEntryStatisticsCorrections(other.id,changes).status,409);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,changes).ok,true);assert.equal(db.getEntrant(e.id).region,'釧路');assert.equal(db.applyEntryStatisticsCorrections(t.id,changes).status,409);
});
test('同姓同名以外のID誤指定を拒否し、氏名修正時は既存IDを外す',()=>{
 const t=setup(2024),p=person('統計八'),q=person('統計九'),e=entry(t,p);const row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{player_id:q.id}}]).status,400);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{name:'架空 修正後'}}]).status,400);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{name:'架空 修正後',player_id:null}}]).ok,true);assert.equal(db.getEntrant(e.id).player_id,null);
});
test('修正の途中に不正な枠があれば、先行の正常行も保存しない',()=>{
 const t=setup(2024),p=person('統計十'),a=entry(t,p),b=entry(t,p),source=db.getEntryStatisticsSource(t.id);const rows=source.entries;const changes=[{entrant_id:a.id,slot:'player',version:rows.find(x=>x.id===a.id).version,fields:{region:'札幌'}},{entrant_id:b.id,slot:'partner',version:rows.find(x=>x.id===b.id).version,fields:{region:'札幌'}}];assert.equal(db.applyEntryStatisticsCorrections(t.id,changes).status,400);assert.notEqual(db.getEntrant(a.id).region,'札幌');
});
test('0円は手動で確認した値を保持し、ダブルス相方と団体メンバーを別枠で修正する',()=>{
 const t=setup(2024),p=person('統計十一'),q=person('統計十二');const e=entry(t,p,{is_doubles:1,event:EV[1].name,partner_name:q.name,partner_team:q.team,partner_player_id:null,fee:1400});let row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'partner',version:row.version,fields:{furigana:'あいかた'}}]).ok,true);assert.equal(db.getEntrant(e.id).partner_furigana,'あいかた');
 row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{fee:0}}]).ok,true);assert.equal(db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id).saved_fee,0);
 const team=db.createEntrant({tournament_id:t.id,event:'団体戦',name:'統計A',team:'統計クラブ',team_members:[p.name,q.name],extra_json:JSON.stringify({members:[{name:p.name,player_id:p.id},{name:q.name}]})});row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===team.id);
 assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:team.id,slot:'member:1',version:row.version,fields:{furigana:'めんばー'}}]).ok,true);assert.equal(JSON.parse(db.getEntrant(team.id).extra_json).members[1].furigana,'めんばー');assert.equal(JSON.parse(db.getEntrant(team.id).team_members)[0],p.name);
});

test('参加費を空欄へ戻す操作は0円の保存と区別する',()=>{const t=setup(2024),p=person('統計十三'),e=entry(t,p);const row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);assert.equal(db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{fee:null}}]).ok,true);assert.equal(db.getEntrant(e.id).fee,null);const next=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);assert.equal(next.saved_fee,null);assert.equal(next.estimated_fee,700);});
test('混合ダブルスは両選手を実人数へ数え、未保存の参加費を支部修正で0円へ変えない',()=>{
 const t=setup(2024),p=person('混合一'),q=person('混合二');db.updateEntrySettings(t.id,{event_config:[{name:'混合ダブルス',type:'mixed',fee:1400}]});const e=entry(t,p,{event:'混合ダブルス',is_doubles:1,partner_name:q.name,partner_team:q.team,partner_player_id:q.id,fee:1400});
 assert.equal(stats.buildStatistics(db,t.id).selected.unique_players,2);let row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{fee:null}}]);row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{region:'釧路'}}]);assert.equal(db.getEntrant(e.id).fee,null);assert.equal(stats.buildStatistics(db,t.id).selected.known_fee,1400);
});
test('人物変更で古いlinked状態を解除し、明示リンクと大会当時の所属を同期する',()=>{
 const t=setup(2024),p=person('照合一'),q=person('照合二'),e=entry(t,p);let row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{name:q.name,furigana:'しゅうせい',player_id:null}}]);assert.equal(JSON.parse(db.getEntrant(e.id).player_match).p1.status,'review');
 db.addAffiliation(q.id,{team:'旧統計クラブ',start_date:'2020-01-01',end_date:'2025-01-01',is_primary:true});row=db.getEntryStatisticsSource(t.id).entries.find(x=>x.id===e.id);const result=db.applyEntryStatisticsCorrections(t.id,[{entrant_id:e.id,slot:'player',version:row.version,fields:{team:'旧統計クラブ',player_id:q.id}}]);assert.equal(result.ok,true,JSON.stringify(result));assert.equal(JSON.parse(db.getEntrant(e.id).player_match).p1.player_id,q.id);
});

test('部分取得を組み合わせると従来の統計と一致し、申込明細にだけ修正版と疑義がある', () => {
 const previous = setup(2020), current = setup(2021), p = person('分割比較'), q = person('分割未照合');
 const seriesKey = '統計分割の合成大会';
 settings(previous, { series_key: seriesKey, registration_start: '2020-09-01', dates_verified: true });
 settings(current, { series_key: seriesKey, previous_tournament_id: previous.id, registration_start: '2021-09-01', dates_verified: true });
 entry(previous, p, { fee: null, applied_at: '2020-09-01T17:00:00+09:00' });
 entry(current, q, { team: '分割比較団体', player_id: null, applied_at: '2021-09-04T00:00:00+09:00' });
 const first = entry(current, p, { fee: null, applied_at: '2021-09-01T23:59:59+09:00' });
 entry(current, q, { team: '分割比較団体', status: 'cancelled', fee: 8400, applied_at: '' });

 const full = stats.buildStatistics(db, current.id);
 const overview = stats.buildStatistics(db, current.id, { part: 'summary' });
 const appearances = stats.buildStatistics(db, current.id, { part: 'appearances' });
 const timeline = stats.buildStatistics(db, current.id, { part: 'cumulative' });
 const details = stats.buildStatistics(db, current.id, { part: 'details' });
 for (const part of [overview, appearances, timeline, details]) assert.equal(part.selected_id, current.id);
 assert.ok(!Object.hasOwn(overview, 'normalized_entries'));
 assert.ok(!Object.hasOwn(overview, 'player_appearances'));
 assert.ok(!Object.hasOwn(overview, 'cumulative'));
 assert.deepEqual({ ...overview, ...appearances, ...timeline, ...details }, full);
 assert.equal(overview.selected.unique_players, null);
 assert.equal(overview.selected.known_fee, 1400);
 assert.equal(overview.previous.known_fee, 700);
 assert.equal(details.normalized_entries.length, 3);
 assert.match(details.normalized_entries.find(row => row.id === first.id).version, /^[a-f0-9]{64}$/);
 assert.ok(details.issues.some(issue => issue.checks.includes('選手ID未照合')));
 assert.deepEqual(timeline.cumulative.series.find(item => item.tournament_id === current.id).days.map(day =>
   [day.entries, day.unique_players, day.known_fee]), [[1, 1, 700], [1, 1, 700], [1, 1, 700], [2, null, 1400]]);
});

test('概要用の原票は複・団体・未確定枠を含め明細と同じで、次の取得には台帳の修正が反映される', () => {
  const a = setup(2040), b = setup(2041), p = person('集計選手甲'), q = person('集計選手乙');
  for (const t of [a, b]) {
    settings(t, { series_key: '集計用原票確認' });
    entry(t, p, { fee: null, division: '一般' });
    entry(t, p, { event: EV[1].name, is_doubles: 1, partner_name: q.name, partner_player_id: q.id,
      partner_gender: 'male', partner_region: '釧路', partner_team: '旧所属', fee: 1400 });
    entry(t, q, { status: 'pending', player_id: null });
    entry(t, p, { name: '架空団体', player_id: null, event: '団体戦', team_members: [q.name],
      extra_json: JSON.stringify({ members: [{ player_id: q.id, team: '団体所属' }] }) });
    const simple = db.getEntryStatisticsSource(t.id, { includeDetails: false });
    const full = db.getEntryStatisticsSource(t.id);
    assert.deepEqual(simple.entries, full.entries.map(e => ({ ...e, version: '', checks: [] })));
  }
  const read = () => stats.buildStatistics(db, b.id, { part: 'appearances' }).player_appearances;
  assert.equal(read().find(x => x.player_id === q.id).count, 2);
  db.updatePlayer(q.id, { name: '架空 訂正後', furigana: 'ていせいご' });
  assert.equal(read().find(x => x.player_id === q.id).name, '架空 訂正後');
});

test('台帳の継続率は前年度実人数が分母。複の相方も1人とし、団体を移った選手は全体でのみ継続', () => {
  const a = setup(2051), b = setup(2052);
  const p = person('継続'), q = person('移籍'), r = person('前回のみ'), s = person('今回のみ');
  for (const t of [a,b]) {
    db.updateEntrySettings(t.id, { entries_open:0, event_config:EV });
    db.updateTournament(t.id, { status:'completed' });
    settings(t, { series_key:'継続集計', previous_tournament_id:t === a ? '' : a.id });
    entry(t, p);
    entry(t, p, { event:EV[1].name, is_doubles:1, partner_name:q.name, partner_player_id:q.id, team:t === a ? p.team : '移籍先' });
  }
  entry(a, r);
  entry(b, s);
  entry(b, r, { status:'cancelled' });
  const data = stats.buildStatistics(db,b.id,{part:'ledger'});
  assert.deepEqual(data.retention, { both:2, previous_only:1, current_only:1, rate:2/3 });
  assert.deepEqual(data.kinds, { singles:2, doubles:1, team:0 });
  assert.equal(data.groups.find(g=>g.name===p.team).retention.both,1);
  assert.equal(data.groups.find(g=>g.name==='移籍先').retention.rate,null);
  assert.equal(JSON.stringify(data).includes(q.id),false);
  const ledger = () => stats.buildAnnualStatistics(db,2052,{part:'ledger'});
  assert.deepEqual(ledger().retention,data.retention);
  entry(b,r,{player_id:null});
  assert.match(ledger().retention.reason,/未照合/);
  assert.ok(!JSON.stringify(ledger()).includes(r.name));
  assert.equal(stats.buildAnnualStatistics(db,2052,{part:'unmatched'}).unmatched_entries[0].name,r.name);
});

test('年度分析は5年度以内の明示された比較先だけをたどり、未対応の開催回を0扱いしない', () => {
  const p = person('分析');
  let previous = '';
  for (let y=2060;y<=2065;y++) {
    const t = setup(y);
    entry(t,p);
    settings(t,{series_key:'分析',previous_tournament_id:previous});
    previous = t.id;
  }
  const extra = setup(2065);
  settings(extra,{series_key:'分析'});
  entry(extra,p);
  const ledger=stats.buildAnnualStatistics(db,2065,{part:'ledger'});
  assert.equal(ledger.history.length,2);
  assert.equal(ledger.selected.unique_players,1);
  assert.equal(ledger.selected.entries,2);
  const result=stats.buildAnnualStatistics(db,2065,{part:'analysis'});
  assert.deepEqual(result.history.map(t=>t.year),[2061,2062,2063,2064,2065]);
  assert.deepEqual(result.groups.find(g=>g.id===previous).history.map(t=>t.entries),[1,1,1,1,1]);
  assert.equal(result.groups.find(g=>g.id===extra.id).history[3],null);
  assert.equal(result.comparisons.entries.delta,null);
  assert.ok(!Object.hasOwn(result,'unmatched_entries'));
});

test('受付累積は366日で止め、範囲外の未確認時刻も検出する', () => {
 const start = '2021-04-01', player = { name: '架空 日付', player_id: 'one' };
 const row = applied_at => ({ status: 'confirmed', applied_at, people: [player], saved_fee: 100, estimated_fee: null });
 const source = { origin: 'entries', tournament: { id: 'synthetic', closed: false },
   settings: { data_status: 'complete', dates_verified: true, registration_start: start },
   entries: [row('2022-04-02T00:00:00+09:00'), row('2022-04-01T00:00:00+09:00'), row('2021-04-01')] };
 const result = stats.cumulative([source], 'synthetic');
 assert.equal(result.series[0].days.length, 366);
 assert.deepEqual(result.series[0].days[365], { day: 366, entries: 2, unique_players: 1, known_fee: 200, unknown_fee_entries: 0 });
 source.entries.push(row(''));
 assert.match(stats.cumulative([source], 'synthetic').reason, /申込日時が未確認/);
});
