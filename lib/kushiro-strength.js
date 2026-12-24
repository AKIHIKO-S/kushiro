"use strict";
const {groupKey}=require("./entry-statistics");
const {suggest}=require("../public/shared/kushiro");

// 同じ比較期間・同じ補正で、旧名簿と今回名簿の違いだけを比べる。
function measure(team,byPlayer) {
  const ids=team.members.map(p=>p.id||null);
  const unique=new Set(ids.filter(Boolean));
  const individual=ids.map(id=>{
    if(!id)return null;
    let wins=0,losses=0;
    for(const {won,other} of byPlayer.get(id)||[]) {
      if(unique.has(other))continue;
      if(won)wins++;else losses++;
    }
    return {wins,losses};
  });
  let wins=0,losses=0,sum=0,active=0;
  for(const id of unique){
    const p=individual[ids.indexOf(id)];
    const n=p.wins+p.losses;
    if(!n)continue;
    active++;
    wins+=p.wins;losses+=p.losses;
    sum+=(p.wins+2)/(n+4);
  }
  const size=ids.length,linked=unique.size,missing=size-linked;
  const sufficient=active>=2 && active*2>=size && wins+losses>=10;
  return {unique,individual,size,linked,missing,wins,losses,active,sufficient,score:active?Math.round(1000*sum/active)/10:null};
}

// 各部の席数を固定し、全体の希望部からのずれを最小化する最小費用割当。
// 同じ費用なら元の掲載部を優先。入力の並びで同点の結果を変えない。
function allocate(rows,seats) {
  const n=seats.length;
  const order=rows.slice().sort((a,b)=>String(a.id)<String(b.id)?-1:String(a.id)>String(b.id)?1:0);
  const vec=()=>Array(n+1).fill(0);
  const u=vec(),v=vec(),assigned=vec(),prev=vec();
  const costs=order.map(r=>seats.map(d=>{
    const wide=r.old && Math.abs(r.old.division-d)>=2;
    const unsupported=wide && !(r.adjust && Math.sign(r.old.division-d)===Math.sign(r.adjust) &&
      Math.abs(d-r.old.division)<=Math.abs(r.target-r.old.division));
    return (unsupported?100000:0)+100*(d-r.target)**2+Math.abs(d-(r.published||r.base));
  }));
  for(let i=1;i<=n;i++){
    assigned[0]=i;
    let j=0;
    const used=vec(),min=vec().fill(Infinity);
    do {
      used[j]=1;
      const k=assigned[j];
      let delta=Infinity,next=0;
      for(let h=1;h<=n;h++)if(!used[h]){
        const cost=costs[k-1][h-1]-u[k]-v[h];
        if(cost<min[h]){ min[h]=cost; prev[h]=j; }
        if(min[h]<delta){ delta=min[h]; next=h; }
      }
      for(let h=0;h<=n;h++){
        if(used[h]){u[assigned[h]]+=delta;v[h]-=delta;}
        else min[h]-=delta;
      }
      j=next;
    }while(assigned[j]);
    do {
      const next=prev[j];
      assigned[j]=assigned[next];j=next;
    }while(j);
  }
  for(let i=1;i<=n;i++)order[assigned[i]-1].at=seats[i-1];
}

