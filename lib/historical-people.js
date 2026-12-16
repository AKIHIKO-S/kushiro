"use strict";
// 過去大会の出場枠を、選手DBの本人とまとめて照合する。
// 同じ氏名の選手が選手DBに1人だけで、ほかの大会に同じ所属で出ている枠を本人とみる。
// 進学で学校が変わったとみられる枠は根拠が弱いので、step を付けて分け、運営が選んだときだけ照合する。
// 性別・学年の時期・同じ大会での所属に食い違いがあれば決めず、理由を付けて運営に回す。
const { schoolName, fullNameMatch } = require("./historical-affiliation");
const { foldNameVariants } = require("./name-variants");

const REGION = "釧路|根室|釧根|十勝|帯広|北見|網走|名寄|札幌|旭川|函館|苫小牧|千歳|室蘭|小樽";
const SHORT = "釧|根|十|北|網|札|旭|函|苫|名";
const TOWN = "標茶|別海|中標津|標津|浜中|厚岸|白糠|弟子屈|鶴居|阿寒|音別|羅臼|音更|芽室|幕別|札内|池田|本別|足寄|士幌|清水|新得|広尾|大樹|美幌|斜里|清里|遠軽|紋別|留辺蘂|江別|石狩|恵庭|北広島|伊達|浦河|日高|新ひだか|士別|稚内";
const PLACE = new RegExp(`^(?:${REGION}|${TOWN}|北海道|道東)$`,"u");
const CITY = new RegExp(`^(?:${REGION}|北海道|道東)$`,"u");
const FORMAL_SCHOOL = /(?:小学校|中学校|高校|高専)$/u;

// 全角半角・大文字小文字・小さいかな・中点や長音の有無は、同じ名前の書き方の違いとして扱う。
const plain = raw => String(raw || "").normalize("NFKC").toLowerCase().replace(/\s+/gu,"")
  .replace(/俱/gu,"倶").replace(/ヶ/gu,"ケ").replace(/[·･]/gu,"・").replace(/^□/u,"");
