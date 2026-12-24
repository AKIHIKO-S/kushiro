"use strict";

// 過去資料専用。部分一致にすると「北」が「北陽」や「北見」にも当たってしまう。
const compact = s => String(s || "").replace(/\s+/gu,"");
const aliases = new Map();
function school(full, stems, suffixes) {
  for (const stem of stems) for (const suffix of suffixes) aliases.set(stem+suffix,full);
}
for (const stem of ["共栄","北","幣舞","景雲","富原","鳥取","茶内","桜が丘","春採"]) {
  const stems=stem==="桜が丘" ? [stem,"桜ヶ丘","桜ケ丘"] : [stem];
  school(stem+"中学校",stems,["","中","中学","中学校"]);
}
for (const stem of ["江南","湖陵","東","北陽","明輝"]) {
  const city="釧路"+stem;
  school((["江南","北陽"].includes(stem)?stem:city)+"高校",[stem,city],["","高","高校","高等学校"]);
}

school("標茶中学校",["標茶"],["中","中学","中学校"]);
school("標茶高校",["標茶"],["高","高校","高等学校"]);
for (const stem of ["釧路工業","釧路商業","帯広南商業"]) school(stem+"高校",[stem],["","高","高校","高等学校"]);

function schoolName(raw,scope="") {
  const value=compact(raw).normalize("NFKC");
  // 市町村名は、明示された学校名のときだけ取り除く。
  const key=value.replace(/^釧路市立(?=.+(?:中学校|高校|高等学校)$)/u,"")
    .replace(/^釧路町立(?=富原中学校$)|^浜中町立(?=茶内中学校$)|^北海道(?=釧路.+(?:高校|高等学校)$)/u,"");
  if (/^(標茶|根室|別海)$/u.test(key)) {
    const middle=/中学|中体連/u.test(scope), high=/高校|高等学校|高体連/u.test(scope);
    if (middle && !high && key==="標茶") return key+"中学校";
    if (high && !middle) return key+"高校";
  }
  return aliases.get(key) || "";
}
function teamKey(raw) {
  const key=compact(raw);
  if (!key || /[／/]|^(?:所属)?(?:不明|未記載|未定|個人|無所属|なし|確認中|要確認|[-ー―?？]+)(?:$|[（(])/u.test(key)) return "";
  return schoolName(key) || key;
}
function validDay(date) {
  return /^\d{4}-\d{2}-\d{2}$/u.test(date);
}

// 別種目で本人を照合済みなら、その大会の原本に載っている所属を本人ごとに参照する。
// 氏名が欠けた枠や相方の所属が空の枠から、ペアのもう一人の情報は引き継がない。
function rosterEvidence(slots) {
  const byId=new Map();
  for(const s of slots) {
    if(s.disposition==="absent" || /団体|リーグ|総当たり/u.test(s.event)) continue;
    for (const prefix of ["","partner_"]) {
      const id=s[prefix+"player_id"], name=s[prefix+"name"], team=s[prefix+"team"];
      if (!id || !name || !teamKey(team)) continue;
      if (!byId.has(id)) byId.set(id,[]);
      byId.get(id).push({name,team,event:s.event});
    }
  }
  return byId;
}

// 起算日が空欄の現所属を、実際に期間の分かる過去所属より上位には置かない。
function affiliationMatch(person, source, day, history, event="", title="", records=[]) {
  const scope=/中学|中体連|高校|高等学校|高体連|小学/u.test(event) ? event : title;
  const school=schoolName(source,scope), key=school || teamKey(source);
  if (!key || !validDay(day)) return null;
  if (school) {
    const middle=/中学|中体連/u.test(scope), high=/高校|高等学校|高体連/u.test(scope);
    if ((middle && !high && school.endsWith("高校")) || (high && !middle && school.endsWith("中学校")) ||
        (!middle && !high && /小学生|小学校/u.test(scope))) return null;
  }
  const matches=history.filter(a=>teamKey(a.team)===key);
  const active=matches.filter(a=>(!a.start_date || a.start_date<=day) && (!a.end_date || day<a.end_date));
  const dated=active.find(a=>a.start_date || a.end_date);
  const other=records.find(r=>r.event!==event && fullNameMatch(r.name,person.name) && teamKey(r.team)===key);
  const found=dated || active[0] || (!matches.length && (other || (teamKey(person.team)===key && person)));
  if (!found) return null;
  const conflict=!dated && history.some(a=>(a.start_date || a.end_date) &&
    (!a.start_date || a.start_date<=day) && (!a.end_date || day<a.end_date) && teamKey(a.team)!==key);
  // 原本とDBがともに略称だけなら学校名の裏付けがない。
  const weak=!!school && !/(中学|高校|高等学校)/u.test(found.team) && !/(中学|高校|高等学校)/u.test(source);
  const wrongSex=!/混合|ミックス/u.test(event) &&
    ((/男子/u.test(event) && person.gender==="female") || (/女子/u.test(event) && person.gender==="male"));
  return {rank:dated?2:other?3:1,team:school || found.team,eligible:!conflict && !weak && !wrongSex};
}

// 2文字だけの原本は姓だけの可能性がある。姓と名が空白で区切られた場合は各1文字でも氏名として扱う。
function hasFullNameParts(raw) {
  const text = String(raw || "").trim();
  return [...compact(text)].length >= 3 || /^\S\s+\S$/u.test(text);
}

function fullNameMatch(raw, name) {
  const key=compact(raw);
  return key===compact(name) && hasFullNameParts(raw) &&
    !/[0-9０-９・／/（）()]|氏名要確認|名無し|不明|未定|欠場|棄権|希望者|BYE/iu.test(key);
}
module.exports={schoolName,teamKey,affiliationMatch,hasFullNameParts,fullNameMatch,rosterEvidence};