function singles(index,date) {
  const since=(parseInt(date)-1)+date.slice(4);
  const matches=index.matches.filter(m=>m.kind==="singles"&&!m.walk&&m.date>=since&&m.date<date&&m.date<=index.day&&
    !m.w.pair&&!m.l.pair&&(!m.w.ids[0]||m.w.ids[0]!==m.l.ids[0]));
  return {since,matches};
}
// 前回の部と順位、選手の戦績、メンバーの入れ替わりを使って戦力を比較し、各部の定員に収まる編成案を返す。
function formation(index,data) {
  if(data.locked || data.matches.length)return {error:"確定済みの編成は変更できません"};
  if(!/^\d{4}-\d{2}-\d{2}$/.test(data.date))return {error:"開催日を設定してください"};
  const plan=data.plans.B;
  const n=data.teams.length;
  const last=plan?.last||data.auto.last;
  if(n<2*last || n>6*last || last>99)return {error:"各部2〜6チームの配置に必要な名簿と部数を確認してください"};
  const published=new Map((plan?.rows||[]).map(r=>[r.id,r.at]));
  const count=Array(last).fill(0);
  for(const t of data.teams) {
    const d=published.get(t.id);
    if(d>0&&d<=last)count[d-1]++;
  }
  const useB=count.every(c=>c>=2&&c<=6)&&count.reduce((a,b)=>a+b,0)===n;
  const seats=count.flatMap((c,i)=>Array(useB?c:Math.floor(n/last)+(i>=last-n%last?1:0)).fill(i+1));
  const {since,matches}=singles(index,data.date);
  const byPlayer=new Map();
  for(const m of matches) {
    const a=m.w.ids[0],b=m.l.ids[0];
    for(const [id,other,won] of [[a,b,true],[b,a,false]]) {
      if(!id)continue;
      if(!byPlayer.has(id))byPlayer.set(id,[]);
      byPlayer.get(id).push({won,other});
    }
  }
  const normalize=teams=>teams.map(t=>({...t,members:t.members.map(p=>({id:index.resolve(p.id),name:p.name}))}));
  const teams=normalize(data.teams), old=normalize(data.previous);
  const frequencies=new Map();
  for(const t of teams)for(const {id} of t.members)if(id)frequencies.set(id,(frequencies.get(id)||0)+1);
  const rows=suggest(teams,old,last).map(t=>{
    const current=measure(t,byPlayer);
    const before=t.old?measure(t.old,byPlayer):null;
    const kept=before?[...current.unique].filter(id=>before.unique.has(id)).length:null;
    const added=before?Math.max(0,current.linked-kept-before.missing):null;
    const absent=before?Math.max(0,before.linked-kept-current.missing):null;
    const duplicate=[...current.unique].some(id=>frequencies.get(id)>1);
    const eligible=current.sufficient&&!duplicate;
    const change=eligible&&before?.sufficient&&(added||absent)?Math.round((current.score-before.score)*10)/10:null;
    const b=published.get(t.id)||0;
    const base=t.proposal||b||t.reference||last;
    const origin=t.proposal?"前回"+t.old.division+"部"+t.old.rank+"位・原則":b?"順位不明・保存B":t.reference?"前回の複数選手の所属":"前回不明・仮置き";
    // 勝率だけで大きく動かさず、交代の裏付けがある場合にのみ構成差を加味する。
    let adjust=0;
    if(eligible){
      const shift=(current.score-50)+Math.max(-10,Math.min(10,(change||0)/2));
      adjust=Math.sign(shift)*(Math.abs(shift)>=20?2:Math.abs(shift)>=10?1:0);
    }
    const target=Math.max(1,Math.min(last,base-adjust));
    delete current.unique;
    if(before){delete before.unique;delete before.individual;}
    return {id:t.id,token:groupKey(t.id),old:t.old?{division:t.old.division,rank:t.old.rank}:null,base,published:b,origin,target,
      adjust:base-target,duplicate,current,before,kept,added,absent,eligible,change};
  });
  allocate(rows,seats);
  for(const r of rows){
    const c=r.current;
    const why=r.duplicate?"ID重複・補正なし":!r.eligible?"戦績不足・補正なし":
      "補正勝率"+c.score+"%"+(r.change!=null?"・構成差"+(r.change>0?"+":"")+r.change+"pt":"");
    r.reason=[r.origin+r.base+"部",c.wins+"勝"+c.losses+"敗、ID"+c.linked+"/"+c.size,
      r.before?"継続確認"+r.kept+"人"+(r.added?"・新加入は最低"+r.added+"人":""):"",why,
      "戦力目安"+r.target+"部",r.at!==r.target?"定員調整で"+r.at+"部":"提案"+r.at+"部"].filter(Boolean).join("。");
  }
  return {last,rows,since,until:data.date,asOf:index.day,revision:data.revision,useB};
}
module.exports={formation,singles};
