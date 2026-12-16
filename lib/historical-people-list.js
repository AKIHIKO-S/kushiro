"use strict";
// 運営が原本と申込書で確かめた人の一覧（Excel）を読み、過去大会の出場枠へ当てる内容を決める。
// 「登録」に○がある人だけを対象にする。選手IDの欄は、空なら新しい人、6桁なら選手DBにいる人とみる。
// 選手DBの同姓同名とは別人なら「新規」、一覧の別の行と同じ人なら「候補12」のように書く。
const XLSX = require("xlsx");
const { eventSex, sameTeam, teamParts } = require("./historical-people");
const { foldNameVariants } = require("./name-variants");

const PEOPLE = { on:"登録", key:"候補番号", name:"氏名", gender:"性別", number:"選手ID" };
const ENTRIES = { key:"候補番号", tid:"大会ID", event:"種目", slot:"出場枠", role:"出場位置", name:"氏名", team:"当時の所属" };
const GENDERS = { "":"", 男子:"male", 女子:"female" };
const squeeze = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu,"");
const nameKey = name => foldNameVariants(squeeze(name).toLowerCase());

// 並べ替えや列の追加をしても読めるように、列は見出しの文字で探す。
function table(workbook,title,columns) {
  const sheet = workbook.Sheets[title];
  if (!sheet) throw new Error("「"+title+"」のシートがありません。確かめた一覧のExcelを選んでください");
  const rows = XLSX.utils.sheet_to_json(sheet,{header:1,defval:"",raw:true});
  const wanted = Object.values(columns), head = rows.slice(0,20).findIndex(row=>wanted.every(name=>row.some(cell=>squeeze(cell)===name)));
  if (head<0) throw new Error("「"+title+"」のシートに、"+wanted.join("・")+"の列が必要です");
  const place = Object.entries(columns).map(([field,name])=>[field,rows[head].findIndex(cell=>squeeze(cell)===name)]);
  return rows.slice(head+1).map(row=>Object.fromEntries(place.map(([field,i])=>[field,String(row[i] ?? "").trim()]))).filter(row=>row.key);
}

/** 一覧のExcelを読む。○の人だけを、出場枠を付けて返す。読めない一覧は例外にする。 */
function readPeopleList(buffer) {
  let workbook;
  try { workbook = XLSX.read(buffer,{type:"buffer",cellFormula:false,cellHTML:false,sheetRows:30000}); }
  catch { throw new Error("Excelファイルとして読み取れませんでした"); }
  const people = new Map(), same = new Map();
  for (const {on,key,name,gender,number} of table(workbook,"選手",PEOPLE)) {
    if (!on) continue;
    if (!/^[○〇◯]$/u.test(on)) throw new Error("候補番号"+key+"の「登録」は、○か空欄にしてください");
    if (people.has(key) || same.has(key)) throw new Error("候補番号"+key+"が2行あります");
    if (!Object.hasOwn(GENDERS,gender)) throw new Error("候補番号"+key+"の性別は、男子か女子にしてください");
    const id = squeeze(number).replace(/^\d{1,5}$/u,no=>no.padStart(6,"0")), other = /^候補(?:番号)?(.+)$/u.exec(id)?.[1];
    if (other) { same.set(key,other); continue; }
    if (id && id!=="新規" && !/^\d{6}$/u.test(id)) throw new Error("候補番号"+key+"の選手IDは、6桁の数字・「新規」・「候補12」のどれかにしてください");
    people.set(key,{key,name,gender:GENDERS[gender],number:id==="新規" ? "" : id,namesake:id==="新規",entries:[]});
  }
  if (!people.size) throw new Error("「登録」に○が付いた人がいません");
  for (const [key,other] of same) if (!people.has(other)) throw new Error("候補番号"+key+"が指す候補"+other+"の行にも、○を付けてください");
  for (const {key:row,slot,role,...entry} of table(workbook,"出場枠",ENTRIES)) {
    const key = same.get(row) || row;
    if (!people.has(key)) continue;
    const index = {本人:0,相方:1}[role];
    if (index===undefined || !/^\d+$/u.test(slot)) throw new Error("「出場枠」のシートで、候補番号"+row+"の出場枠と出場位置を確認してください");
    people.get(key).entries.push({...entry,slot:Number(slot),index});
  }
  return [...people.values()];
}

/**
 * 一覧の人ごとに、今の台帳で照合できる枠を選ぶ。決められない人と枠は理由を付けて held に分け、登録が済んだ人は人数だけを返す。
 * nameError: 新しい人の氏名に問題があれば理由を返す。savedIds: 枠の人について、登録済みの試合に入っているIDの一覧を返す。
 */
