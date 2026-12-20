"use strict";
// 既存の架空大会のテストでだけ使う定型データ。誤転記の試験は独立の固定原本を用いる。
module.exports=function fixture(event,matches) {
  const last=Math.max(...matches.map(m=>m.bracket_round));
  return {event,rows:matches.map(m=>{
    const r=m.bracket_round,k=m.bracket_pos+1;
    const inputs=[1,2].map(s=>{
      const key="player"+s+"_";
      const side=m[key+"bracket_side"],no=m[key+"bracket_number"];
      return no?{no:(side==="L"?"左":side==="R"?"右":"")+no,name:m[key+"name"],team:m[key+"team"]}:
        (r-1)+"-"+(k*2-2+s)+"勝者";
    });
    return {code:r+"-"+k,round:m.round,inputs,next:r===last?"決勝終了":(r+1)+"-"+Math.ceil(k/2)+"枠"+(k%2?1:2)};
  })};
};
