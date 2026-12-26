"use strict";
// 個人台帳の画面を保持し、チームDBを開いた場合だけ集計する。
window.KTTATeamLedger = function(root) {
  const {h,api}=window.TT;
  const url=q=>"/api/admin/team-ledger?"+new URLSearchParams(q);
  const text=(tag,v)=>h(tag,{},v);
  const hint=v=>h("p",{className:"tl-note"},v);
  const title=v=>text("h3",v);
  const button=(v,fn,on)=>h("button",{type:"button",onClick:fn,"aria-pressed":on==null?null:String(on)},v);
  const wrap=(...nodes)=>h("div",{className:"tl-row"},nodes);
  const pct=v=>v==null?"―":v+"%";
  const rate=s=>pct(s.rate);
  const record=s=>[s.wins+"勝 ",s.losses+"敗"];
  const select=(label,choices,value,change)=>{
    const el=h("select",{"aria-label":label,onChange:e=>change(e.target.value)},
      choices.map(([v,l])=>h("option",{value:v},l)));
    el.value=value;
    return el;
  };
  const norm=v=>v.normalize("NFKC").replace(/\s+/g,"").toLowerCase();
  const table=(labels,rows)=>rows.length?h("table",{},h("thead",{},h("tr",{},labels.map(l=>h("th",{scope:"col"},l)))),
    h("tbody",{},rows.map(cells=>h("tr",{},cells.map(v=>h("td",{},v)))))):hint("該当する記録はありません。");
  const tabs=["総合","選手","大会・種目","ペア","対戦相性","試合明細","編成比較","所属歴","申込・参加費","抽選参考"];
  let catalog, team="", year="", mode="past", selected=[], tab=0, compare="", seq=0, filter="", eventIndex="0";
  let result,sub,previousQuery;
  const options=()=>({team,mode,year,roster:selected.join(",")});
  const drawQuery=()=>({view:"draw",tid:catalog.events[eventIndex]?.id||"",event:catalog.events[eventIndex]?.event||""});
  // 個人台帳と同じ印刷表示。出力先には表示中の集計条件をそのまま渡す。
  const icon=name=>window.KTTAPlayerLedger?.icon?.(name);
  const output=q=>{
    const link=(format,label,...content)=>h("a",{href:url({...q,format}),target:"_blank",rel:"noopener noreferrer","aria-label":label},content);
    return wrap(link("pdf","印刷・PDF",icon("printer"),"印刷",h("span",{className:"tl-pdf"},"・PDF")),link("xlsx","Excel","Excel"));
  };
  async function get(q) {
    const data=await api.get(url(q));
    if (!data || data.error) throw new Error(data?.error||"再度ログインしてください");
    return data;
  }
  // チーム名の検索と選択。選んだチームに合わせて明細位置と表示条件を更新する。
  function find() {
    const input=h("input",{type:"search","aria-label":"所属検索",placeholder:"チーム名・学校名で検索",value:filter});
    const list=h("div",{className:"tl-list"}),count=h("span",{"aria-live":"polite"});
    function show(limit=50) {
      filter=input.value;
      const rows=catalog.teams.filter(t=>[t.name,...t.aliases].some(name=>norm(name).includes(norm(filter))));
      count.textContent=rows.length+"チーム";
      list.replaceChildren(...rows.slice(0,limit).map(t=>button([text("strong",t.name),text("span","所属歴 "+t.size+"人　›")],()=>{
        team=t.id;selected=[];compare="";tab=0;load();
      })));
      if(rows.length>limit) list.append(button("さらに表示",()=>show(limit+50)));
      if(!rows.length) list.append(hint("条件に合う所属がありません。"));
    }
    input.addEventListener("input",()=>show());
    root.replaceChildren(wrap(text("h2","チーム一覧"),count,button("更新",refresh)),input,list);
    show();
  }
  async function refresh(force) {
    const id=++seq;
    root.replaceChildren(hint("所属と大会記録を照合中…"));
    try {
      const data=await get(force?{refresh:"1"}:{});
      if(id!==seq) return;
      catalog=data; previousQuery=null;
      if (!catalog.teams.some(t=>t.id===team)) team="";
      if (team) return load();
      find();
    } catch { if(id===seq) root.replaceChildren(hint("読み込めませんでした。"),button("再試行",refresh)); }
  }
  // 当時の出場所属と選手の所属歴を使う集計の表示を切り替える。
  function switchMode(m) {
    // 選択中の集計を押し直しても、編成比較で選んだメンバーを解除しない。
    if(mode===m) return;
    mode=m;selected=[];load('.tl-mode [aria-pressed="true"]');
  }
  async function load(focusSelector) {
    const id=++seq, origin=document.activeElement;
    root.setAttribute("aria-busy","true");
    try {
      const other=tab===6?get({view:"league",team}):tab===9&&catalog.events.length?
        get(drawQuery()).catch(e=>({error:e.message})):compare && tab===4?get({...options(),team:compare,roster:""}):null;
      const query=url(options());
      const [main,extra]=await Promise.all([query===previousQuery?result:get(options()),other]);
      if (id!==seq) return;
      // 画面の差し替えでキーボード操作の位置を失わない。通信中に別の操作へ移った場合は追わない。
      const restore=focusSelector && origin===document.activeElement;
      previousQuery=query;result=main;sub=extra;render();
      if(restore) root.querySelector(focusSelector)?.focus({preventScroll:true});
    } catch(e) {
      if(id===seq) root.replaceChildren(hint(e.message),button("チーム一覧へ",()=>{team="";refresh();}));
    } finally { if (id===seq) root.removeAttribute("aria-busy"); }
  }
  function render() {
    const r=result, s=r.summary, current=mode==="current";
    const body=h("section",{className:"tl-body"});
    function games(list,label) {
      let n=50;
      const holder=h("div",{className:"tl-games"});
      function more() {
        holder.replaceChildren(...list.slice(0,n).map(g=>h("article",{},
          text("small",[g.date,g.label,g.event,g.round].join("　")),
          h("div",{className:"tl-match"},
            h("div",{},text("strong",g.side.name),text("small",g.side.club||"所属不明")),
            h("div",{},text("b",g.walk?g.won?"不戦勝":"不戦敗":g.won?"勝":"敗"),
              text("small",g.high?(g.won?[g.high,g.low]:[g.low,g.high]).join("–"):"―")),
            h("div",{},text("strong",g.opp.name),text("small",g.opp.club||"所属不明"))),
          g.excluded && text("small",g.excluded+"・勝率から除外"))));
        if(n<list.length) holder.append(button("次の50試合",()=>{n+=50;more();}));
      }
      more();
      body.replaceChildren(wrap(title(label+"　"+list.length+"件"),tab===5?button("総合へ",()=>{tab=0;render();}):button("戻る",render)),holder);
      body.scrollIntoView({block:"start"});
    }
    const stats=(list,match,extra)=>table(["項目","勝敗","勝率",extra||"大会"],list.map(x=>[
      button(x.label||"年度不明",()=>games(r.games.filter(g=>match(g,x)),x.label||"年度不明")),
      record(x),rate(x),extra?x.date:x.tournaments]));
    const active=g=>!g.excluded;
    const pick=p=>button(p.name,()=>games(r.games.filter(g=>g.ids.includes(p.id)),p.name));
    const chooser=select("年度",[["","通算"],...catalog.years.map(y=>[y,y+"年度"])],year,v=>{year=v;load('select[aria-label="年度"]');});
    const previous=r.annual.find(a=>a.label===Number(year)-1);
    const delta=(x,y)=>y==null||x==null?"―":(x>y?"+":"")+Number((x-y).toFixed(1));
    root.replaceChildren(wrap(button("‹ チーム一覧",()=>{seq++;team="";find();}),chooser,button("更新",refresh)),
      h("div",{className:"tl-head"},text("h2",r.name),text("small",r.mode+"　"+(year?year+"年度":"通算")+(selected.length?"　選択"+selected.length+"人":"")),
        h("div",{className:"tl-summary"},text("strong",record(s)),text("b",rate(s)),text("span",s.tournaments+"大会"))),
      h("div",{className:"tl-mode",role:"group","aria-label":"集計の切り替え"},
        button([icon("list"),"当時の所属実績"],()=>switchMode("past"),!current),
        button([icon("trend"),"現メンバーの戦力"],()=>switchMode("current"),current)),
      hint(current?"登録メンバーを選手IDで追い、以前の所属先での試合も含めます。選択中の選手同士は除外します。":"大会当時の所属で集計。内部対戦・合同ペア・相手所属不明は勝率から除外します。"),
      h("nav",{className:"tl-row","aria-label":"チーム分析"},tabs.map((v,i)=>button(v,()=>{tab=i;load('nav [aria-pressed="true"]');},tab===i))),
      body);
    if(tab===0) {
      body.append(title("成績の内訳"),wrap(button("全"+s.count+"件の試合を見る",()=>games(r.games,"全試合")),
        button("勝率から除外 "+(s.count-s.games)+"件",()=>games(r.games.filter(g=>!active(g)),"除外した試合"))),
        table(["項目","実績","前年比"],[["出場者（ID照合済）",s.people+"人",delta(s.people,previous?.people)],
          ["試合数",s.games,delta(s.games,previous?.games)],["勝率",rate(s),previous&&s.rate!=null&&previous.rate!=null?delta(s.rate,previous.rate)+"pt":"―"],
          ["優勝",s.titles,delta(s.titles,previous?.titles)],["ベスト4以上",s.top4,delta(s.top4,previous?.top4)]]),
        hint("優勝・4強は決勝・準決勝の出場枠を集計。勝敗には不戦・未確定を含みません。"),
        title("年度別勝率"),...r.annual.map(x=>button([text("span",x.label?x.label+"年度":"不明"),
          h("meter",{min:0,max:100,value:x.rate||0,"aria-label":"勝率"}),text("b",rate(x)),text("small",x.games+"試合")],
          ()=>{year=String(x.label||"");load();})).map(b=>{b.className="tl-bar";return b;}),output(options()));
    } else if(tab===1) {
      body.append(title("出場メンバーの変化"),hint("前年度と選手IDを比較。初出場・不出場は移籍や卒業を意味しません。"),
        table(["年度","継続","前年なし","今年なし"],r.annual.filter(a=>a.retained!=null).map(a=>[a.label,a.retained,a.newFaces,a.absent])),
        title("選手ごとの成績"),hint("選手名を押すと試合を確認できます。ダブルスは選手ごとに表示し、チームでは1試合と数えます。"),
        table(["選手・登録所属","勝敗","勝率"],r.roster.filter(p=>p.count||p.selected).map(p=>[
          [pick(p),text("small",p.current?"在籍":p.now||"所属未登録")],record(p),rate(p)])));
    } else if(tab===2) {
      body.append(title("種目別"),stats(r.events,(g,x)=>g.event===x.label),title("大会別"),
        stats(r.tournaments,(g,x)=>g.tid===x.tid,"開催日"));
    } else if(tab===3) {
      body.append(title("ペア別の成績"),hint("両者のIDが確認できたペアを順不同でまとめています。"),
        hint("勝率に2勝2敗を加えて少数試合の偏りを抑えた順。表は実際の勝敗です。"),
        stats([...r.pairs].sort((a,b)=>(b.wins+2)/(b.games+4)-(a.wins+2)/(a.games+4)),(g,x)=>active(g)&&g.side.key===x.key));
    } else if(tab===4) {
      const vs=select("比較チーム",[["","比較チームを選択"],...catalog.teams.filter(t=>t.id!==team).map(t=>[t.id,t.name])],compare,v=>{compare=v;load();});
      body.append(title("チーム比較"),vs);
      if(sub) {
        const rival=new Set(sub.roster.filter(p=>p.current).map(p=>p.id));
        const direct=r.games.filter(g=>active(g)&&(current?g.opp.ids.some(id=>rival.has(id)):g.opp.teams.includes(compare)));
        body.append(table(["対象","勝敗","勝率"],[r,sub].map(x=>[x.name,record(x.summary),rate(x.summary)])),
          button("直接対戦 "+direct.length+"件",()=>games(direct,"直接対戦")));
      }
      const count=(label,n,d)=>[label,n+" / "+d,d?pct(Math.round(n*1000/d)/10):"―"];
      body.append(title("試合内容"),table(["指標","件数","割合"],[count("1ゲーム差",s.close,s.scored),
        count("ストレート勝ち",s.straight,s.scored),count("第1〜8シードに勝利",s.seededWins,s.seeded)]),
        hint("ゲーム数やシードが記録された対戦だけで計算しています。"),title("対戦回数順・相手の当時所属"),
        stats(r.opponents,(g,x)=>active(g)&&(g.opp.club||"所属不明")===x.label,"直近"),
        title("過去3年で対戦が少ない所属"),hint("通算を選ぶと直近3年の全対戦を表示します。未対戦の所属は含みません。"),
        year ? button("通算に切り替える",()=>{year="";load();}) :
        stats(r.recent,(g,x)=>active(g)&&g.date>=r.since&&g.date<=r.day&&(g.opp.club||"所属不明")===x.label,"直近"));
    } else if(tab===5) games(r.games,"全試合");
    else if(tab===6) {
      body.append(title("次回の編成を試す"),hint("編成対象の選手から最大6人。試算は保存されず、大会の名簿や順位は変わりません。"));
      if(!current) body.append(button("現メンバーに切り替える",()=>switchMode("current")));
      else {
        const people=r.roster.filter(p=>p.current);
        body.append(wrap(button("全員に戻す",()=>{selected=[];load();}),text("strong",selected.length?selected.length+"人を選択":"全員で集計")),
          wrap(...people.map(p=>{
            const picked=selected.includes(p.token);
            const b=button(p.name,()=>{selected=picked?selected.filter(v=>v!==p.token):selected.concat(p.token);load();},picked);
            b.disabled=!picked && selected.length>=6;
            return b;
          })),title("選択範囲の種目別成績"),stats(r.events,(g,x)=>g.event===x.label),
          title("メンバー内のペア候補"),hint("一緒に出場したことがあるペアを、試合数を考慮した勝率順に表示します。"),
          stats(r.pairs.filter(x=>JSON.parse(x.key).every(id=>people.some(p=>p.id===id&&p.selected)))
            .sort((a,b)=>(b.wins+2)/(b.games+4)-(a.wins+2)/(a.games+4)),(g,x)=>active(g)&&g.side.key===x.key),output(options()));
      }
      body.append(title("くしろリーグの出場履歴"),hint("団体名または登録選手IDの一致で表示します。戦力比較は各開催日前1年のシングルスです。"));
      for(const x of sub.league) body.append(h("article",{},
        text("strong",x.title+"　"+x.name+(x.preview?"（仮編成）":"")),
        hint([x.division&&x.division+"部",x.rank&&x.rank+"位",x.previous&&"前回"+x.previous+"部"+x.priorRank+"位",x.proposal&&"原則"+x.proposal+"部",
          "ID照合 "+x.linked+"/"+x.size,x.retained!=null?"継続 "+x.retained+"人":""].filter(Boolean).join("　")),
        table(["構成","勝敗","勝率"],[["前回",record(x.before),rate(x.before)],["今回",record(x.after),rate(x.after)]]),
        h("a",{href:"/admin/kushiro.html?tournament="+encodeURIComponent(x.tid)+"&from=%23players"},"リーグ編成を確認"),
        x.preview && h("a",{href:"/admin/kushiro.html?tournament="+encodeURIComponent(x.tid)+"&from=%23players&strength=1&squad="+encodeURIComponent(x.token)},"D案の戦力比較を見る")));
      if(!sub.league.length) body.append(hint("該当するリーグ記録はありません。"));
    } else if(tab===7) {
      body.append(title("所属期間・全年度"),table(["選手","開始","終了"],r.transfers.map(p=>[p.name,p.start||"不明",p.end||"在籍中"])));
    } else if(tab===8) {
      const diff=(x,k)=>{
        const prev=r.entries.find(e=>e.year===x.year-1);
        if (!prev || (k==="yen" && (prev.unknown||x.unknown))) return "前年比 ―";
        return "前年差 "+delta(x[k],prev[k]);
      };
      body.append(title("申込団体としての集計"),hint("同じ団体名で申し込んだ確定分のみ。参加者の所属や選択メンバーとは別集計です。"),
        table(["年度","申込枠","ID人数","判明額（円）"],r.entries.map(x=>[x.year||"不明",[x.entries,text("small",diff(x,"entries"))],
          [x.players,text("small","未照合 "+x.missing+"枠")],[x.yen.toLocaleString(),text("small",diff(x,"yen")),text("small","推計"+x.estimated+"・不明"+x.unknown)]])));
    } else {
      body.append(title("大会全体の抽選参考案"),hint("確定名簿でシードと同所属の分散を優先し、過去3年の再戦が少ない案を16通りから選びます。原本は変更しません。"));
      if(catalog.events.length) body.append(select("抽選対象大会・種目",catalog.events.map((e,i)=>[i,e.name+"・"+e.event]),eventIndex,v=>{eventIndex=v;load();}));
      if(!sub || sub.error) body.append(hint(sub?.error||"2枠以上の確定名簿がありません。"));
      else body.append(hint("初戦の過去対戦数合計　基準案 "+sub.baseline[2]+"回 ／ 参考案 "+sub.score[2]+"回　同所属 "+sub.score[0]+"組　未照合 "+sub.score[1]+"組"),
        sub.blocks && hint("参考のブロック人数　"+sub.blocks.join(" / ")),...sub.warnings.map(hint),output(drawQuery()),table(["左","右","既対戦"],sub.pairs.map(p=>[p.left,p.right,p.meetings??"―"])),
        title("シード参考順"),hint("ID照合済みの選手・同一ペアごとに、本人の勝率80%と対戦相手の平均勝率20%で参考順を算出。両方に2勝2敗を加えて偏りを抑えます。5試合未満は参考値です。勝敗欄は実数です。"),
        table(["選手・ペア","勝敗","登録シード"],sub.candidates.map(p=>[[p.name,text("small",p.team)],[p.linked?record(p):"未照合",p.linked&&p.wins+p.losses<5?text("small","5試合未満"):null],p.seed||"―"])));
    }
  }
  return {refresh};
};