const kana = s => s.replace(/[ぁ-ゖ]/gu,c=>String.fromCharCode(c.charCodeAt(0)+96))
  .replace(/[ァィゥェォッャュョ]/gu,c=>String.fromCharCode(c.charCodeAt(0)+1)).replace(/[-‐−–—ー.．・'’"”]/gu,"");

// 「十・」「根室支部・」のような所属地域の前置きを外す。外した地域は、同名の学校を見分けるために返す。
function splitRegion(value) {
  const m=value.match(new RegExp(`^(${REGION}|${SHORT})(?:支部)?・(.+)$|^(${REGION})支部(.+)$`,"u"));
  return m ? {region:m[1] || m[3],name:m[2] || m[4]} : {region:"",name:value};
}
const isLocal = region => !region || /^[釧根]/u.test(region);
function schoolKey(value,region) {
  let s=value.replace(/^.{1,5}?[市町村]立(?=.+(?:中学校?|中|高校|高|高等学校|小学校?)$)/u,"").replace(/^北海道(?=.+(?:高校|高等学校)$)/u,"");
  if (/(?:工業高等専門学校|高専)$/u.test(s)) return s.replace(/(?:工業高等専門学校|高専)$/u,"高専");
  s=s.replace(/高等学校$/u,"高校").replace(/(?<=.)高$/u,"高校").replace(/(?<=.)(?:中学|中)$/u,m=>/^浜中$/u.test(s) ? m : "中学校").replace(/(?<=.)(?:小学|小)$/u,"小学校");
  if (!FORMAL_SCHOOL.test(s)) return "";
  // 釧路の大会では、市内の学校は「釧路」を付けても付けなくても書かれる。ほかの地域の同名校とは分ける。
  if (!isLocal(region)) {
    if (schoolName(s) || /^(?:商業|工業|北|東|西|南|北斗|中央|光洋|第.)(?:高校|中学校)$/u.test(s)) return region+s;
  } else if (/^(?:商業|工業)高校$/u.test(s)) return "釧路"+s;
  else if (schoolName(s)) return schoolName(s);
  else if (/^釧路.+中学校$/u.test(s) && schoolName(s.slice(2))) return schoolName(s.slice(2));
  return s.replace(/^十勝(?=帯広)/u,"").replace(/^帯広南商高校$/u,"帯広南商業高校");
}
function clubParts(value) {
  let s=value.replace(/[（(].*?[）)]/gu,"");
  if (/教育?大/u.test(s) && !/附属/u.test(s) && !/(?:札幌|旭川|函館|岩見沢)/u.test(s)) return {base:"教育大釧路",kind:"大学"};
  if (/^(?:釧路)?公立大学?$/u.test(s)) return {base:"釧路公立大",kind:"大学"};
  if (/大学$|大$/u.test(s)) return {base:s.replace(/大学$/u,"大"),kind:"大学"};
  if (s==="市役所") return {base:"釧路市役所",kind:"職場"};
  if (/市役所$/u.test(s)) return {base:s,kind:"職場"};
  const kind=/少年団$|卓少$|少$/u.test(s) ? "少年団" : /協会$|連盟$|卓協$|卓連$/u.test(s) ? "協会" : /クラブ$|倶楽部$|スクール$|ttc$/u.test(s) ? "クラブ" : "";
  s=s.replace(/(?:町|市|村)?(?:卓球)?(?:スポーツ)?少年団$|(?:町|市|村)?(?:卓少|少)$|(?:町|市|村)?(?:卓球)?(?:協会|連盟)$|(?:町|市|村)?(?:卓協|卓連)$|(?:卓球)?(?:クラブ|倶楽部|スクール|同好会|愛好会)$|ttc$|卓球部?$/u,"") || s;
  s=s.replace(/^(?:team|チーム)(?=.{2,})|チーム$/u,"") || s;
  return {base:kana(s) || s,kind};
}
const oneOff = (a,b) => {
  if (Math.abs(a.length-b.length)>1) return false;
  let i=0;while (i<a.length && a[i]===b[i]) i++;
  const x=a.slice(i), y=b.slice(i);
  return x.slice(1)===y.slice(1) || x.slice(1)===y || x===y.slice(1);
};

/** 所属の書き方をならす。school は学校名、base は学校以外の名前。分からない所属は null。 */
function teamParts(raw,scope="") {
  const value=plain(raw);
  if (!value || /[/／]|^(?:所属)?(?:不明|不詳|未記載|未定|無所属|なし|確認中|要確認|判読保留|所属判読保留)|個人[）)]?$|^[-?]+$/u.test(value)) return null;
  const {region,name}=splitRegion(value);
  const known=schoolName(name,scope);
  const school=(isLocal(region) || /^帯広/u.test(known)) && known || schoolKey(name,region);
  if (school) return {school,base:school.replace(FORMAL_SCHOOL,""),kind:"学校",region};
  const club=clubParts(name);
  return {school:"",...club,region,town:PLACE.test(club.base)};
}

/** 同じ所属とみなせるか。学校は学校名の一致だけ、地名だけの名前は団体の種類まで同じときだけ認める。 */
function sameTeam(a,b) {
  if (!a || !b) return false;
  if (a.school || b.school) return a.school===b.school;
  if (a.town || b.town) return a.base===b.base && a.kind===b.kind && !(CITY.test(a.base) && !a.kind);
  if (a.base===b.base) return true;
  const strip=s=>s.replace(new RegExp(`^(?:${REGION})市?(?=.{3,})`,"u"),"");
  const x=strip(a.base), y=strip(b.base), [short,long]=x.length<=y.length ? [x,y] : [y,x];
  if (a.kind==="大学" || b.kind==="大学" || a.kind==="職場" || b.kind==="職場") return x===y;
  return short.length>=3 && long.includes(short) || short.length>=5 && oneOff(short,long);
}

/** 2つの記録を同じ所属の根拠にできる日数。所属が違えば -1。 */
function reach(a,b) {
  if (sameTeam(a,b)) return a.school ? 1100 : a.town && !a.kind ? 400 : Infinity;
  if (!a || !b || !a.school===!b.school) return -1;
  // 「標茶」「昆布森」のように学校の種類を省いた書き方は、在籍が重なる近い時期だけ認める。
  const [s,c]=a.school ? [a,b] : [b,a];
  return !c.kind && c.base===kana(s.base) && !CITY.test(c.base) ? 400 : -1;
}

const fiscal = day => Number(day.slice(0,4))-Number(Number(day.slice(5,7))<4);
// 学校の種類と大会日から、生まれた年度の範囲が決まる。
function birthYears(team,day) {
  const y=fiscal(day), s=team?.school || "";
  return /小学校$/u.test(s) ? [y-12,y-7] : /中学校$/u.test(s) ? [y-15,y-13] : /高校$/u.test(s) ? [y-18,y-16] : /高専$/u.test(s) ? [y-20,y-16] : null;
}
const grade = team => /小学校$|中学校$/u.exec(team?.school || "")?.[0] || (/高校$|高専$/u.test(team?.school || "") ? "高校" : "");
const eventSex = event => /混合|ミックス/u.test(event) ? "" :
  /女子/u.test(event) ? (/男子/u.test(event) ? "" : "female") : /男子/u.test(event) ? "male" : "";
const eventScope = (event,title) => /中学|中体連|高校|高体連|小学/u.test(event) ? event : title;
const aliases = p => {
  try { return JSON.parse(p.name_aliases || "[]").filter(name=>typeof name==="string" && name); } catch { return []; }
};
const days = (a,b) => Math.round((Date.parse(a)-Date.parse(b))/864e5);

/**
 * slots: 出場枠。tournaments: 大会。players: 選手（統合済みを含む）。records: 選手ごとの大会所属の記録。
 * savedIds: 出場枠の人について、登録済みの試合に入っているID（未照合なら null）の一覧を返す。
 */
function planPeople({slots,tournaments,players,records,savedIds=()=>[]}) {
  const cups=new Map(tournaments.map(t=>[t.id,{...t,day:String(t.date || "").slice(0,10)}]));
  const key=name=>foldNameVariants(plain(name));
  const active=new Map(players.filter(p=>!p.merged_into).map(p=>[p.id,p])), survivor=new Map(players.map(p=>[p.id,p.merged_into]));
  const current=id=>{for(let i=0;i<10 && survivor.get(id);i++)id=survivor.get(id);return id;};
  const named=new Map(), history=new Map(), sexes=new Map(), used=new Map();
  const put=(map,k,v)=>{if(!map.has(k))map.set(k,new Set());map.get(k).add(v);};
  for (const p of active.values()) for (const name of [p.name,...aliases(p)]) put(named,key(name),p.id);
  const seen=(id,r)=>{if(!history.has(id))history.set(id,[]);history.get(id).push(r);};
  for (const r of records) {
    const team=active.has(r.player_id) && teamParts(r.team,eventScope(r.event,r.tournament_name));
    if (team) seen(r.player_id,{day:r.day,cup:r.tournament_id,title:r.tournament_name,raw:r.team,team});
    if (active.has(r.player_id) && eventSex(r.event)) put(sexes,r.player_id,eventSex(r.event));
  }
  const people=[];
  for (const s of slots) {
    const cup=cups.get(s.tournament_id);
    if (!cup || s.disposition==="absent" || /団体|リーグ|総当たり/u.test(s.event)) continue;
    for (const [index,prefix] of ["","partner_"].entries()) {
      const name=s[prefix+"name"], before=s[prefix+"player_id"], id=current(before);
      if (!name) continue;
      // 原本の書き間違いも、一度本人と照合されていれば、その人の氏名の書き方として扱う。
      if (active.has(id) && fullNameMatch(name,name)) put(named,key(name),id);
      if (active.has(before)) put(used,s.tournament_id+"\n"+s.event,id);
      else {
        const raw=s["verified_"+prefix+"team"] || s[prefix+"team"] || "";
        people.push({tid:s.tournament_id,event:s.event,slot:s.slot,index,name,raw,cup,team:teamParts(raw,eventScope(s.event,cup.name)),
          before,merged:active.has(id) ? id : null,saved:savedIds(s,index)});
      }
    }
  }
  // step: 当時の学校に記録がなくても、進学で学校の種類が変わったとみられる人まで広げるか。
  function judge(p,step) {
    if (p.cup.public_view_enabled===1) return "公開中の大会です";
    const taken=id=>used.get(p.tid+"\n"+p.event)?.has(id) ? "同じ種目の別の枠で照合済みです" :
      p.saved.some(x=>x!==id) ? "登録済みの試合と一緒に確認が必要です" : "";
    const link=(id,near)=>({...p,id,number:active.get(id).player_no,player:active.get(id).name,current:active.get(id).team || "",
      evidence:near && {day:near.day,title:near.title,team:near.raw,days:near.days}});
    // 選手の統合で本人と確認済みの枠は、統合先のIDへ付け替えるだけ。
    if (p.merged) return taken(p.merged) || link(p.merged,null);
    if (!fullNameMatch(p.name,p.name)) return "原本の氏名が、姓だけか読み取れていません";
    const ids=named.get(key(p.name));
    if (!ids) return "選手DBに同じ氏名の選手がいません";
    if (ids.size>1) return "同じ氏名の選手が2人以上います";
    if (!p.team || !p.cup.day) return "当時の所属が分かりません";
    const id=[...ids][0], player=active.get(id), own=history.get(id) || [];
    const records=own.map(r=>({...r,days:Math.abs(days(p.cup.day,r.day))})).sort((a,b)=>a.days-b.days);
    const born=birthYears(p.team,p.cup.day), years=own.map(r=>birthYears(r.team,r.day)).filter(Boolean);
    const overlaps=born && Math.max(born[0],...years.map(y=>y[0]))<=Math.min(born[1],...years.map(y=>y[1]));
    const near=records.find(r=>r.days<=reach(p.team,r.team)) ||
      (step && overlaps && records.find(r=>grade(r.team) && grade(r.team)!==grade(p.team)));
    if (!near) return "ほかの大会の記録と所属がつながりません";
    const sex=eventSex(p.event), known=sexes.get(id);
    if (sex && (known ? !known.has(sex) : ["male","female"].includes(player.gender) && player.gender!==sex)) return "種目と性別が合いません";
    const here=own.filter(r=>r.cup===p.tid);
    if (here.length && !here.some(r=>reach(p.team,r.team)>=0)) return "同じ大会の別の種目では所属が違います";
    if (born && years.some(y=>y[0]>born[1] || born[0]>y[1])) return "学校と学年の時期が合いません";
    return taken(id) || link(id,near);
  }
  // 新しくつながった大会も次の根拠になるので、増えなくなるまで繰り返す。
  // 進学とみられる人を足してからつながった枠は、すべて step を付けて分けておく。
  const links=[];
  let rest=people;
  for (const step of [false,true]) for (;;) {
    const found=[], held=[], count=new Map(), place=l=>l.tid+"\n"+l.event+"\n"+l.id;
    for (const p of rest) {
      const result=judge(p,step);
      if (typeof result==="string") held.push({...p,reason:result});
      else {found.push({...result,step});count.set(place(result),(count.get(place(result)) || 0)+1);}
    }
    // 1つの種目で同じ人に2つの枠が当たったときは、どちらも決めない。
    const sure=found.filter(l=>count.get(place(l))===1);
    rest=[...held,...found.filter(l=>count.get(place(l))>1).map(l=>({...l,reason:"同じ種目の2つの枠が同じ選手に当たります"}))];
    if (!sure.length) break;
    for (const l of sure) {
      links.push(l);
      put(used,l.tid+"\n"+l.event,l.id);
      if (eventSex(l.event)) put(sexes,l.id,eventSex(l.event));
      if (l.team) seen(l.id,{day:l.cup.day,cup:l.tid,title:l.cup.name,raw:l.raw,team:l.team});
    }
  }
  return {links,held:rest};
}

module.exports={planPeople,teamParts,sameTeam,reach,birthYears,eventSex};
