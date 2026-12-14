"use strict";
window.openKushiro = async function (tid) {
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
  const dialog = el("dialog",{className:"kl"},"読み込み中…");
  document.body.append(dialog);
  dialog.showModal();
  let dirty = false, busy = false;
  function close() {
    if (!busy && (!dirty || confirm("未保存の変更を破棄して閉じますか？"))) dialog.close();
  }
  dialog.oncancel = e => { e.preventDefault(); close(); };
  dialog.onclose = () => dialog.remove();
  let data;
  try { data = await api.get(path); } catch { data = null; }
  if (!data?.teams) {
    dialog.replaceChildren(data?.error || "読み込めませんでした",button("閉じる",close));
    return;
  }
  let slot = data.locked || Object.keys(data.plans)[0] || "A";
  let view = data.locked ? 3 : 0, last, teams, current, undo = [], query = "", block = "1部";
  const groups = () => Array.from({length:last},(_,i)=>i+1);
  const group = n => teams.filter(t=>t.at===n);
  const title = n => n ? n+"部" : "未配置";
  const prior = t => t.old ? title(t.old.division)+(t.old.rank?" "+t.old.rank+"位":" 順位未確定") : "前回不明";
  const delta = t => {
    const diff = t.old && t.at ? t.old.division-t.at : 0;
    return diff ? (diff>0?"↑ ":"↓ ")+Math.abs(diff)+"部" : t.at && t.old ? "残留" : "";
  };
  function loadPlan(plan) {
    last = plan?.last || data.auto?.last || Math.max(1,Math.ceil(data.teams.length/5));
    teams = window.KushiroRules.suggest(data.teams,data.previous,last);
    for (const t of teams) {
      const row = plan?.rows.find(r=>r.id===t.id);
      if (row && !data.locked && !data.preview && row.at===row.proposal && !row.reason) continue;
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
  dialog.replaceChildren(box(el("b",{},data.title),button("閉じる",close)),note,head,search,main);
  async function save(payload) {
    if (busy) return;
    busy = true;
    main.inert = head.inert = true;
    try {
      const result = await api.post(path,{...payload,revision:data.revision});
      if (!result?.teams) throw Error(result?.error || "保存できませんでした");
      data = result;
      dirty = false;
      if (payload.action==="seed" || payload.action==="final") loadPlan(data.plans[slot]);
      if (data.locked) view = 3;
      note.textContent = "保存しました";
      render();
    } catch(e) { alert(e.message); }
    finally { busy = false; main.inert = head.inert = false; }
  }
  function store(action) {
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
    render();
    if (innerWidth<=760) panel.scrollIntoView({block:"start"});
  }
  function move(to,other) {
    if (to===current.at) return;
    undo.push(teams.map(t=>[t.at,t.reason]));
    if (other) other.at=current.at;
    current.at=to;
    dirty=true;
    render();
  }
  function updateAlerts() {
    const report=window.KushiroRules.inspect(teams,last);
    for (const [i,t] of teams.entries()){
      t.errors=data.locked?[]:report[i].errors;
      t.warnings=data.locked?[]:report[i].warnings;
      const before=data.plans.B?.rows.find(r=>r.id===t.id);
      if(slot!=="B" && t.at && before?.at && Math.abs(before.at-t.at)>=2)t.warnings.push("Bと2部以上の差");
    }
  }
  function details() {
    const t=current;
    panel.replaceChildren();
    if (!t) return;
    panel.append(el("h3",{},t.name+"　"+title(t.at)),small(t.organization),
      box(prior(t)+" → 原則 "+title(t.proposal)),box("登録 "+t.members.length+"名",t.issue),
      el("details",{},el("summary",{},"登録選手・過去のシングルス成績"),
        ...t.members.map(m=>box(m.name,small(m.id && m.wins==null ? "ID連携済" : m.id ? m.wins+"勝 "+m.losses+"敗" : "ID未連携"))),
        small("開催日前のシングルス。不戦を除く。")));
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
    if (data.locked) { panel.append(t.reason); return; }
    const options = [0,...groups()].map(n=>[n,n?title(n)+"　"+group(n).length+"/5":"未配置"]);
    const destination = select(options,t.at,()=>{});
    const swap = select([[0,"入替相手を選択"],...teams.filter(x=>x.at && x.at!==t.at).sort((a,b)=>a.at-b.at)
      .map(x=>[x.id,title(x.at)+" "+x.name])],0,()=>{});
    const reason = el("textarea",{placeholder:"配置の理由・引継ぎ事項",value:t.reason,maxLength:160,oninput:e=>{
      t.reason=e.target.value; dirty=true; note.textContent="未保存";
    }});
    panel.append(box(destination,button("移動",()=>move(+destination.value),true)),box(swap,button("入替",()=>{
      const other=teams.find(x=>x.id===swap.value);
      if (other) move(other.at,other);
    })),reason,small("新規配置・原則変更時は確定前に理由を入力"));
  }
  function renderBoard() {
    board.replaceChildren();
    if (view===3) return scores();
    const visible = teams.filter(t=>!query || window.KushiroRules.key([t.name,t.organization,...t.members.map(m=>m.name)].join(" ")).includes(query));
    const pick = t => {
      const b = button(t.name,()=>choose(t),t===current);
      b.append(small(prior(t)+" "+delta(t)));
      if (t.errors.length) b.append(el("em",{className:"kl-error"},"! "+t.errors[0]));
      else if(t.warnings.length) b.append(el("em",{},"! "+t.warnings[0]));
      else if (t.issue || t.at!==t.proposal) b.append(el("em",{},t.issue || "裁量変更"));
      return b;
    };
    if (view===0) {
      for (const n of [0,...groups()]) {
        const list=visible.filter(t=>t.at===n);
        if (!list.length && (query || !n)) continue;
        const count=group(n).length;
        board.append(el("article",{},el("b",{className:count!==5?"warn":""},title(n),small(count+(n?"/5":""))),list.map(pick)));
      }
    } else {
      const rows = visible.filter(t=>view===1 || t.errors.length || t.warnings.length || !t.at || t.issue || t.note || t.at!==t.proposal ||
        t.members.length<4 || group(t.at).length>5 || (t.wish && t.wish!==t.at))
        .sort((a,b)=>(a.old?.division||0)-(b.old?.division||0) || (a.old?.rank||0)-(b.old?.rank||0));
      board.append(small(rows.length+"チーム　前回順位順"));
      for (const t of rows) board.append(box(pick(t),"原則 "+title(t.proposal)+" → "+title(t.at),
        small("登録 "+t.members.length+"名・継続ID "+t.linked+"名・氏名候補 "+t.similar+"名"),t.reason));
    }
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
    board.append(button("全ての部の順位表をExcel出力",()=>A.downloadAuthedFile(
      path+"/standings.xlsx",
      "くしろリーグ順位表.xlsx")));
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
  function render() {
    updateAlerts();
    if (dirty) note.textContent="未保存";
    if (data.preview) note.textContent="大会冊子の名簿で試算中です。Aは原則案、Bは冊子の配置が初期値です。実際の出場確定後は申込名簿に切り替わります。"+(dirty?" 未保存":"");
    if (!data.preview && !data.locked && !dirty && !note.textContent) note.textContent="出場確定分を前回順位から自動配置。受付確認中 "+data.pending+"チームは対象外です。";
    if (data.changed) note.textContent="確定後に申込名簿が変更されています。確定時の編成を表示中です。";
    head.replaceChildren(box(...["全体配置","新旧対照","要検討","結果・順位"].slice(0,data.locked?4:3)
      .map((v,i)=>button(v,()=>{view=i;render();},view===i))));
    search.hidden=panel.hidden=view===3;
    main.classList.toggle("results",view===3);
    if (view!==3) {
      const counts=groups().map(n=>group(n).length);
      head.append(box(teams.length+"チーム","未配置 "+group(0).length,
        "空き "+counts.reduce((s,n)=>s+Math.max(0,5-n),0),"超過 "+counts.reduce((s,n)=>s+Math.max(0,n-5),0),
        data.previous.length?"前回 "+data.priorTitle:"前回確定順位なし"));
      if (!data.locked) {
        head.append(box("要修正 "+teams.filter(t=>t.errors.length).length+"チーム","要確認 "+teams.filter(t=>t.warnings.length).length+"チーム"));
        const others=Object.entries(data.plans).filter(([s])=>s!==slot);
        if (others.length) {
          const compare=el("details",{},el("summary",{},"保存案との配置差"));
          for (const [s,plan] of others) {
            const changes=teams.filter(t=>plan.rows.find(r=>r.id===t.id)?.at!==t.at);
            compare.append(box(s+"案との差 "+changes.length+"件"));
            for (const t of changes) {
              const before=plan.rows.find(r=>r.id===t.id);
              compare.append(box(t.name,s+"案 "+(before?title(before.at):"未登録")+" → "+slot+"案 "+title(t.at),t.reason?small(t.reason):null));
            }
          }
          head.append(compare);
        }
        if (!data.previous.length) head.append(importPrevious());
        const count=el("input",{type:"number",min:1,max:99,value:last,style:"width:68px"});
        head.append(box(...["A","B","C"].map(s=>button(s+"案"+(data.plans[s]?" 保存済":""),()=>{
          if(s===slot || (dirty && !confirm("現在の未保存の変更を破棄しますか？"))) return;
          const copy=data.plans[s] || {last,rows:teams};
          slot=s;loadPlan(copy);dirty=false;note.textContent="";render();
        },slot===s)),count,"部",button("原則で再計算",()=>{
          if (!count.checkValidity() || !count.value || !confirm("この案の配置と理由をリセットしますか？")) return;
          loadPlan({last:+count.value,rows:[]});dirty=true;render();
        }),button("一手戻す",()=>{
          const old=undo.pop();
          if (old) { teams.forEach((t,i)=>{[t.at,t.reason]=old[i];});dirty=true;render(); }
        }),button("案を保存",()=>store("draft")),data.preview?null:button("編成を確定",()=>store("final"),true)));
      }
      details();
    }
    renderBoard();
    if (!teams.length) board.textContent="出場確定した団体の申込がここに表示されます。";
  }
  render();
};
