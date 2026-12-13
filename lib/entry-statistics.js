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
function participationSource(meta, rows) {
  const groups = new Map();
  const entries = rows.map(r => {
    const groupName = r.team || '（所属の記載なし）';
    if (!groups.has(groupName)) groups.set(groupName, groupKey(groupName));
    return { id: 'participation-' + r.id, tournament_id: meta.id, event: r.event, kind: r.event_type || 'singles', status: 'confirmed', division: r.category || '', submission_id: '',
      group_id: groups.get(groupName), group_name: groupName, applied_at: '', saved_fee: null, estimated_fee: null, checks: [], version: '',
      people: [{ slot: 'player', name: r.name, furigana: r.furigana || '', team: r.team || '', region: '', gender: r.gender || '', category: r.category || '', player_id: r.person_id, player_no: r.person_no || '' }] };
  });
  return { tournament: { ...meta, closed: true }, entries, origin: 'participation' };
}
// 大会の選択肢。アプリの大会 + 対応づけていない参加記録の大会
function choiceList(db) {
  const links = participationList(db);
  const byTournament = new Map();
  for (const link of links) {
    if (!byTournament.has(link.tournament_id)) byTournament.set(link.tournament_id, link);
  }
  const app = db.getEntryStatisticsTournaments().map(t => ({ id: t.id, name: t.name, date: t.date || '', level: t.level || '', year: fiscalYear(t.date), settings: readSettings(db, t.id),
    participation: byTournament.get(t.id) || null }));
  const ids = new Set(app.map(t => t.id));
  const virtual = links.filter(l => !l.tournament_id || !ids.has(l.tournament_id)).map(l => ({ id: VIRTUAL + l.ext_id, name: l.name, date: l.date, year: fiscalYear(l.date), virtual: true,
    settings: { data_status: 'results_only', series_key: l.name + '（集計表）', previous_tournament_id: '', registration_start: '', dates_verified: false }, participation: l }));
  const all = app.concat(virtual);
  return { choices: all.filter(t => !statisticsExcluded(t)), excluded: all.filter(statisticsExcluded), links };
}
// 氏名変更・統合を次回の表示に必ず反映するため、照合結果の共有はこの集計内に限る。
function sourceFor(db, choice, lookup, includeDetails = false) {
  const meta = { id: choice.id, name: choice.name, date: choice.date, year: choice.year };
  const records = () => {
    lookup.readRecords ||= db.participation.createSourceReader();
    return lookup.readRecords(choice.participation.ext_id);
  };
  let source;
  if (choice.virtual) source = participationSource(meta, records());
  else {
    source = db.getEntryStatisticsSource(choice.id, { includeDetails, resolvedPlayers: lookup.players });
    source.origin = 'entries';
    if (choice.participation) {
      if (!source.entries.some(e => e.status === 'confirmed')) source = participationSource({ ...source.tournament, year: choice.year }, records());
      else source.participation_ignored = choice.participation.entries;
    }
  }
  source.settings = choice.settings;
  source.tournament.year = choice.year;
  return source;
}
const NO_RECORD = { unmatched_players: null, entries: null, saved_fee: null, estimated_fee: null, known_fee: null, unknown_fee_entries: null, estimated_fee_entries: null };
function counter() {
  return { entries: 0, ids: new Set(), kinds: { singles: 0, doubles: 0, team: 0 }, person_slots: 0, unmatched_players: 0,
    saved_fee: 0, estimated_fee: 0, known_fee: 0, unknown_fee_entries: 0, estimated_fee_entries: 0 };
}
function countPeople(total, people) {
  for (const person of people) {
    if (person.name) total.person_slots++;
    if (!person.player_id || !person.name) total.unmatched_players++;
    else total.ids.add(person.player_id);
  }
}
function countEntry(total, entry) {
  total.entries++;
  total.kinds[entry.kind === 'team' ? 'team' : entry.kind === 'doubles' ? 'doubles' : 'singles']++;
  total.saved_fee += entry.saved_fee ?? 0;
  total.estimated_fee += entry.estimated_fee ?? 0;
  total.known_fee += entry.saved_fee ?? entry.estimated_fee ?? 0;
  if (entry.saved_fee === null && entry.estimated_fee === null) total.unknown_fee_entries++;
  if (entry.estimated_fee !== null) total.estimated_fee_entries++;
  countPeople(total, entry.people);
}
function summary(source, total) {
  const { ids, kinds, ...values } = total;
  return { tournament_id: source.tournament.id, name: source.tournament.name, year: source.tournament.year,
    date: source.tournament.date, ...values, unique_players: total.unmatched_players ? null : ids.size,
    closed: source.tournament.closed, data_status: source.settings.data_status,
    comparable: source.origin !== 'participation' && source.tournament.closed && source.settings.data_status === 'complete',
    origin: source.origin || 'entries', participation_ignored: source.participation_ignored || 0,
    ...(source.origin === 'participation' ? NO_RECORD : {}) };
}
function summarize(source, groupId) {
  const total = counter();
  for (const entry of source.entries) {
    if (entry.status === 'confirmed' && (!groupId || entry.group_id === groupId)) countEntry(total, entry);
  }
  return summary(source, total);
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
  const dayMs = 86400000;
  for (const source of sources) {
    const start = Date.parse(source.settings.registration_start + 'T00:00:00+09:00');
    const buckets = [];
    let maxDay = 1;
    for (const entry of source.entries) {
      if (entry.status !== 'confirmed') continue;
      const applied = String(entry.applied_at || '');
      const at = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(applied) ? applied :
        applied.replace(' ', 'T') + (applied.length === 10 ? 'T00:00:00+09:00' : '+09:00'));
      if (!Number.isFinite(at) || at < start) return { available: false, reason: '申込日時が未確認か、受付開始日より前の申込があります', series: [] };
      const day = Math.floor((at - start) / dayMs);
      maxDay = Math.min(366, Math.max(maxDay, day + 1));
      if (day < 366) (buckets[day] ||= []).push(entry);
    }
    const total = counter(), days = [];
    for (let day = 1; day <= maxDay; day++) {
      for (const entry of buckets[day - 1] || []) countEntry(total, entry);
      days.push({ day, entries: total.entries, unique_players: total.unmatched_players ? null : total.ids.size,
        known_fee: total.known_fee, unknown_fee_entries: total.unknown_fee_entries });
    }
    series.push({ tournament_id: source.tournament.id, name: source.tournament.name, year: source.tournament.year, days });
  }
  // 締切後で全件揃った年度は最終申込日以降も累積値が変わらない。比較日の空白と区別する。
  const horizon = Math.max(1, ...series.map(s => s.days.length));
  for (const [index, item] of series.entries()) {
    if (!sources[index].tournament.closed) continue;
    while (item.days.length < horizon) item.days.push({ ...item.days[item.days.length - 1], day: item.days.length + 1 });
  }
  return { available:true, label:'現在の確定申込を実申込日で累積。取消・修正前の当時状態を再現するものではありません。', selected_id:selected, series };
}
const METRICS = ['entries', 'unique_players', 'person_slots', 'known_fee'];
const compare = (current, previous) => Object.fromEntries(METRICS.map(key => [key, comparison(current, previous, key)]));

