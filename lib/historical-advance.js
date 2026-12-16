"use strict";
// 過去大会の原本メモと後の回戦の組み合わせから、勝ち上がった枠と試合の種別を読む。
// 選手IDの有無には左右されない。勝者や対戦相手への疑いが書かれたメモは確定させず、運営の確認に回す。

const plain = source => String(source || "").normalize("NFKC")
  .replace(/\b(?:SHA-?(?:256)?\s*[:=]?\s*)?[0-9a-f]{16,64}\b/giu," ")
  .replace(/[^\s。/]*\.pdf/giu," ")
  // 一覧の冒頭に付いた他の枠の取消は、この対戦の棄権ではない。
  .replace(/\(原本取消枠[^)]*\)/gu," ")
  // 予選の番号などの補足と、枠の記号と番号の併記をそろえる。
  .replace(/\((?:原本|予選)番号\s*\d+\)/gu,"")
  .replace(/枠\s*[A-Z]\/枠/gu,"枠");

// メモを書いた時期によって表現が違う。枠番号は必ず対戦する2枠と照合してから使う。
const WINNER = [
  /勝者\s*(?:は|の)?\s*(?:原本)?\s*枠?\s*(?:メモ\s*=|は|が|:)?\s*(?:原本)?\s*枠?\s*(\d+)/gu,
  /枠\s*(\d+)\s*側?\s*(?:が|の)\s*(?:勝ち上が|勝利|進出|勝ち)/gu,
  /枠\s*(\d+)\s*側の赤(?:い)?(?:縦|横)?線が(?:次の枝へ|勝ち上が)/gu,
  /(?:勝ち上がり|進出)(?:線)?は\s*(?:原本)?枠\s*(\d+)/gu,
  /勝ち上がり線[^。]{0,12}?枠\s*(\d+)\s*側?(?:から|へ|が)/gu,
  /赤線[^。]{0,14}?枠\s*(\d+)\s*側/gu,
  /赤線進出枠\s*(\d+)/gu,
  /不戦勝(?:者)?(?:枠は|は枠)\s*(\d+)/gu,
];
const PAIR = [
  /枠\s*(\d+)\s*(?:対|vs|-|・|と)\s*(?:原本)?\s*枠?\s*(\d+)/u,
  /(?<!\d)(\d+)\s*対\s*(\d+)/u,
];
// 決勝トーナメントの枠は、番号ではなく「A1」「E組1位」の記号で書かれることがある。
const LABEL = "((?:[A-Z]組?\\d*位?)|決勝[左右])";
// 「A・B右の決勝」のような見出しより、「A組1位対B組1位」の対戦の記載を優先する。
const LABEL_PAIR = ["対","・"].map(mark=>new RegExp(`${LABEL}\\s*${mark}\\s*(?:原本)?\\s*枠?\\s*${LABEL}`,"u"));
const LABEL_WINNER = [
  new RegExp(`勝者\\s*枠?\\s*${LABEL}`,"gu"),
  new RegExp(`${LABEL}\\s*が\\s*(?:進出|勝利)`,"gu"),
  new RegExp(`赤い?(?:(?:勝ち上がり|進出)線|線)は\\s*${LABEL}`,"gu"),
];
// 「通常試合か不戦かは要確認」は種別とゲーム数の保留で、勝ち上がりへの疑いではない。
const DOUBT = new RegExp([
  "矛盾","仮表示","候補であり","特定できず","つながっていない","打消し","対戦成立","対戦票",
  "黒い(?:追記|加筆)","一方(?:で|、|,)","元の対戦結果か","再登録時は原本の確認",
  "(?:勝者|勝敗|相手|進出|枠\\s*[\\d/]+)(?:側)?の?(?:最終)?判読が必要",
  "(?:勝者|勝敗|相手|相手方|進出者)(?:および実施区分)?(?:は|を|が)?(?:要確認|未確定|保留|確定しない|未判読|不明)",
  "勝ち上がり(?:枠)?(?:を照合する|は要確認|は保留)",
].join("|"),"u");
const WITHDRAWN = /棄権|キケン|欠場|不戦[勝敗]|不戦扱い|抹消|取(?:り)?消|失格|氏名[^。]{0,6}横線|(?<![ァ-ヶー])キ(?![ァ-ヶー])/u;
// 否定の文と、相手ではない別の枠の取消を説明した文は、この対戦の棄権ではない。
const NOT_WITHDRAWN = /(?:表記|記号|印|記載|表示)(?:は|が)?(?:見当たらない|確認できない|なし|ない)|不戦扱いにしない|加えていない|登録対象外|数えていない|対戦なし/u;
const KIND_PENDING = /(?:通常|不戦|ゲーム数|セット数|スコア|実施|種別|区分)[^。]*(?:要確認|未確認|未確定|確認待ち|保留|未採録|確定できない|記載なし|を?確認$)/u;

const found = (rules,text) => [...new Set(rules.flatMap(rule=>[...text.matchAll(rule)].map(m=>m[1])))];