function planPeopleList({people,slots,tournaments,players,nameError,savedIds}) {
  const cups = new Map(tournaments.map(t=>[t.id,t])), place = (...at)=>JSON.stringify(at);
  const at = new Map(slots.map(s=>[place(s.tournament_id,s.event,s.slot),s])), taken = new Set();
  const byId = new Map(players.map(p=>[p.id,p])), byNumber = new Map(), known = new Map(), listed = new Map();
  // 統合した選手の古いIDや氏名は、統合先の選手とみなす。
  const live = id=>{ for (let i=0;i<10 && byId.get(id)?.merged_into;i++) id=byId.get(id).merged_into; return id; };
  const namesOf = p=>{
    let names = [];
    try { names = JSON.parse(p.name_aliases || "[]"); } catch { /* 読めない別名は使わない */ }
    return [p.name,...names].map(nameKey);
  };
  for (const p of players) {
    const player = byId.get(live(p.id));
    byNumber.set(p.player_no,player);
    for (const name of namesOf(p)) known.set(name,player);
  }
  for (const s of slots) if (s.disposition!=="absent") for (const id of [s.player_id,s.partner_player_id])
    if (id) taken.add(place(s.tournament_id,s.event,live(id)));
  const count = (map,k)=>map.set(k,(map.get(k) || 0)+1), claims = new Map(), spot = e=>place(e.tid,e.event,e.slot,e.index);
  for (const p of people) { count(listed,nameKey(p.name)); for (const e of p.entries) count(claims,spot(e)); }

  const linked = e=>{
    const s = at.get(place(e.tid,e.event,e.slot));
    return s && s.disposition!=="absent" && live(s[(e.index ? "partner_" : "")+"player_id"]);
  };

  const plan = [], held = [];
  let done = 0;
  for (const p of people) {
    const player = p.number ? byNumber.get(p.number) : null, same = known.get(nameKey(p.name));
    const [id,...others] = new Set(p.entries.map(linked));
    if (id && !others.length && !p.namesake && (p.number ? id===player?.id : namesOf(byId.get(id)).includes(nameKey(p.name)))) { done++; continue; }
    const sexes = new Set([p.gender || player?.gender || "",...p.entries.map(e=>eventSex(e.event))].filter(Boolean));
    const reason = !p.entries.length ? "出場枠が一覧にありません" : p.number && !player ? "選手ID "+p.number+" の選手が見つかりません" :
      sexes.size>1 ? "種目と性別が合いません" : player ? "" :
      nameError(p.name) || (p.namesake ? "" :
        same ? "選手DBに同じ氏名の選手がいます（ID "+same.player_no+"）。一覧の選手IDに、同じ人ならこの番号、別人なら「新規」と入れてください" :
        listed.get(nameKey(p.name))>1 ? "一覧に同じ氏名の人が2人以上います。一覧の選手IDに、同じ人なら片方に「候補」と相手の候補番号、別人なら両方に「新規」と入れてください" : "");
    if (reason) { held.push({key:p.key,name:p.name,entries:p.entries.length,reason}); continue; }
    const links = [], left = new Map();
    for (const e of p.entries) {
      const s = at.get(place(e.tid,e.event,e.slot)), cup = cups.get(e.tid), prefix = e.index ? "partner_" : "";
      const before = s?.[prefix+"player_id"] ?? null, own = place(e.tid,e.event,player?.id || "一覧 "+p.key);
      if (player && live(before)===player.id) continue;
      const why = !cup || !s || s.disposition==="absent" || squeeze(s[prefix+"name"])!==squeeze(e.name) ||
          squeeze(s["verified_"+prefix+"team"] || s[prefix+"team"])!==squeeze(e.team) ? "原本の枠が一覧と違います" :
        /団体|リーグ|総当たり/u.test(e.event) ? "団体戦・リーグ戦は対象外です" : cup.public_view_enabled===1 ? "公開中の大会です" : before ? "ID "+byId.get(live(before)).player_no+" の選手と照合済みです" :
        claims.get(spot(e))>1 ? "一覧のほかの人と同じ枠です" : taken.has(own) ? "同じ種目の別の枠と重なります" :
        savedIds(s,e.index).some(id=>id!==player?.id) ? "登録済みの試合と一緒に確認が必要です" : "";
      if (why) count(left,why);
      else {
        taken.add(own);
        links.push({tid:e.tid,title:cup.name,day:String(cup.date || "").slice(0,10),event:e.event,slot:e.slot,index:e.index,
          name:s[prefix+"name"],team:s["verified_"+prefix+"team"] || s[prefix+"team"] || "",before});
      }
    }
    for (const [why,entries] of left) held.push({key:p.key,name:p.name,entries,reason:why});
    if (links.length) plan.push({key:p.key,id:player?.id || null,number:player?.player_no || "",name:player?.name || p.name,listed:p.name,
      current:player?.team || "",gender:[...sexes][0] || "",links:links.sort((a,b)=>a.day.localeCompare(b.day))});
  }
  return {people:plan,held,done};
}

/** 当時の所属を開催日ごとにまとめる。同じ日の書き方の違いは、長い書き方にそろえる。 */
function teamsByDay(links) {
  const found = [];
  for (const {day,team,title} of links) {
    if (!day || !team) continue;
    const parts = teamParts(team,title), same = found.find(f=>f.day===day && (f.team===team || sameTeam(f.parts,parts)));
    if (!same) found.push({day,team,parts});
    else if (team.length>same.team.length) Object.assign(same,{team,parts});
  }
  return found.map(({day,team})=>({day,team}));
}

module.exports = { readPeopleList, planPeopleList, teamsByDay };
