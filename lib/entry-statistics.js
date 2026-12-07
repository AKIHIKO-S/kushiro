// 申込原票と結果復元を混ぜず、申込単位の金額と個人単位の人数を集計する。
const crypto = require('node:crypto');
const STATUSES = ['unverified', 'complete', 'results_only', 'mixed'];
const groupKey = name => crypto.createHash('sha256').update(String(name || '').normalize('NFKC').trim().replace(/\s+/g, ' ')).digest('hex').slice(0, 20);
const fiscalYear = date => { const year = Number(String(date || '').slice(0, 4)); const month = Number(String(date || '').slice(5, 7)); return year && month >= 1 && month <= 12 ? year - (month < 4 ? 1 : 0) : null; };
const seriesName = name => String(name || '').normalize('NFKC').replace(/(?:19|20)\d{2}\s*(?:年度|年)?/g, '')
  .replace(/第\s*[0-9一二三四五六七八九十百]+\s*回/g, '').replace(/\s+/g, ' ').trim() || String(name || '').trim();
const seriesKey = t => String(t.settings.series_key || seriesName(t.name)).normalize('NFKC').trim();
const statisticsExcluded = t => t.level === 'hokkaido' || ['北海道プリンセス卓球大会', '北海道プリンセス大会'].includes(seriesName(t.name).replace(/\s+/g, ''));
function readSettings(db, id) {
  try { const v = JSON.parse(db.kvGet('entry_statistics:' + id) || '{}'); return { data_status: 'unverified', series_key: '', previous_tournament_id: '', registration_start: '', dates_verified: false, ...v }; }
  catch (_) { return { data_status: 'unverified', series_key: '', previous_tournament_id: '', registration_start: '', dates_verified: false }; }
}
function saveSettings(db, id, input) {
  const t = db.getTournamentMeta(id); if (!t) return { error: '大会が見つかりません', status: 404 };
  const v = { ...readSettings(db, id), ...input };
  if (!STATUSES.includes(v.data_status)) return { error: '申込資料の状態を選んでください', status: 400 };
  v.series_key = String(v.series_key || '').trim().slice(0, 100);
  v.registration_start = String(v.registration_start || '');
  if (v.registration_start && (!/^\d{4}-\d{2}-\d{2}$/.test(v.registration_start) || (!Number.isFinite(Date.parse(v.registration_start)) || new Date(v.registration_start).toISOString().slice(0, 10) !== v.registration_start))) return { error: '受付開始日は実在する日付で入力してください', status: 400 };
  v.previous_tournament_id = String(v.previous_tournament_id || '');
  if (v.previous_tournament_id === id) return { error: '同じ大会を前年大会にはできません', status: 400 };
  if (v.previous_tournament_id) {
    const p = db.getTournamentMeta(v.previous_tournament_id);
    if (!p || fiscalYear(t.date) - fiscalYear(p.date) !== 1) return { error: '前年比の比較対象には前年度の大会を選んでください', status: 400 };
    const ps = readSettings(db, p.id);
    if (seriesKey({ name: t.name, settings: v }) !== seriesKey({ name: p.name, settings: ps })) return { error: '比較大会を同じシリーズに設定してください', status: 400 };
  }
  v.dates_verified = v.dates_verified === true;
  const allowed = Object.fromEntries(['data_status','series_key','previous_tournament_id','registration_start','dates_verified'].map(k => [k, v[k]]));
  db.kvSet('entry_statistics:' + id, JSON.stringify(allowed)); return { ok: true, settings: allowed };
}
// ── 集計表からの参加記録(lib/participation.js)を統計の資料にする ──
// 二重に数えない規則: 同じ大会に申込システムの確定申込が1件でもあれば申込だけを数え、参加記録は数えない。
// 確定申込が無い大会だけ、対応づけた参加記録で数える。対応づけていない参加記録の大会は、集計表の大会として別に出す(大会名で自動的に合流させない)。
// 参加記録には申込件数・参加費・受付日が無いので、それらは null(画面は「記録なし」)。参加費は推定しない。
const VIRTUAL = 'participation:';
const participationList = db => { try { return db.participation ? db.participation.list() : []; } catch (_) { return []; } };
function participationSource(db, meta, rows) {
  const entries = rows.map(r => {
    const groupName = r.team || '（所属の記載なし）';
    return { id: 'participation-' + r.id, tournament_id: meta.id, event: r.event, kind: r.event_type || 'singles', status: 'confirmed', division: r.category || '', submission_id: '',
      group_id: groupKey(groupName), group_name: groupName, applied_at: '', saved_fee: null, estimated_fee: null, checks: [], version: '',
      people: [{ slot: 'player', name: r.name, furigana: r.furigana || '', team: r.team || '', region: '', gender: r.gender || '', category: r.category || '', player_id: r.person_id, player_no: r.person_no || '' }] };
  });
  return { tournament: { ...meta, closed: true }, entries, origin: 'participation' };
}
// 大会の選択肢。アプリの大会 + 対応づけていない参加記録の大会
function choiceList(db) {
  const links = participationList(db);
  const app = db.getTournaments().filter(t => {
    try { return JSON.parse(t.state_json || '{}')?.historical_results_only !== true; }
    catch { return true; }
  }).map(t => ({ id: t.id, name: t.name, date: t.date || '', level: t.level || '', year: fiscalYear(t.date), settings: readSettings(db, t.id),
    participation: links.find(l => l.tournament_id === t.id) || null }));
  const ids = new Set(app.map(t => t.id));
  const virtual = links.filter(l => !l.tournament_id || !ids.has(l.tournament_id)).map(l => ({ id: VIRTUAL + l.ext_id, name: l.name, date: l.date, year: fiscalYear(l.date), virtual: true,
    settings: { data_status: 'results_only', series_key: l.name + '（集計表）', previous_tournament_id: '', registration_start: '', dates_verified: false }, participation: l }));
  const all = app.concat(virtual);
  return { choices: all.filter(t => !statisticsExcluded(t)), excluded: all.filter(statisticsExcluded), links };
}
function sourceFor(db, choice) {
  const meta = { id: choice.id, name: choice.name, date: choice.date, year: choice.year };
  let source;
  if (choice.virtual) source = participationSource(db, meta, db.participation.sourceRows(choice.participation.ext_id));
  else {
    source = db.getEntryStatisticsSource(choice.id);
    source.origin = 'entries';
    if (choice.participation) {
      if (!source.entries.some(e => e.status === 'confirmed')) source = participationSource(db, { ...source.tournament, year: choice.year }, db.participation.sourceRows(choice.participation.ext_id));
      else source.participation_ignored = choice.participation.entries;
    }
  }
  source.settings = choice.settings;
  source.tournament.year = choice.year;
  return source;
}
const NO_RECORD = { unmatched_players: null, entries: null, saved_fee: null, estimated_fee: null, known_fee: null, unknown_fee_entries: null, estimated_fee_entries: null };
function summarize(source, groupId) {
  const rows = source.entries.filter(e => e.status === 'confirmed' && (!groupId || e.group_id === groupId));
  const people = rows.flatMap(e => e.people);
  const missing = people.filter(p => !p.player_id || !p.name).length;
  return { tournament_id: source.tournament.id, name: source.tournament.name, year: source.tournament.year,
    date: source.tournament.date, entries: rows.length, unique_players: missing ? null : new Set(people.map(p => p.player_id)).size,
    person_slots: people.filter(p => p.name).length, unmatched_players: missing,
    saved_fee: rows.reduce((n,e) => n + (e.saved_fee ?? 0),0), estimated_fee: rows.reduce((n,e) => n + (e.estimated_fee ?? 0),0),
    known_fee: rows.reduce((n,e) => n + (e.saved_fee ?? e.estimated_fee ?? 0),0),
    unknown_fee_entries: rows.filter(e => e.saved_fee === null && e.estimated_fee === null).length,
    estimated_fee_entries: rows.filter(e => e.estimated_fee !== null).length,
    closed: source.tournament.closed, data_status: source.settings.data_status,
    comparable: source.origin !== 'participation' && source.tournament.closed && source.settings.data_status === 'complete',
    origin: source.origin || 'entries', participation_ignored: source.participation_ignored || 0,
    ...(source.origin === 'participation' ? NO_RECORD : {}) };
}
function comparison(current, previous, key) {
  let reason = !previous ? '前年大会が未設定です' : current.origin === 'participation' || previous.origin === 'participation' ? '集計表からの参加記録は全件性を確認していないため、増減の比較は保留します' : !current.comparable || !previous.comparable ? '締切後の申込原資料の全件確認が必要です' :
    key === 'unique_players' && (current.unmatched_players || previous.unmatched_players) ? '選手IDの未照合が残っています' :
    key === 'known_fee' && (current.unknown_fee_entries || previous.unknown_fee_entries) ? '金額不明の申込があります' : '';
  if (reason) return { delta: null, rate: null, reason };
  const a = current[key], b = previous[key];
  return { delta: a - b, rate: b ? (a - b) / b : null, reason: b ? '' : '前年が0のため増減率は算出しません' };
}
function cumulative(sources, selected) {
  if (sources.some(s => s.origin === 'participation')) return { available: false, reason: '集計表からの参加記録には受付日と申込件数が無いため、受付推移は表示できません', series: [] };
  if (!sources.length || sources.some(s => !s.settings.dates_verified || !s.settings.registration_start || s.settings.data_status !== 'complete')) return { available: false, reason: '申込原資料・受付開始日・実際の申込日時の確認が必要です', series: [] };
  const series = [];
  for (const s of sources) {
    const rows = s.entries.filter(e => e.status === 'confirmed');
    const start = Date.parse(s.settings.registration_start + 'T00:00:00+09:00');
    const dated = rows.map(e => ({ ...e, at: Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(e.applied_at||'')?e.applied_at:String(e.applied_at||'').replace(' ','T')+(String(e.applied_at||'').length===10?'T00:00:00+09:00':'+09:00')) }));
    if (dated.some(e => !Number.isFinite(e.at) || e.at < start)) return { available: false, reason: '申込日時が未確認か、受付開始日より前の申込があります', series: [] };
    const maxDay = Math.min(366, Math.max(1,...dated.map(e => Math.floor((e.at-start)/86400000)+1)));
    const days = [];
    for (let day=1;day<=maxDay;day++) {
      const set = dated.filter(e => e.at < start + day*86400000);
      const p = set.flatMap(e => e.people), missing = p.some(x => !x.player_id || !x.name);
      days.push({ day, entries:set.length, unique_players:missing?null:new Set(p.map(x=>x.player_id)).size, known_fee:set.reduce((n,e)=>n+(e.saved_fee??e.estimated_fee??0),0), unknown_fee_entries:set.filter(e=>e.saved_fee===null&&e.estimated_fee===null).length });
    }
    series.push({ tournament_id:s.tournament.id, name:s.tournament.name, year:s.tournament.year, days });
  }
  // 締切後で全件揃った年度は最終申込日以降も累積値が変わらない。比較日の空白と区別する。
  const horizon=Math.max(1,...series.map(s=>s.days.length));
  for(const item of series){
    const closed=sources.find(s=>s.tournament.id===item.tournament_id).tournament.closed;
    if(closed)while(item.days.length<horizon)item.days.push({...item.days[item.days.length-1],day:item.days.length+1});
  }
  return { available:true, label:'現在の確定申込を実申込日で累積。取消・修正前の当時状態を再現するものではありません。', selected_id:selected, series };
}
function buildStatistics(db, selectedId) {
  const { choices, excluded, links } = choiceList(db);
  const chosen = choices.find(t=>t.id===selectedId) || (!selectedId ? choices[0] : null);
  if(!chosen)return { error:excluded.some(t=>t.id===selectedId) ? '全道大会は申込統計の対象外です' : '大会が見つかりません', status:404 };
  const seriesMap = new Map();
  for (const t of choices) {
    const key = seriesKey(t);
    if (!seriesMap.has(key)) seriesMap.set(key, { key, name: key, tournaments: [] });
    seriesMap.get(key).tournaments.push({ id: t.id, name: t.name, year: t.year, date: t.date });
  }
  const seriesList = [...seriesMap.values()].map(s => ({ ...s, tournaments: s.tournaments.sort((a, b) => b.date.localeCompare(a.date) || b.name.localeCompare(a.name, 'ja')) }))
    .sort((a, b) => b.tournaments[0].date.localeCompare(a.tournaments[0].date) || a.name.localeCompare(b.name, 'ja'));
  const source = sourceFor(db, chosen);
  const selected = summarize(source);
  const series = seriesKey(chosen);
  const related = choices.filter(t=>seriesKey(t)===series && t.date<=chosen.date).sort((a,b)=>a.date.localeCompare(b.date));
  const sources = related.map(t=> t.id===chosen.id ? source : sourceFor(db, t));
  const comparisonMoved = !!chosen.settings.previous_tournament_id && !sources.some(s=>s.tournament.id===chosen.settings.previous_tournament_id);
  const previousSource = sources.find(s=>s.tournament.id===chosen.settings.previous_tournament_id);
  const previous = previousSource?summarize(previousSource):null;
  const history = sources.map(s=>summarize(s));
  const appearances = new Map();
  let appearanceUnlinked = 0;
  for (const s of sources) {
    for (const e of s.entries.filter(e => e.status === 'confirmed')) {
      for (const p of e.people) {
        if (!p.player_id || !p.name) { appearanceUnlinked++; continue; }
        if (!appearances.has(p.player_id)) appearances.set(p.player_id, { player_id:p.player_id, player_no:p.player_no, name:p.name, furigana:p.furigana, tournaments:new Map(), group_ids:new Set() });
        const a = appearances.get(p.player_id);
        a.group_ids.add(e.group_id);
        a.tournaments.set(s.tournament.id, { id:s.tournament.id, name:s.tournament.name, year:s.tournament.year, date:s.tournament.date });
        if(!a.group_tournaments)a.group_tournaments=new Map();
        if(!a.group_tournaments.has(e.group_id))a.group_tournaments.set(e.group_id,new Set());
        a.group_tournaments.get(e.group_id).add(s.tournament.id);
      }
    }
  }
  const playerAppearances = [...appearances.values()].map(a => ({ player_id:a.player_id.startsWith('name:') ? '' : a.player_id,player_no:a.player_no,name:a.name,furigana:a.furigana,count:a.tournaments.size, group_ids:[...a.group_ids],group_counts:Object.fromEntries([...a.group_tournaments].map(([id,rounds])=>[id,rounds.size])), tournaments:[...a.tournaments.values()] }))
    .sort((a,b) => b.count-a.count || a.name.localeCompare(b.name,'ja'));
  const comparisons = Object.fromEntries(['entries','unique_players','person_slots','known_fee'].map(k=>[k,comparison(selected,previous,k)]));
  const groupNames = new Map(sources.flatMap(s=>s.entries.map(e=>[e.group_id,e.group_name])));
  const groups = [...groupNames].map(([id,name])=>{const cur=summarize(source,id),prev=previousSource?summarize(previousSource,id):null;return {id,name,current:cur,previous:prev,history:sources.map(s=>summarize(s,id)),comparisons:Object.fromEntries(['entries','unique_players','person_slots','known_fee'].map(k=>[k,comparison(cur,prev,k)]))};}).sort((a,b)=>a.name.localeCompare(b.name,'ja'));
  const records = Object.fromEntries(['entries','unique_players','person_slots','known_fee'].map(k=>{
    const eligible = history.filter(m=>m.comparable);
    const incomplete = k==='unique_players' && eligible.some(m=>m.unmatched_players) || k==='known_fee' && eligible.some(m=>m.unknown_fee_entries);
    if(!selected.comparable || !eligible.length || incomplete)return [k,{value:null,reason:'比較資料または未確定項目の確認待ちです',count:eligible.length}];
    const value=Math.max(...eligible.map(m=>m[k]));return [k,{value,count:eligible.length,tournament_ids:eligible.filter(m=>m[k]===value).map(m=>m.tournament_id),reason:''}];
  }));
  // 参加記録は「申込」ではないので、申込明細・修正・疑義の一覧には出さない
  const applications = source.origin === 'participation' ? [] : source.entries;
  const people=applications.flatMap(e=>e.people.map(p=>({...p,entrant_id:e.id,entry_id:e.id,group_id:e.group_id,group_name:e.group_name,event:e.event,division:e.division,status:e.status,eligible:e.status==='confirmed',version:e.version,year:chosen.year})));
  const issues=applications.filter(e=>!["cancelled","rejected"].includes(e.status)&&(e.checks.length || e.people.some(p=>!p.player_id))).map(e=>({entrant_id:e.id,event:e.event,group_name:e.group_name,status:e.status,checks:[...e.checks,...(e.people.some(p=>!p.player_id)?['選手ID未照合']:[])],people:e.people,version:e.version}));
  return { tournaments:choices,series:seriesList,selected_series:series,selected_id:chosen.id,tournament:source.tournament,settings:chosen.settings,selected,previous,history,comparisons,records,groups,
    player_appearances:playerAppearances, appearance_unlinked:appearanceUnlinked, comparison_moved:comparisonMoved,
    cumulative:cumulative(sources,chosen.id), normalized_entries:applications,people,issues,
    participation: { origin: source.origin, virtual: !!chosen.virtual, ignored: source.participation_ignored || 0, linked: chosen.participation && !chosen.virtual ? chosen.participation : null, records: links },
    definitions:{groups:'申込団体の名前が完全一致するものを比較。名称変更・分割を自動統合しません。',participants:'選手IDで大会内の重複を除去。未照合があると実人数は未確定。',fees:'参加費は出場枠に1回。保存額・設定からの算出額・不明を区別。入金額ではありません。'} };
}
function buildAnnualStatistics(db, selectedYear) {
  const listed = choiceList(db), choices = listed.choices.filter(t => t.year !== null);
  const years = [...new Set(choices.map(t => t.year))].sort((a,b) => b-a);
  const year = selectedYear === undefined || selectedYear === '' ? years[0] : Number(selectedYear);
  if (!Number.isInteger(year) || !years.includes(year)) return { error:'年度が見つかりません', status:404 };
  const sources = choices.filter(t => t.year === year).sort((a,b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name,'ja'))
    .map(t => sourceFor(db, t));
  // 申込件数・参加費は申込システムの大会だけ。人(実人数・延べ)は参加記録の大会も含める
  const appSources = sources.filter(s => s.origin !== 'participation');
  const rows = appSources.flatMap(s => s.entries.filter(e => e.status === 'confirmed'));
  const people = sources.flatMap(s => s.entries.filter(e => e.status === 'confirmed')).flatMap(e => e.people);
  const participationTournaments = sources.length - appSources.length;
  const noApps = participationTournaments > 0 && !rows.length;
  const unmatched = people.filter(p => !p.player_id || !p.name).length;
  const tournaments = sources.map(s => summarize(s));
  const unmatched_entries = appSources.flatMap(s => s.entries.filter(e => e.status === 'confirmed').flatMap(e => e.people
    .filter(p => !p.player_id || !p.name).map(p => ({ tournament_id:s.tournament.id, tournament_name:s.tournament.name,
      entrant_id:e.id, slot:p.slot, name:p.name, furigana:p.furigana, team:p.team, event:e.event }))));
  return { year, years, tournaments, unmatched_entries, excluded_tournaments:listed.excluded.filter(t => t.year === year).length,
    totals: { tournaments:sources.length, entries:rows.length, unique_players:unmatched ? null : new Set(people.map(p => p.player_id)).size,
      person_slots:people.filter(p => p.name).length, unmatched_players:unmatched,
      saved_fee:rows.reduce((n,e) => n+(e.saved_fee ?? 0),0), estimated_fee:rows.reduce((n,e) => n+(e.estimated_fee ?? 0),0),
      known_fee:rows.reduce((n,e) => n+(e.saved_fee ?? e.estimated_fee ?? 0),0),
      unknown_fee_entries:rows.filter(e => e.saved_fee === null && e.estimated_fee === null).length,
      unverified_tournaments:appSources.filter(s => s.settings.data_status !== 'complete').length,
      participation_tournaments:participationTournaments, participation_ignored:sources.reduce((n,s) => n + (s.participation_ignored || 0), 0),
      ...(noApps ? { entries:null, saved_fee:null, estimated_fee:null, known_fee:null, unknown_fee_entries:null } : {}) } };
}
module.exports={groupKey,fiscalYear,seriesName,seriesKey,readSettings,saveSettings,summarize,comparison,cumulative,buildStatistics,buildAnnualStatistics};