// 台帳と原本で枠番号が違うメモは、対戦の並び順で対応させる。
function localSlot(number,pair,printed) {
  if (!printed || printed.every(n=>pair.includes(n))) return pair.includes(number) ? number : null;
  const at=printed.indexOf(number);
  if (printed[0]!==printed[1] && at>=0) return pair[at];
  return pair.includes(number) ? number : null;
}

function labelWinners(text,pair) {
  const printed=LABEL_PAIR.map(rule=>text.match(rule)).find(Boolean);
  if (!printed || printed[1]===printed[2]) return [];
  return found(LABEL_WINNER,text).map(label=>pair[[printed[1],printed[2]].indexOf(label)]).filter(Boolean);
}

function readNote(source,pair) {
  const text=plain(source);
  if (DOUBT.test(text)) return {winner:null,walkover:false,doubt:true};
  const printed=PAIR.map(rule=>text.match(rule)).filter(Boolean).map(m=>[Number(m[1]),Number(m[2])])[0];
  const numbered=found(WINNER,text).map(n=>localSlot(Number(n),pair,printed)).filter(Boolean);
  const winners=[...new Set(numbered.length ? numbered : labelWinners(text,pair))];
  if (winners.length>1) return {winner:null,walkover:false,doubt:true};
  const winner=winners[0] ?? null;
  let walkover=false;
  for (const clause of text.split(/[。;\n/]/u)) {
    if (!WITHDRAWN.test(clause) || NOT_WITHDRAWN.test(clause) || KIND_PENDING.test(clause)) continue;
    const marked=/敗者|相手|不戦勝/u.test(clause) ? null :
      [...clause.matchAll(/枠\s*(\d+)/gu)].map(m=>localSlot(Number(m[1]),pair,printed)).find(Boolean) ?? null;
    // 棄権の印が勝者側にあるなら、勝ち上がり線か印のどちらかを読み違えている。
    if (marked && marked===winner) return {winner:null,walkover:false,doubt:true};
    walkover=true;
  }
  return {winner,walkover,doubt:false};
}

/**
 * 勝ち上がりを決める。
 * later: 後の回戦に出ている枠。absent: 欠場・取消と判定した枠。
 * 戻り値の slot が null のときは hold に理由が入る。
 */
function decideAdvance({source,pair,later=[],absent=[]}) {
  const none=hold=>({slot:null,kind:null,basis:"",hold});
  const note=readNote(source,pair);
  if (note.doubt) return none("原本メモに確認が必要な記載があります");
  const ahead=pair.filter(slot=>later.includes(slot));
  if (ahead.length===2) return none("両方の枠が後の回戦に出ています");
  if (note.winner && ahead.length && ahead[0]!==note.winner) return none("原本メモの勝者と、後の回戦に出ている枠が違います");
  const slot=note.winner ?? ahead[0] ?? null;
  if (!slot) return none("原本メモに勝者の記載がありません");
  if (absent.includes(slot)) return none("勝者が欠場・取消の枠です");
  const loser=pair.find(n=>n!==slot);
  return {slot,kind:note.walkover || absent.includes(loser) ? "walkover" : "played",
    basis:note.winner ? ahead.length ? "原本メモと後の回戦" : "原本メモ" : "後の回戦",hold:""};
}

/**
 * 種目内の対戦を見渡し、1試合ずつ勝ち上がりを決める関数を返す。
 * rank: 回戦の順番。reached: 登録済みの対戦で枠が最後に登場した回戦。voided: 運営が取り消した対戦か。
 * played: 同じ回戦で、その枠の試合が登録済みか。
 */
function advancementOf(candidates,{rank,reached=new Map(),voided=()=>false,played=()=>false}) {
  // 登録前の対戦も含めて、枠が登場する最後の回戦と、同じ回戦に並ぶ数を数える。
  const last=new Map(reached), sameRound=new Map();
  for (const c of candidates) for (const slot of [c.slot_a,c.slot_b]) {
    const key=c.round+":"+slot;
    last.set(slot,Math.max(last.get(slot) ?? -1,rank(c.round) ?? -1));
    sameRound.set(key,(sameRound.get(key) || 0)+1);
  }
  const hold=reason=>({slot:null,kind:null,basis:"",hold:reason});
  return (c,absent=[])=>{
    const pair=[c.slot_a,c.slot_b];
    if (voided(c)) return hold("一度取り消した対戦です");
    // 対戦相手を訂正して登録したあとに、古い組み合わせの行だけが残ることがある。
    if (pair.some(slot=>played(c.round,slot))) return hold("この回戦は、別の相手との試合で登録済みです");
    if (pair.some(slot=>sameRound.get(c.round+":"+slot)>1)) return hold("同じ回戦に同じ枠の対戦が複数あります");
    return decideAdvance({source:c.source,pair,later:pair.filter(slot=>last.get(slot)>rank(c.round)),absent});
  };
}

module.exports={advancementOf,decideAdvance,readNote};
