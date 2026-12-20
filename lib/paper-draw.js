"use strict";
// 取込用の試合配列と別に、原本から読んだ各対戦を比較する。
// 勝者枠は選手名でなく進出元で表し、当日の勝敗が入っても同じ値になる。
const {createHash}=require("node:crypto");
const clean=s=>typeof s==="string"?s.normalize("NFKC").replace(/\s/g,""):"";
const code=(r,p)=>r+"-"+(p+1);
const destination=(r,p,last)=>r===last?"決勝終了":code(r+1,p>>1)+"枠"+(p%2+1);
function seat(no,name,team,side) {
  return {no:(side==="L"?"左":side==="R"?"右":"")+no,name,team};
}
function fingerprint(event,row) {
  const inputs=row.inputs.map(x=>typeof x==="string"?x:[String(x.no),clean(x.name),clean(x.team)]);
  return createHash("sha256").update(JSON.stringify([event,row.code,row.round,inputs,row.next])).digest("hex");
}
function read(ref,event) {
  if (!ref || ref.event!==event || !Array.isArray(ref.rows) || !ref.rows.length)
    return {error:"この種目の原本を別に読み取った照合表が必要です"};
  const hashes={};
  for(const row of ref.rows) {
    if (typeof row?.code!=="string" || !/^[1-9]\d*-[1-9]\d*$/.test(row.code) || hashes[row.code] ||
      !clean(row.round) || !clean(row.next) || !Array.isArray(row.inputs) || row.inputs.length!==2 ||
      row.inputs.some(x=>typeof x==="string" ? !/^(BYE|[1-9]\d*-[1-9]\d*勝者)$/.test(x) :
        !x || !(Number.isSafeInteger(x.no) || typeof x.no==="string") ||
        !/^[左右]?[1-9]\d*$/.test(String(x.no)) || !clean(x.name) || typeof x.team!=="string"))
      return {error:"原本照合表の対戦位置・回戦・両枠・進出先を確認してください"};
    hashes[row.code]={digest:fingerprint(event,row),sides:row.inputs.map(x=>/^[左右]/.test(x.no))};
  }
  return {hashes};
}
function compare(data,draw) {
  const ref=read(data.paper_draw,data.event);
  if (ref.error) return ref;
  const byCode=new Map(data.matches.map(m=>[code(m.bracket_round,m.bracket_pos),m]));
  for(const row of draw.rows) {
    const m=byCode.get(row.code);
    const inputs=row.inputs.map((label,i)=>{
      if (label==="BYE" || label.endsWith("勝者")) return label;
      const k="player"+(i+1)+"_";
      return seat(m[k+"bracket_number"],m[k+"name"],m[k+"team"]||"",m[k+"bracket_side"]);
    });
    if (fingerprint(data.event,{...row,inputs})!==ref.hashes[row.code]?.digest)
      return {error:row.code+" の回戦・出場枠・進出先が別読取の原本と一致しません"};
  }
  if(Object.keys(ref.hashes).length!==draw.rows.length) return {error:"原本照合表と試合数が一致しません"};
  return ref;
}
module.exports={code,destination,seat,fingerprint,compare};
