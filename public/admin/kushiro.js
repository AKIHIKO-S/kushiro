"use strict";
window.openKushiro = tid => {
  const query=new URLSearchParams({tournament:tid,from:location.hash});
  location.assign("/admin/kushiro.html?"+query);
};

async function leaguePage(root) {
  const params=new URLSearchParams(location.search);
  const tid=params.get("tournament");
  if (!tid) { root.textContent="大会を選んでから編成を開いてください。"; return; }
  const desk=document.getElementById("desk");
  const from=params.get("from");
  desk.href="/admin/"+(from?.startsWith("#")?from:"#desk/"+encodeURIComponent(tid));
  const path = "/api/tournaments/" + encodeURIComponent(tid) + "/kushiro";
  const api = window.TT.api;
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k,v] of Object.entries(attrs)) {
      if (k.startsWith("on")) node.addEventListener(k.slice(2),v);
      else node[k] = v;
    }
    node.append(...children.flat().filter(c => c != null && c !== false));
    return node;
  }
  const box = (...children) => el("div",{className:"kl-row"},
    children.map(child=>typeof child==="string" && child ? el("span",{},child) : child));
  const small = s => el("small",{},s);
  const button = (s,fn,on=false) => el("button",{type:"button",className:on?"active":"",onclick:fn},s);
  function select(options,value,change) {
    const node = el("select",{onchange:e=>change(e.target.value)},options.map(([id,name])=>new Option(name,id)));
    node.value = value;
    return node;
  }
  let dirty=false, busy=false, filter=0, expanded=false;
  window.addEventListener("beforeunload",e=>{
    if (dirty || busy) { e.preventDefault(); e.returnValue=""; }
  });
  window.addEventListener("pageshow",e=>{ if(e.persisted&&!dirty) location.reload(); });
  let data;
  try { data = await api.get(path); } catch { data = null; }
  if (!data?.teams) {
    root.replaceChildren(el("p",{},data?.error || "読み込めませんでした。管理画面でログインしてください。"),
      el("a",{href:desk.href},"管理画面へ"));
    return;
  }
  let slot=data.locked || (data.preview && data.plans.C ? "C" : Object.keys(data.plans)[0]) || "A";
  let view=0, last, teams, current, undo=[], query="", block="1部";
  const groups = () => Array.from({length:last},(_,i)=>i+1);
  const group = n => teams.filter(t=>t.at===n);
  const title = n => n ? n+"部" : "未配置";
  const prior = t => t.old ? title(t.old.division)+(t.old.rank?" "+t.old.rank+"位":" 順位未確定") : "前回不明";
  const delta = t => {
    const diff = t.old && t.at ? t.old.division-t.at : 0;
    return diff ? (diff>0?"↑ ":"↓ ")+Math.abs(diff)+"部" : t.at && t.old ? "残留" : "";
  };
  function loadPlan(plan,restore=false) {
    last = plan?.last || data.auto?.last || Math.max(1,Math.ceil(data.teams.length/5));
    teams = window.KushiroRules.suggest(data.teams,data.previous,last);
    for (const t of teams) {
      const row = plan?.rows.find(r=>r.id===t.id);
      if (!restore && row && !data.locked && !data.preview && row.at===row.proposal && !row.reason) continue;
      if (row) Object.assign(t,{at:row.at,reason:row.reason});
    }
    current = teams.find(t=>!t.at) || teams[0];
    undo = [];
  }
  loadPlan(data.plans[slot]);
  const head = el("div",{}), board = el("div",{className:"kl-board"}), panel = el("aside",{});
  const main = el("section",{},board,panel);
  const note = el("div",{role:"status"});
  const search = el("input",{placeholder:"チーム・団体・選手を検索",oninput:e=>{
    query = window.KushiroRules.key(e.target.value);
    renderBoard();
  }});
  const controls=el("div",{className:"controls"}), filters=el("div",{className:"filters"});
  const tools=el("div",{className:"tools"},search,filters);
  const notice=el("small",{className:"notice"});
  search.type="search";
  search.setAttribute("aria-label",search.placeholder);
  document.title=data.title+"｜リーグ編成";
  root.replaceChildren(el("div",{className:"heading"},el("h1",{},data.title),controls),notice,note,head,tools,main);
  async function save(payload) {
    if (busy) return;
    busy = true;
    root.inert = true;
    try {
      const result = await api.post(path,{...payload,revision:data.revision});
      if (!result?.teams) throw Error(result?.error || "保存できませんでした");
      data = result;
      dirty = false; undo=[];
      if (payload.action==="seed" || payload.action==="final") loadPlan(data.plans[slot]);
      if (data.locked) view = 3;
      render();
      note.textContent = "保存しました";
    } catch(e) { alert(e.message); }
    finally { busy = false; root.inert = false; }
  }
  function store(action) {
    if(action==="draft" && data.preview && data.plans[slot] && !confirm(slot+"案の保存済み配置を上書きしますか？"))return;
    if (action==="final") {
      const problem=window.KushiroRules.inspect(teams,last).find(a=>a.errors.length);
      if(problem){choose(teams.find(t=>t.id===problem.id));return alert(problem.errors.join("・"));}
      const missing = teams.find(t=>!t.at || (t.at!==t.proposal && !t.reason.trim()));
      if (missing) { choose(missing); alert(missing.name+" の配置と理由を確認してください"); return; }
      const sizes = groups().map(d=>group(d).length);
      if (sizes.some(n=>n<2 || n>6)) return alert("各部2〜6チームに調整してください");
      if (!confirm(slot+"案を確定し、総当たり"+sizes.reduce((s,n)=>s+n*(n-1)/2,0)+"対戦を作成します。確定後は配置がロックされます。")) return;
    }
    save({action,slot,last,rows:teams.map(({id,at,reason})=>({id,at,reason}))});
  }
  function choose(t) {
    current=t;
    expanded=true;
    render();
    if(innerWidth<=800) {
      panel.scrollIntoView({block:"start"});
      panel.querySelector(".mobile").focus({preventScroll:true});
    }
  }
  function backToList(){
    expanded=false;
    panel.classList.remove("expanded");
    const target=board.querySelector(".selected") || board;
    target.scrollIntoView({block:"center"});
    target.focus({preventScroll:true});
  }
  function snapshot(){
    undo.push({last,rows:teams.map(({id,at,reason})=>({id,at,reason})),dirty});
  }
  function revert(){
    const previous=undo.pop();
    if(!previous)return;
    const stack=undo;
    const id=current?.id;
    loadPlan(previous,true);
    current=teams.find(t=>t.id===id)||current;
    undo=stack;
    dirty=previous.dirty;
    render();
    note.textContent=dirty?"一手戻しました。未保存":"一手戻しました";
  }
  function move(to,other) {
    if(to===current.at || data.locked || busy)return;
    snapshot();
    const was=current.at;
    const change=(team,destination)=>{
      if(team.reason && !team.reason.startsWith("変更前：")){
        team.reason=("変更前："+team.reason).slice(0,160);
      }
      team.at=destination;
    };
    if(other)change(other,was);
    change(current,to);
    dirty=true;
    render();
    note.textContent=current.name+" を"+title(was)+" → "+title(to)+(other?"　"+other.name+" と入替":"")+"　未保存";
  }
  const saved=(t,s)=>data.plans[s]?.rows.find(r=>r.id===t.id)?.at;
  const difference=t=>t.at && saved(t,"B") ? saved(t,"B")-t.at : null;
  function compare(t) {
    const d=difference(t);
    return d==null?"—":!d?"同じ":(d>0?"↑ ":"↓ ")+Math.abs(d)+"部";
  }
  const badge=(value,error=false)=>el("em",{className:error?"kl-error":"warn"},"! "+value);
  function exportTable(){
    const rows=[["チーム","前回部","前回順位","原則","保存A","保存B","保存C","編集中の案","配置部","Bからの上昇幅","要修正","要確認","理由"],
      ...teams.map(t=>[t.name,t.old?.division,t.old?.rank,t.proposal||"",saved(t,"A"),saved(t,"B"),saved(t,"C"),slot,t.at||"",difference(t),t.errors.join("・"),t.warnings.join("・"),t.reason])];
    const cell=v=>{
      const text=String(v??"");
      const safe=typeof v==="string" && /^\s*[=+@-]/.test(text)?"'"+text:text;
      return '"'+safe.replaceAll('"','""')+'"';
    };
    const csv=rows.map(r=>r.map(cell).join(",")).join("\r\n");
    const url=URL.createObjectURL(new Blob(["\ufeff",csv],{type:"text/csv;charset=utf-8"}));
    el("a",{href:url,download:KTTAFiles.file("リーグ編成",data,"csv",slot+"案比較")}).click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function updateAlerts() {
    const report=window.KushiroRules.inspect(teams,last);
    for (const [i,t] of teams.entries()){
      t.errors=data.locked?[]:report[i].errors;
      t.warnings=data.locked?[]:report[i].warnings;
      const before=data.plans.B?.rows.find(r=>r.id===t.id);
      if(data.locked)continue;
        if(data.preview && t.members.filter(m=>m.id).length<2)t.warnings.push("ID連携少数");
      if(slot!=="B" && t.at && before?.at && Math.abs(before.at-t.at)>=2)t.warnings.push("Bと2部以上の差");
    }
  }
  function details() {
    const t=current;
    panel.replaceChildren();
    if (!t) return;
    panel.classList.toggle("expanded",expanded);
    const back=button("一覧へ戻る",backToList);
    back.className="mobile";
    panel.append(back,el("h3",{},t.name+"　"+title(t.at)),small(t.organization),
      data.plans.B?box("保存B "+title(saved(t,"B"))+" → "+slot+"案 "+title(t.at)+"　"+compare(t)):null,
      box(prior(t)+" → 原則 "+title(t.proposal)),box("登録 "+t.members.length+"名",t.issue),
      el("details",{},el("summary",{},"登録選手・過去のシングルス成績"),
        ...t.members.map(m=>box(m.name,small(m.id && m.wins==null ? "ID連携済" : m.id ? m.wins+"勝 "+m.losses+"敗" : "ID未連携"))),
        small("開催日前のシングルス。不戦を除く。")));
    if(t.reason && !data.locked)panel.append(el("p",{},t.reason));
    if (t.errors.length) panel.append(el("em",{className:"kl-error"},"要修正　"+t.errors.join("・")));
    if (t.warnings.length) panel.append(el("em",{},"要確認　"+t.warnings.join("・")));
    if (t.old?.members.length) panel.append(box("継続ID "+t.linked+"名／氏名一致候補 "+t.similar+"名"),
      small("前回　"+t.old.members.map(m=>m.name).join("・")));
    if (!data.locked && !t.old && data.previous.length) {
      const options=[...data.previous].sort((a,b)=>a.division-b.division || a.rank-b.rank);
      panel.append(small("新規・改称チームの参考　前回順位から移動先を選ぶ"),
        select([["","前回チームを参照"],...options.map((p,i)=>[i,p.division+"部 "+p.rank+"位 "+p.name])],"",v=>{
          if (!v) return;
          const p=options[+v];
          const proposed=window.KushiroRules.promote(p.division,p.rank,last);
          if (proposed && confirm(p.name+" の前回順位を参考に "+title(proposed)+" に配置しますか？")) {
            move(proposed);
            t.reason="前回 "+p.name+"（"+p.division+"部 "+p.rank+"位）を参照";
            dirty=true;
            render();
          }
        }));
    }
    if (t.reference) panel.append(box("複数の登録選手が前回所属した部　"+title(t.reference)));
    if (t.wish || t.note || t.previous) panel.append(box("申告",t.previous,t.wish?"希望 "+title(t.wish):"",t.note));
    if (data.locked) return;
    const options=[0,...groups()].map(n=>[n,n?title(n)+"　"+group(n).length+"チーム":"未配置"]);
    const swap=select([],"",()=>{});
    const destination=select(options,t.at,fill);
    function fill(){
      swap.replaceChildren(new Option("移動のみ",""));
      for(const x of group(+destination.value))if(x!==t)swap.add(new Option(x.name,x.id));
      swap.disabled=+destination.value===t.at || !+destination.value;
    }
    fill();
    const reason=el("textarea",{placeholder:"配置の理由・引継ぎ事項",rows:3,value:t.reason,maxLength:160,oninput:e=>{
      t.reason=e.target.value; dirty=true; note.textContent="未保存";
      updateAlerts();renderBoard();renderFilters();
    }});
    const undoButton=button("一手戻す",revert);
    undoButton.disabled=!undo.length;
    panel.append(el("label",{},"移動先",destination),el("label",{},"入れ替えるチーム",swap),
      button("移動・入替を適用",()=>{
        if(+destination.value===t.at){destination.focus();return;}
        move(+destination.value,teams.find(x=>String(x.id)===swap.value));
      },true),undoButton,
      el("label",{},"配置理由",reason),small("新規配置・原則変更時は確定前に理由を入力"));
  }
  const checks=[
    ["全体",()=>true],["要修正",t=>t.errors.length],["要確認",t=>t.warnings.length],
    ["Bとの差",t=>saved(t,"B")!=null && saved(t,"B")!==t.at],
    ["2部以上",t=>Math.abs(difference(t))>=2],["A未配置",t=>saved(t,"A")===0],
    ["未配置",t=>!t.at]
  ];
  function renderFilters(){
    filters.replaceChildren();
    checks.forEach(([label,test],i)=>{
      if((i===3||i===4)&&!data.plans.B || i===5&&!data.plans.A)return;
      const count=teams.filter(test).length;
      const b=button((i===1||i===2?"! ":"")+label+" "+count,()=>{
        filter=i;expanded=false;render();
      },i===filter);
      if(i===1||i===2)b.classList.add(i===1?"kl-error":"warn");
      b.setAttribute("aria-pressed",String(i===filter));
      filters.append(b);
    });
  }
  function drop(node,to,other){
    if(data.locked)return;
    node.ondragover=e=>{e.preventDefault();node.classList.add("drop")};
    node.ondragleave=()=>node.classList.remove("drop");
    node.ondrop=e=>{
      e.preventDefault();node.classList.remove("drop");
      const t=teams.find(x=>String(x.id)===e.dataTransfer.getData("application/x-ktta-team"));
      if(!t || t.at===to)return;
      current=t;move(to,other);
    };
  }
  function renderBoard() {
    board.replaceChildren();
    if (view===3) return scores();
    const visible=teams.filter(checks[filter][1]).filter(t=>!query ||
      window.KushiroRules.key([t.name,t.organization,...t.members.map(m=>m.name)].join(" ")).includes(query));
    function pick(t,cls=""){
      const b=button("",()=>choose(t));
      b.className=cls;
      b.classList.toggle("selected",t===current);
      b.setAttribute("aria-pressed",String(t===current));
      return b;
    }
    const flag=t=>t.errors.length?badge(t.errors[0],true):t.warnings.length?badge(t.warnings[0]):null;
    if(view===0){
      for(const n of [0,...groups()]){
        const list=visible.filter(t=>t.at===n);
        if(!list.length && (filter||query||!n))continue;
        const count=group(n).length;
        const heading=el("b",{className:!n||count<2||count>6?"kl-error":""},title(n),small(count+"組"));
        drop(heading,n);
        const cells=el("div",{className:"cells"});
        for(const t of list){
          const b=pick(t);
          b.append(t.name,small(data.plans.B&&slot!=="B"?"B"+title(saved(t,"B"))+" "+compare(t):prior(t)+" "+delta(t)));
          const warning=flag(t);
          if(warning)b.append(warning);
          if(!data.locked){
            b.draggable=true;
            b.ondragstart=e=>e.dataTransfer.setData("application/x-ktta-team",String(t.id));
            drop(b,n,t);
          }
          cells.append(b);
        }
        board.append(el("article",{},heading,cells));
      }
    }else if(view===1){
      const cells=(node,cols)=>{
        cols.forEach(v=>node.append(el("span",{},v)));
        board.append(node);
      };
      cells(el("div",{className:"ledger cap"}),["チーム","原則","保存B",slot+"案","継続","B比"]);
      for(const t of visible.sort((a,b)=>a.at-b.at)){
        const name=el("strong",{},t.name);
        const warning=flag(t);
        if(warning)name.append(warning);
        cells(pick(t,"ledger"),[name,title(t.proposal),saved(t,"B")==null?"—":title(saved(t,"B")),title(t.at),
          t.old?(t.linked+t.similar)+"/"+t.members.length:"—",compare(t)]);
      }
    }else{
      const rows=visible.filter(t=>t.errors.length||t.warnings.length)
        .sort((a,b)=>b.errors.length-a.errors.length||Math.abs(difference(b))-Math.abs(difference(a)));
      for(const t of rows){
        const b=pick(t,"case");
        b.append(t.name+"　"+title(t.at)+"　",...t.errors.map(v=>badge(v,true)),...t.warnings.map(v=>badge(v)),
          small(prior(t)+"　原則 "+title(t.proposal)+(data.plans.B?"　B比 "+compare(t):"")),small(t.reason||t.note||""));
        board.append(b);
      }
    }
    if(!board.querySelector("article,button"))board.append(small("該当するチームがありません"));
  }
  function scores() {
    if (data.archive) {
      board.append(box("原本順位・閲覧専用",select([...groups().map(n=>[title(n),title(n)]),["未照合","順位未照合"]],block,v=>{block=v;renderBoard();})));
      const rows=data.teams.filter(t=>t.rank ? title(t.division)===block : block==="未照合").sort((a,b)=>a.rank-b.rank);
      if (!rows.length) board.append(small("該当なし"));
      for (const t of rows) {
        board.append(box(el("b",{},(t.rank?t.rank+"位　":"")+t.name),small(t.note || "")),
          small(t.members.map(m=>m.name).join("・") || "名簿未照合"));
      }
      return;
    }
    board.append(el("a",{href:path+"/standings.xlsx",download:KTTAFiles.file("リーグ順位表",data,"xlsx")},"全ての部の順位表をExcel出力"));
    const rows=data.standings[block] || [];
    const matches=data.matches.filter(m=>m.block===block);
    const complete=matches.length && matches.every(m=>m.done);
    board.append(box(select(groups().map(n=>[title(n),title(n)]),block,v=>{block=v;renderBoard();}),
      matches.filter(m=>m.done).length+" / "+matches.length+" 対戦　",complete?"全対戦終了":"暫定順位"));
    for (const r of rows) {
      board.append(box(el("b",{},r.rank+"位　"+r.team_name),r.wins+"勝 "+r.losses+"敗　","得失差 "+r.set_diff,r.tiebreak));
    }
    if (complete) {
      for (const rank of new Set(rows.filter(r=>r.tiebreak==="抽選").map(r=>r.rank))) {
        const tied=rows.filter(r=>r.rank===rank);
        const order=tied.map((r,i)=>select(tied.map((x,j)=>[j,rank+j+"位"]),i,()=>{}));
        board.append(box(...tied.map((r,i)=>box(r.team_name,order[i])),button("同率順位を確定",()=>{
          if (new Set(order.map(x=>x.value)).size!==tied.length) return alert("順位が重複しています");
          const ids=[];
          order.forEach((o,i)=>{ids[+o.value]=tied[i].entrant_id;});
          save({action:"tie",block,rank,ids});
        })));
      }
    }
    board.append(el("h3",{},"団体結果　1複4単・全5試合"));
    for (const m of matches) {
      const points=select([["","未入力"],...[5,4,3,2,1,0].map(n=>[n,n+" − "+(5-n)])],m.done?m.p1_wins:"",()=>{});
      const submit=button(m.done?"訂正":"登録",()=>{
        if (!points.value) return alert("スコアを選択してください");
        if (m.done && !confirm("この対戦の結果を訂正しますか？")) return;
        save({action:"score",match:m.id,home:+points.value});
      });
      board.append(el("div",{className:"kl-game"},small(m.label),el("b",{},m.p1_name),points,el("b",{},m.p2_name),submit));
    }
  }
  function importPrevious() {
    const input=el("textarea",{rows:5,placeholder:"1\t1\t前回のチーム名\t選手1\t選手2"});
    return el("details",{},el("summary",{},"初回のみ　前回の順位と名簿をExcelから貼り付け"),
      small("1行に部番号、順位、チーム名、選手名（任意・6名まで）の順で、見出しを除いてコピーしてください。"),input,
      button("前回順位を取り込む",()=>{
        const rows=input.value.trim().split(/\r?\n/).filter(s=>s.trim()).map(line=>{
          const [division,rank,...rest]=line.split("\t").map(s=>s.trim());
          return [Number(division),Number(rank),...rest];
        });
        if (rows.length && confirm(rows.length+"チームの前回記録を保存し、現在の未保存の配置を原則案に戻します。よろしいですか？"))
          save({action:"seed",rows});
      }));
  }
  function switchSlot(s){
    if(s===slot || (dirty&&!confirm("未保存の変更を破棄して案を切り替えますか？")))return;
    const copy=data.plans[s] || {last,rows:teams};
    slot=s;loadPlan(copy);dirty=false;filter=0;expanded=false;render();
  }
  function recalculate(count){
    if(!count.reportValidity() || !count.value || !confirm("前回順位で自動編成します。一手戻すで取り消せます。"))return;
    snapshot();
    const stack=undo;
    loadPlan({last:+count.value,rows:[]});
    undo=stack;dirty=true;filter=0;query=search.value="";view=0;expanded=false;render();
    note.textContent="自動配置 "+(teams.length-group(0).length)+"チーム　未配置 "+group(0).length+"チーム　未保存";
  }
  function render(){
    updateAlerts();
    note.textContent=dirty?"未保存":"";
    notice.textContent=data.changed?"確定後に申込名簿が変更されています。確定時の編成を表示中です。":
      data.archive?"原本から取り込んだ記録・閲覧専用":data.preview?"冊子名簿で試算中。A 原則・B 掲載部・C 戦力案。出場確定後に申込名簿へ切り替わります。":
      data.locked?"編成確定済み": "出場確定分を前回順位で自動配置。受付確認中 "+data.pending+"チームは対象外です。";
    controls.replaceChildren();
    head.replaceChildren();
    if(!data.locked){
      const count=el("input",{type:"number",min:1,max:99,required:true,value:last});
      count.setAttribute("aria-label","部数");
      const back=button("一手戻す",revert);
      back.disabled=!undo.length;
      controls.append(count,"部",button("前回順位で自動編成",()=>recalculate(count)),back,
        button("案を保存",()=>store("draft"),true));
      if(!data.preview)controls.append(button("編成を確定",()=>store("final")));
      if(!data.previous.length)head.append(importPrevious());
    }
    controls.append(button("比較表を保存",exportTable));
    const nav=el("nav",{},...["全体配置","比較台帳","要検討リスト","結果・順位"].slice(0,data.locked?4:3)
      .map((v,i)=>button(v,()=>{view=i;filter=0;expanded=false;render()},view===i)));
    head.append(nav);
    if(view!==3 && !data.locked){
      head.append(el("div",{className:"slots"},...["A","B","C"].map(s=>button(s+"案"+(data.plans[s]?" 保存済":""),()=>switchSlot(s),slot===s)),
        small(data.previous.length?"前回 "+data.priorTitle:"前回確定順位なし")));
    }
    tools.hidden=panel.hidden=view===3;
    main.classList.toggle("results",view===3);
    if(view!==3){
      renderFilters();
      details();
      if(!data.locked)head.append(small("チームを選んで移動・入替。赤は要修正、黄は要確認。PCではドラッグでも入替できます。"));
    }
    renderBoard();
    if(!teams.length)board.textContent="出場確定した団体の申込がここに表示されます。";
  }
  render();
}
const leagueRoot=document.getElementById("league");
if(leagueRoot)leaguePage(leagueRoot);