// 継続率の分母は前回の実人数。2回分の照合用IDは集計内だけで使い、画面へは人数だけを返す。
function retention(current, previous, now, before) {
  const check = comparison(current, previous, 'unique_players');
  if (check.delta === null) return { reason: check.reason };
  let both = 0;
  for (const id of before.ids) if (now.ids.has(id)) both++;
  return { both, current_only: now.ids.size - both, previous_only: before.ids.size - both,
    rate: before.ids.size ? both / before.ids.size : null };
}

function appearanceDetails(sources) {
  const appearances = new Map();
  let appearanceUnlinked = 0;
  for (const s of sources) {
    for (const e of s.entries) {
      if (e.status !== 'confirmed') continue;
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
  return { player_appearances: playerAppearances, appearance_unlinked: appearanceUnlinked };
}
function applicationDetails(source, year) {
  // 参加記録は「申込」ではないので、申込明細・修正・疑義の一覧には出さない
  const applications = source.origin === 'participation' ? [] : source.entries;
  const people=applications.flatMap(e=>e.people.map(p=>({...p,entrant_id:e.id,entry_id:e.id,group_id:e.group_id,group_name:e.group_name,event:e.event,division:e.division,status:e.status,eligible:e.status==='confirmed',version:e.version,year})));
  const issues=applications.filter(e=>!["cancelled","rejected"].includes(e.status)&&(e.checks.length || e.people.some(p=>!p.player_id))).map(e=>({entrant_id:e.id,event:e.event,group_name:e.group_name,status:e.status,checks:[...e.checks,...(e.people.some(p=>!p.player_id)?['選手ID未照合']:[])],people:e.people,version:e.version}));
  return { normalized_entries: applications, people, issues };
}
function buildStatistics(db, selectedId, { part } = {}) {
  const { choices, excluded, links } = choiceList(db);
  const chosen = choices.find(t=>t.id===selectedId) || (!selectedId ? choices[0] : null);
  if(!chosen)return { error:excluded.some(t=>t.id===selectedId) ? '全道大会は申込統計の対象外です' : '大会が見つかりません', status:404 };

  const response = { selected_id: chosen.id };
  const lookup = { players: new Map() };
  if (part === 'details') return { ...response, ...applicationDetails(sourceFor(db, chosen, lookup, true), chosen.year) };
  const series = seriesKey(chosen);
  const related = choices.filter(t => seriesKey(t) === series && t.date <= chosen.date).sort((a,b) => a.date.localeCompare(b.date));
  const ledger = part === 'ledger';
  const full = !ledger && !['summary', 'appearances', 'cumulative'].includes(part);
  const sources = related.map(t => sourceFor(db, t, lookup, full && t.id === chosen.id));
  if (part === 'appearances') return { ...response, ...appearanceDetails(sources) };
  if (part === 'cumulative') return { ...response, cumulative: cumulative(sources, chosen.id) };

  // 各大会を一度走査し、全体と団体の集計に同じ出場枠を足す。
  const groupNames = new Map();
  const reports = sources.map(source => {
    const total = counter(), groups = new Map();
    for (const entry of source.entries) {
      groupNames.set(entry.group_id, entry.group_name);
      if (entry.status !== 'confirmed') continue;
      const id = entry.group_id;
      if (!groups.has(id)) groups.set(id, counter());
      countEntry(total, entry);
      countEntry(groups.get(id), entry);
    }
    return { source, total: summary(source, total), groups, counts: total };
  });
  const selectedIndex = reports.findIndex(r => r.total.tournament_id === chosen.id);
  const previousIndex = reports.findIndex(r => r.total.tournament_id === chosen.settings.previous_tournament_id);
  const { source, total: selected } = reports[selectedIndex];
  const previous = reports[previousIndex]?.total || null;
  const history = reports.map(r => r.total);
  const empty = counter();
  const extras = (current, previous, now, before) => ledger ? {
    kinds: current.origin === 'participation' ? null : now.kinds,
    retention: retention(current, previous, now, before)
  } : {};
  const groups = [...groupNames].map(([id, name]) => {
    const totals = reports.map(r => id ? summary(r.source, r.groups.get(id) || empty) : r.total);
    const current = totals[selectedIndex];
    const previous = totals[previousIndex] || null;
    return { id, name, current, previous, history: totals, comparisons: compare(current, previous),
      ...extras(current, previous, reports[selectedIndex].groups.get(id) || empty, reports[previousIndex]?.groups.get(id) || empty) };
  }).sort((a,b) => a.name.localeCompare(b.name,'ja'));
  const seriesMap = new Map();
  for (const t of choices) {
    const key = seriesKey(t);
    if (!seriesMap.has(key)) seriesMap.set(key, { key, name: key, tournaments: [] });
    seriesMap.get(key).tournaments.push({ id: t.id, name: t.name, year: t.year, date: t.date });
  }
  const seriesList = [...seriesMap.values()].map(s => ({ ...s, tournaments: s.tournaments.sort((a, b) => b.date.localeCompare(a.date) || b.name.localeCompare(a.name, 'ja')) }))
    .sort((a, b) => b.tournaments[0].date.localeCompare(a.tournaments[0].date) || a.name.localeCompare(b.name, 'ja'));
  const records = Object.fromEntries(METRICS.map(k=>{
    const eligible = history.filter(m=>m.comparable);
    const incomplete = k==='unique_players' && eligible.some(m=>m.unmatched_players) || k==='known_fee' && eligible.some(m=>m.unknown_fee_entries);
    if(!selected.comparable || !eligible.length || incomplete)return [k,{value:null,reason:'比較資料または未確定項目の確認待ちです',count:eligible.length}];
    const value=Math.max(...eligible.map(m=>m[k]));return [k,{value,count:eligible.length,tournament_ids:eligible.filter(m=>m[k]===value).map(m=>m.tournament_id),reason:''}];
  }));
  // 台帳では大会名と年度だけが必要。各回の設定値・取り込み台帳を重ねて送らない。
  const tournaments = ledger ? choices.map(({ id, name, year })=>({ id, name, year })) : choices;
  const participation = ledger
    ? { linked: !!chosen.participation && !chosen.virtual, unlinked:links.filter(r=>!r.tournament_id).length }
    : { linked:chosen.participation && !chosen.virtual ? chosen.participation : null, records:links };
  return { tournaments,series:seriesList,selected_series:series,...response,tournament:source.tournament,settings:chosen.settings,selected,previous,history,comparisons:compare(selected,previous),records,groups,
    ...extras(selected, previous, reports[selectedIndex].counts, reports[previousIndex]?.counts),
    comparison_moved: !!chosen.settings.previous_tournament_id && previousIndex === -1,
    ...(full ? { ...appearanceDetails(sources), cumulative: cumulative(sources, chosen.id), ...applicationDetails(source, chosen.year) } : {}),
    participation: { origin: source.origin, virtual: !!chosen.virtual, ignored: source.participation_ignored || 0, ...participation },
    definitions:{groups:'申込団体の名前が完全一致するものを比較。名称変更・分割を自動統合しません。',participants:'選手IDで大会内の重複を除去。未照合があると実人数は未確定。',fees:'参加費は出場枠に1回。保存額・設定からの算出額・不明を区別。入金額ではありません。'} };
}
function annualReport(db, choices, year, lookup, includeUnmatched) {
  const sources = choices.filter(t => t.year === year).sort((a,b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name,'ja'));
  // 参加記録も年度の人数に含め、申込件数・参加費には申込システムの大会だけを加える。
  const annual = counter(), unmatched_entries = [];
  let participationTournaments = 0, unverifiedTournaments = 0, participationIgnored = 0;
  const tournaments = sources.map(choice => {
    const source = sourceFor(db, choice, lookup);
    const participation = source.origin === 'participation';
    if (participation) participationTournaments++;
    else if (source.settings.data_status !== 'complete') unverifiedTournaments++;
    participationIgnored += source.participation_ignored || 0;
    const total = counter();
    for (const entry of source.entries) {
      if (entry.status !== 'confirmed') continue;
      countEntry(total, entry);
      if (participation) countPeople(annual, entry.people);
      else {
        countEntry(annual, entry);
        if (includeUnmatched) for (const person of entry.people) {
          if (person.player_id && person.name) continue;
          unmatched_entries.push({ tournament_id: source.tournament.id, tournament_name: source.tournament.name,
            entrant_id: entry.id, slot: person.slot, name: person.name, furigana: person.furigana, team: person.team, event: entry.event });
        }
      }
    }
    return summary(source, total);
  });
  const noApps = participationTournaments > 0 && !annual.entries;
  return { year, tournaments, unmatched_entries, counts: annual,
    totals: { tournaments: sources.length, entries: annual.entries,
      unique_players: annual.unmatched_players ? null : annual.ids.size, person_slots: annual.person_slots, unmatched_players: annual.unmatched_players,
      saved_fee: annual.saved_fee, estimated_fee: annual.estimated_fee, known_fee: annual.known_fee, unknown_fee_entries: annual.unknown_fee_entries,
      unverified_tournaments: unverifiedTournaments,
      participation_tournaments: participationTournaments, participation_ignored: participationIgnored,
      ...(noApps ? { entries:null, saved_fee:null, estimated_fee:null, known_fee:null, unknown_fee_entries:null } : {}) } };
}
function buildAnnualStatistics(db, selectedYear, { part } = {}) {
  const listed = choiceList(db), choices = listed.choices.filter(t => t.year !== null);
  const years = [...new Set(choices.map(t => t.year))].sort((a,b) => b-a);
  const year = selectedYear === undefined || selectedYear === '' ? years[0] : Number(selectedYear);
  if (!Number.isInteger(year) || !years.includes(year)) return { error:'年度が見つかりません', status:404 };
  const lookup = { players: new Map() };
  const ledger = part === 'ledger' || part === 'analysis';
  const report = annualReport(db, choices, year, lookup, !ledger);
  const { counts, unmatched_entries, ...summary } = report;
  if (part === 'unmatched') return { year, unmatched_entries };
  const base = { ...summary, years, excluded_tournaments: listed.excluded.filter(t => t.year === year).length };
  if (!ledger) return { ...base, unmatched_entries };

  // 台帳は当年度と直前年度まで。分析と印刷を開いたときに限り最大5年度へ広げる。
  const span = part === 'analysis' ? 5 : 2;
  const priorYears = years.filter(y => y < year && y > year - span).reverse();
  const reports = priorYears.map(y => annualReport(db, choices, y, lookup, false)).concat(report);
  const history = reports.map(r => ({
    ...r.totals, year: r.year, name: r.year + '年度',
    origin: r.totals.entries === null ? 'participation' : 'entries',
    closed: r.tournaments.every(t => t.closed),
    comparable: r.tournaments.every(t => t.comparable),
    data_status: r.totals.participation_tournaments ? 'mixed' : r.totals.unverified_tournaments ? 'unverified' : 'complete'
  }));
  const selected = history.at(-1);
  const previous = history.find(t => t.year === year - 1) || null;
  const points = new Map(reports.flatMap(r => r.tournaments.map(t => [t.tournament_id, t])));
  const byId = new Map(choices.map(t => [t.id, t]));
  // 前後期や同名の別大会を混ぜない。比較設定が切れた列は空欄にし、0件と区別する。
  const groups = report.tournaments.map(current => {
    const chain = new Map();
    let t = current;
    while (t) {
      chain.set(t.year, t);
      const here = byId.get(t.tournament_id);
      const prior = points.get(here.settings.previous_tournament_id);
      if (!prior || prior.year !== t.year - 1 || seriesKey(here) !== seriesKey(byId.get(prior.tournament_id))) break;
      t = prior;
    }
    const previous = chain.get(year - 1) || null;
    return { id: current.tournament_id, name: current.name, current, previous,
      history: history.map(r => chain.get(r.year) || null), comparisons: compare(current, previous) };
  });
  return { ...base, selected, previous, history, groups, comparisons: compare(selected, previous),
    kinds: selected.entries === null ? null : counts.kinds,
    retention: retention(selected, previous, counts, reports.at(-2)?.counts) };
}
module.exports={groupKey,fiscalYear,seriesName,seriesKey,readSettings,saveSettings,summarize,comparison,cumulative,buildStatistics,buildAnnualStatistics};
