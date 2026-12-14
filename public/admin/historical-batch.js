(function (root) {
  "use strict";
  const fallbackOrder = ["予備戦","1回戦","2回戦","3回戦","スーパーシード戦","4回戦","5回戦","準々決勝","準決勝","決勝"];

  function readRedHints(image, calibration, pairs) {
    const {width,height,data}=image;
    const {first,last,start,end}=calibration;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first<1 || last<=first || last-first>127) return [];
    const pitch=(end.y-start.y)/(last-first);
    if (pitch<8 || pitch>180 || Math.abs(end.x-start.x)>Math.max(8,pitch*.45)) return [];
    const at=slot=>{
      const t=(slot-first)/(last-first);
      const x=Math.round(start.x+t*(end.x-start.x)), y=Math.round(start.y+t*(end.y-start.y));
      const dx=Math.max(4,Math.min(20,Math.round(pitch*.38)));
      const dy=Math.max(1,Math.min(4,Math.round(pitch*.12)));
      if(x-dx<0 || x+dx>=width || y-dy<0 || y+dy>=height) return null;
      let red=0, streak=0, longest=0;
      for(let col=x-dx;col<=x+dx;col++){
        let hit=false;
        for(let row=y-dy;row<=y+dy;row++){
          const i=(row*width+col)*4, r=data[i], g=data[i+1], b=data[i+2];
          if(data[i+3]>=200 && r>=90 && r-g>=36 && r-b>=30 && r>1.33*g && r>1.25*b) {hit=true;break;}
        }
        if(hit){red++;longest=Math.max(longest,++streak);}
        else streak=0;
      }
      return {coverage:red/(2*dx+1),run:longest/(2*dx+1)};
    };
    return pairs.flatMap(c=>{
      if(c.slot_a<first || c.slot_a>last || c.slot_b<first || c.slot_b>last || Math.abs(c.slot_a-c.slot_b)!==1)return [];
      const a=at(c.slot_a), b=at(c.slot_b);
      if(!a || !b)return [];
      if(a.coverage>=.69 && a.run>=.56 && b.coverage<=.15)return [{candidate_no:c.candidate_no,winner_slot:c.slot_a}];
      if(b.coverage>=.69 && b.run>=.56 && a.coverage<=.15)return [{candidate_no:c.candidate_no,winner_slot:c.slot_b}];
      return [];
    });
  }

  // 一覧の応答には氏名や選手番号を含めず、選んだ種目の台帳だけ開く。
  async function showQueue($,request) {
    const node=(tag,text)=>{
      const el=document.createElement(tag);
      if(text!==undefined)el.textContent=text;
      return el;
    };
    document.title="未照合の選手 | KTTA";
    document.querySelector("h1").textContent="未照合の選手";
    $("tournamentTitle").textContent="過去の大会から種目を選び、選手IDを照合します。";
    $("message").textContent="大会を集計しています…";
    const {items}=await request("/api/admin/historical-ledgers");
    $("message").textContent="";
    const year=$("hqYear"),filter=$("hqFilter"),search=$("hqSearch"),list=$("hqList");
    const fiscal=t=>/^\d{4}-\d{2}/.test(t.date)?String(Number(t.date.slice(0,4))-Number(Number(t.date.slice(5,7))<4)):"未設定";
    const url=new URL(location.href);
    for(const y of new Set(items.map(fiscal)))year.add(new Option(y==="未設定"?y:y+"年度",y));
    for(const [name,select] of [["year",year],["kind",filter]]) {
      const v=url.searchParams.get(name);
      if([...select.options].some(o=>o.value===v))select.value=v;
    }
    const norm=s=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
    function render() {
      const q=norm(search.value),kind=filter.value;
      let total=0,people=0,merged=0,blocked=0,saved=0,ready=0;
      list.replaceChildren();
      url.searchParams.set("year",year.value);
      url.searchParams.set("kind",kind);
      history.replaceState(null,"",url);
      for(const t of items){
        if(year.value && fiscal(t)!==year.value)continue;
        const events=t.events.filter(e=>(kind==="missing"?e.missing+e.saved+e.blocked:e[kind]) && norm(t.name+e.event).includes(q));
        if(!events.length)continue;
        const group=node("details"),head=node("summary");
        const sum=k=>events.reduce((a,e)=>a+e[k],0);
        people+=sum("people");merged+=sum("merged");blocked+=sum("blocked");saved+=sum("saved");ready+=sum("ready");
        total++;
        head.append(node("strong",t.name),node("small",[(t.date||"日付未設定"),events.length+"種目・ブロック",
          kind!=="missing"?sum(kind)+"試合":sum("people")?"要照合 "+sum("people")+"人分":"",
          kind==="missing" && sum("saved")?"登録済みでID不足 "+sum("saved")+"試合":""].filter(Boolean).join("　")));
        group.append(head);
        group.ontoggle=()=>{
          if(!group.open || group.childElementCount>1)return;
          for(const e of events) {
            const row=node("div");row.className="hq-event";
            row.append(node("strong",e.event));
            for(const [k,label,n] of [["slots","未照合の出場枠",e.missing+"枠・"+e.people+"人分"],["blocked","未登録でID不足",e.blocked+"試合"],["linkedSaved","登録済みでID不足",e.saved+"試合"],["ready","未登録でID照合済み",e.ready+"試合"]]) {
              const key=k==="slots"?"missing":k==="linkedSaved"?"saved":k;
              if(!e[key] || (kind==="missing"?key==="ready":kind!==key))continue;
              const link=node("a",label+"　"+n+" ›");
              if(k==="slots" && e.merged)link.textContent+="（うち統合先を確認 "+e.merged+"人分）";
              link.href="?"+new URLSearchParams({tournament:t.id,event:e.event,view:k,year:year.value,kind});
              link.onclick=()=>{url.searchParams.set("expand",t.id);history.replaceState(null,"",url);};
              row.append(link);
            }
            group.append(row);
          }
        };
        list.append(group);
        group.open=t.id===url.searchParams.get("expand") || !!q;
      }
      if(total===1)list.firstElementChild.open=true;
      const summary=[total+"大会",kind==="missing"?"出場枠の未照合 延べ"+(people-merged)+"人":"",
        kind==="missing" && merged?"統合先を確認 延べ"+merged+"人":"",
        kind==="ready"?"ID照合済み "+ready+"試合":"",
        ["missing","blocked"].includes(kind)?"未登録でID不足 "+blocked+"試合":"",
        ["missing","saved"].includes(kind)?"登録済みでID不足 "+saved+"試合":""];
      $("hqSummary").replaceChildren(...(total?summary.filter(Boolean):["条件に合う大会はありません。"]).map(text=>node("span",text)));
    }
    year.onchange=filter.onchange=search.oninput=render;
    $("idQueue").hidden=false;
    render();
    window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});
  }
  function create({$,key,review,onSaved,correctOpponent,openIdentity,openSaved,openBracketReview}) {
    const storageKey="ktta.historical.batch:"+key;
    const draft=new Map(), errors=new Map(), imageHints=new Map();
    let ledger, slots=new Map(), round="", pending, sending=false;
    const roundLabel=round=>ledger?.round_labels?.[round] || round;
    const roundOrder=()=>ledger.round_options || fallbackOrder;
    const scan={url:"",level:1,image:null,points:[],state:null,cursor:null,sequence:0};
    const make=(tag,cls,text)=>{
      const node=document.createElement(tag);
      if(cls)node.className=cls;
      if(text!==undefined)node.textContent=text;
      return node;
    };
    const button=(label,click,cls="quiet")=>{
      const b=make("button",cls,label);b.type="button";b.onclick=click;return b;
    };
    const saveDraft=()=>{
      try{sessionStorage.setItem(storageKey,JSON.stringify({draft:[...draft]}));}catch{}
    };
    try {
      const stored=JSON.parse(sessionStorage.getItem(storageKey)||"null");
      for(const [n,value] of stored?.draft||[])draft.set(n,value);
    } catch {}
    const names=s=>s?.display_name || [s?.name,s?.partner_name].filter(Boolean).join("・");
    const teams=s=>s?.display_team ?? [...new Set([s?.team,s?.partner_team].filter(Boolean))].join(" / ");
    const matchNames=(m,side)=>{
      const n=m[side+"_name"], p=m[`historical_${side}_partner_name`];
      return m[side+"_display_name"] || (p && !n?.endsWith("・"+p) ? [n,p].filter(Boolean).join("・") : n);
    };
    const notice=(text,isError=false)=>{
      $("batchNotice").textContent=text;
      $("batchNotice").classList.toggle("error",isError);
    };
    const current=c=>c.round===round;
    const unlinked=c=>[c.slot_a,c.slot_b].filter(n=>!slots.has(n)||slots.get(n).identity_pending);
    const suggested=c=>{
      if(c.walkover_winner_slot) {
        const slot=c.walkover_winner_slot;
        if([...c.advanced_slots,c.source_winner_slot,imageHints.get(c.candidate_no)].some(n=>n && n!==slot))
          return {text:"原本で棄権と不戦勝の選手を確認"};
        return {slot,text:"不戦勝候補"};
      }
      const fromSource=c.source_winner_slot || (c.advanced_slots.length===1?c.advanced_slots[0]:null);
      const fromImage=imageHints.get(c.candidate_no);
      const conflict=c.advanced_slots.length>1 || (fromSource && c.advanced_slots.length===1 && c.advanced_slots[0]!==fromSource) ||
        (fromImage && fromSource && fromImage!==fromSource);
      if(conflict)return {text:"資料間で勝者が一致しません"};
      if(fromImage)return {slot:fromImage,text:"画像の赤線候補"};
      if(fromSource)return {slot:fromSource,text:c.confirmed_winner_slot?"資料に勝敗の記録あり":"勝ち上がり候補"};
      return {text:""};
    };
    const setView=view=>{
      $("batchGrid").dataset.view=view;
      $("batchMatchesView").setAttribute("aria-pressed",String(view==="matches"));
      $("batchSourceView").setAttribute("aria-pressed",String(view==="source"));
    };
    $("batchMatchesView").onclick=()=>setView("matches");
    $("batchSourceView").onclick=()=>setView("source");
    const crossRound=()=>["unlinked","blocked","linkedSaved","ready","slots"].includes($("batchFilter").value);
    $("batchFilter").onchange=()=>{notice("");render();};
    $("slotSearch").oninput=()=>render();
    const tag=(label,state)=>{
      const n=make("span","hb-tag",label);n.dataset.state=state;return n;
    };
    const action=(id,label,click)=>{
      const b=button(label,click);b.dataset.hbFocus=id;return b;
    };
    function choice({slot,name,team,winner,kind,click,key,disabled,identity}) {
      const b=button("",click,"hb-choice");
      b.disabled=disabled;b.dataset.hbFocus=key;
      if(identity){b.setAttribute("aria-haspopup","dialog");b.dataset.winner=String(winner);}
      else b.setAttribute("aria-pressed",String(winner));
      const result=kind==="walkover" ? (winner?"不戦勝":"不戦敗") : winner?"勝":"";
      b.setAttribute("aria-label",`${name}${slot?`、枠${slot}`:""}${team?`、${team}`:""}${kind==="walkover"?`、${result}`:""}${identity?"、選手IDを照合":""}`);
      const contents=make("span","hb-person");
      contents.append(make("strong","",name),make("small","",team));
      b.append(make("span","hb-number",slot==null?"":String(slot)),contents,make("span","hb-win",result));
      return b;
    }
    const incompleteMatch=m=>m.identity_pending===true;
    function renderSaved(m) {
      const row=make("li","hb-row"), head=make("div","hb-rowhead"), pair=make("div","hb-choices");
      row.dataset.saved=m.id;
      const incomplete=incompleteMatch(m);
      const needsReview=m.review_state==="recheck";
      head.append(make("span","",roundLabel(m.round)),make("h3","",m.bracket_outcome==="both_withdrew"?"両者棄権":m.bracket_outcome==="unopposed"?"対戦なしで進出":
        needsReview ? `試合 ${m.match_no || ""} · 訂正後・未登録` : m.winner_sets>0?`${m.winner_sets}－${m.loser_sets}`:(m.is_walkover?"不戦勝":"ゲーム数なし")));
      if(!needsReview)head.append(incomplete ? tag("登録済み・ID未照合","hold") : tag("登録済み","saved"));
      const canLink=!!(m.identity_editable || m.identity_bulk) && typeof openSaved==="function";
      const bracket=!!(m.bracket_reentry || m.bracket_outcome);
      for(const side of ["winner","loser"]){
        const player=side==="winner"?"player1":"player2";
        pair.append(choice({slot:m[side+"_slot"],name:bracket?m[player+"_name"]:matchNames(m,side),
          team:bracket?m[player+"_team"]:m[side+"_display_team"] ?? m[side+"_team"],
          winner:!bracket && !needsReview && side==="winner",kind:!needsReview && m.is_walkover?"walkover":"played",
          disabled:!canLink,identity:canLink,key:m.id+side,click:canLink?e=>openSaved(m,side,false,e.currentTarget):undefined}));
      }
      row.append(head,pair);
      if(m.advancing)row.append(make("p","sub",`進出者　${m.advancing}`));
      if(needsReview && !m.result_source && m.review_note) row.append(make("p","sub",m.review_note));
      if(m.bracket_reentry) {
        row.append(button("結果を再入力",()=>openBracketReview(m)));
      } else if(canLink) {
        const action=make("button","quiet",needsReview?"結果を再入力":incomplete || m.identity_bulk?"選手IDを照合":"結果を訂正");
        action.type="button";action.addEventListener("click",e=>openSaved(m,null,false,e.currentTarget));row.append(action);
        if(!needsReview && (m.identity_editable || m.player1_entrant_id && m.player2_entrant_id)) {
          const correction=make("button","quiet","選手IDだけを訂正");correction.type="button";
          correction.onclick=e=>openSaved(m,null,true,e.currentTarget);row.append(correction);
        }
      } else if(incomplete) {
        row.append(make("p","sub","大会の試合管理から選手を確認してください。"));
      }
      return row;
    }
    function downstream(c,number) {
      const order=roundOrder();
      const rank=order.indexOf(c.round);
      const next=ledger.candidates.filter(n=>order.indexOf(n.round)>rank && [n.slot_a,n.slot_b].includes(number));
      next.sort((a,b)=>order.indexOf(a.round)-order.indexOf(b.round));
      return next.length && next[1]?.round!==next[0].round ? next[0] : null;
    }
    function selectResult(c,slot,kind) {
      const no=c.candidate_no;
      if(!draft.has(no)&&draft.size>=128){notice("一度に確認できるのは128試合までです。",true);return;}
      draft.set(no,{candidate_no:no,winner_slot:slot,kind,verified_kind:true});
      errors.delete(no);
      const next=downstream(c,slot);
      const saved=kind==="walkover"?"不戦勝で下書きに追加しました。":"通常試合で下書きに追加しました。";
      notice(saved+(next?` 次の対戦候補は${roundLabel(next.round)}（対戦 ${next.candidate_no}）です。`:""));
      saveDraft();render();
    }
    function renderResultFields(c,value) {
      const no=c.candidate_no, fields=make("div","hb-result-fields");
      const label=make("label","","試合の種別");
      const kind=make("select");
      kind.dataset.hbFocus="kind-"+no;
      kind.replaceChildren(new Option("通常試合","played"),new Option("不戦勝","walkover"));
      kind.value=value.kind;
      kind.disabled=sending;
      kind.onchange=()=>selectResult(c,value.winner_slot,kind.value);
      label.append(kind);
      const undo=action("undo-"+no,"選択を取り消す",()=>{
        draft.delete(no);errors.delete(no);saveDraft();render();
        $("batchRows").querySelector(`[data-candidate="${no}"] .hb-choice`)?.focus({preventScroll:true});
      });
      undo.disabled=sending;fields.append(label,undo);
      const differentWinner=c.advanced_slots.length>1 || (c.source_winner_slot && c.source_winner_slot!==value.winner_slot);
      const needsNote=value.kind==="walkover" ? c.walkover_winner_slot!==value.winner_slot :
        c.walkover_winner_slot || (c.result_kind_pending && c.walkover_note);
      if(needsNote || differentWinner) {
        const noteLabel=make("label","hb-result-evidence","原本の確認メモ");
        const note=make("input");note.type="text";note.maxLength=240;note.value=value.evidence || "";
        note.disabled=sending;
        note.placeholder=value.kind==="walkover"?"例　原本2ページ、枠12に取り消し線あり":"原本で確認した勝者や試合の記載";
        note.oninput=()=>{value.evidence=note.value;saveDraft();};
        noteLabel.append(note);fields.append(noteLabel);
      }
      return fields;
    }
    function renderCandidate(c) {
      const no=c.candidate_no, row=make("li","hb-row"), head=make("div","hb-rowhead"), pair=make("div","hb-choices");
      row.dataset.candidate=String(no);
      const blocked=unlinked(c), value=draft.get(no), hint=suggested(c);
      head.append(make("h3","",(crossRound()?roundLabel(c.round)+"　":"")+`対戦 ${no}`));
      if(value) head.append(tag(value.kind==="walkover"?"不戦勝・下書き":"下書き","draft"));
      else if(hint.slot) head.append(tag(c.walkover_winner_slot?"棄権の記録あり":"勝者候補あり","todo"));
      if(blocked.length) head.append(tag("ID未照合","hold"));
      // 原本や送信データの枠順は変えず、根拠のある候補だけを左に置く。
      const order=hint.slot===c.slot_b ? [c.slot_b,c.slot_a] : [c.slot_a,c.slot_b];
      for(const slot of order){
        const s=slots.get(slot), chosen=value?.winner_slot===slot;
        pair.append(choice({slot,name:names(s)||`枠${slot}`,team:teams(s),winner:chosen,kind:value?.kind,
          disabled:!!blocked.length || !!ledger.issues.length || sending,key:`${no}-${slot}`,
          click:()=>{if(!chosen)selectResult(c,slot,c.walkover_winner_slot===slot?"walkover":"played");}}));
      }
      const foot=make("div","hb-rowfoot");
      const next=value && downstream(c,value.winner_slot);
      const source=make("p","sub",[hint.text && (hint.slot?`${hint.text}：${names(slots.get(hint.slot))}`:hint.text),
        next?`${roundLabel(next.round)}の対戦 ${next.candidate_no}に進出候補`:""].filter(Boolean).join(" / "));
      if(c.source)source.title=c.source;
      foot.append(source);
      if(blocked.length) {
        for(const slot of order.filter(n=>blocked.includes(n)))foot.append(action(`identity-${no}-${slot}`,`枠${slot}のID照合`,e=>openIdentity(slot,e.currentTarget)));
      } else if(!ledger.issues.length) {
        const winner=c.walkover_winner_slot && hint.slot===c.walkover_winner_slot ? hint.slot : null;
        if(winner && !value) {
          const walkover=action("walkover-"+no,"不戦勝を登録",()=>previewBatch([{candidate_no:no,winner_slot:winner,kind:"walkover"}],true));
          walkover.disabled=sending;foot.append(walkover);
        }
        const opponent=action("opponent-"+no,"対戦相手を訂正",()=>correctOpponent(c));
        opponent.disabled=sending;foot.append(opponent);
      }
      row.append(head,pair);
      if(value && !blocked.length && !ledger.issues.length)row.append(renderResultFields(c,value));
      if(errors.has(no))row.append(make("p","error hb-result-error",errors.get(no)));
      row.append(foot);return row;
    }
    function renderSlot(s) {
      const row=make("li","hb-row row");
      row.dataset.slot=s.slot;
      const person=make("span","person",names(s));
      const missing=s.partner_name && s.identity_missing===1?(s.number?"相方のみ未照合":"先頭の選手のみ未照合"):"";
      person.append(make("small","",[teams(s),missing,s.identity_merged?"統合先を確認":""].filter(Boolean).join(" ／ ")));
      const link=action("slot-"+s.slot,"照合",e=>openIdentity(s.slot,e.currentTarget));
      link.setAttribute("aria-label","枠"+s.slot+"のID照合");
      row.append(make("span","slot",s.slot),person,link);
      return row;
    }
    function render() {
      if(!ledger)return;
      const order=roundOrder();
      const focus=document.activeElement?.dataset?.hbFocus;
      const recheck=ledger.recheck || [];
      const saved=[...ledger.matches,...(ledger.bracket_records || [])];
      const found=[...new Set([...ledger.candidates,...saved,...recheck].map(m=>m.round))];
      found.sort((a,b)=>(order.indexOf(a)<0?order.length:order.indexOf(a))-(order.indexOf(b)<0?order.length:order.indexOf(b)));
      if(!found.includes(round))round=found[0]||"";
      $("batchRounds").hidden=crossRound();
      $("batchRounds").replaceChildren(...found.map(r=>{
        const b=button(roundLabel(r)||"回戦なし",()=>{round=r;notice("");render();},"");
        b.dataset.hbFocus="round-"+found.indexOf(r);
        b.setAttribute("aria-current",String(r===round));
        b.append(make("small","",`${saved.filter(m=>m.round===r).length} 登録済み`));
        return b;
      }));
      const filter=$("batchFilter").value;
      $("batchQuick").parentElement.hidden=!["all","todo"].includes(filter);
      const candidates=ledger.candidates.filter(current), existing=saved.filter(current);
      const unlinkedMatches=ledger.matches.filter(incompleteMatch);
      const missing=ledger.slots.filter(s=>s.identity_pending && s.disposition!=="absent" && s.result!=="欠場・取消");
      const people=missing.reduce((n,s)=>n+(s.identity_missing || 1),0);
      const blocked=ledger.candidates.filter(c=>unlinked(c).length);
      const corrections=recheck.filter(incompleteMatch);
      const resolved=ledger.candidates.filter(c=>!unlinked(c).length);
      const blockedTotal=blocked.length+corrections.length,linkedTotal=blockedTotal+unlinkedMatches.length;
      const labels={unlinked:"ID未照合 "+linkedTotal+"試合",blocked:"未登録でID不足 "+blockedTotal+"試合",linkedSaved:"登録済みでID不足 "+unlinkedMatches.length+"試合",ready:"未登録でID照合済み "+resolved.length+"試合",slots:"未照合の出場枠 "+missing.length+"枠"};
      for(const o of $("batchFilter").options)if(labels[o.value])o.textContent=labels[o.value];
      $("slotFind").hidden=filter!=="slots";
      $("showUnlinked").hidden=!linkedTotal;
      $("showUnlinked").textContent="未照合の対戦 "+linkedTotal+"試合";
      $("showSlots").hidden=!missing.length;
      $("showSlots").textContent="未照合 "+missing.length+"枠・"+people+"人分";
      $("identityRequired").hidden=!linkedTotal && !missing.length;
      const norm=s=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
      const term=filter==="slots"?norm($("slotSearch").value):"";
      const rows=filter==="unlinked" ? [...blocked.map(renderCandidate),...corrections.map(renderSaved),...unlinkedMatches.map(renderSaved)] :
        filter==="blocked" ? [...blocked.map(renderCandidate),...corrections.map(renderSaved)] :
        filter==="linkedSaved" ? unlinkedMatches.map(renderSaved) :
        filter==="ready" ? resolved.map(renderCandidate) :
        filter==="slots" ? missing.filter(s=>!term || norm([s.slot,names(s),s.name,s.partner_name,s.team,s.partner_team,teams(s)].join(" ")).includes(term)).map(renderSlot) :
        [...(["all","todo"].includes(filter)?[...candidates.map(renderCandidate),...recheck.filter(current).map(renderSaved)]:[]),
          ...(filter==="todo"?[]:existing.map(renderSaved))];
      $("batchRows").replaceChildren(...(rows.length?rows:[make("li","hb-empty",filter==="slots"?"該当する未照合の出場枠はありません。":"該当する対戦はありません。")]));
      $("batchProgress").textContent=`未登録 ${ledger.candidates.length+recheck.length}試合（ID不足 ${blockedTotal}）／ 登録済み ${ledger.matches.length}試合（ID不足 ${unlinkedMatches.length}）`;
      $("batchCounts").textContent=`下書き ${draft.size}件`;
      $("batchQuick").disabled=sending||!!ledger.issues.length||!ledger.candidates.some(c=>quickEligible(c));
      $("batchImageQuick").hidden=!imageHints.size;
      $("batchImageQuick").disabled=sending||!!ledger.issues.length||!ledger.candidates.some(c=>imageEligible(c));
      $("batchPreview").disabled=sending||!draft.size||!!ledger.issues.length;
      $("batchIndividual").textContent=ledger.has_roster?"個別入力・ID照合":"登録済みの明細";
      if(focus)[...$("batch").querySelectorAll("[data-hb-focus]")].find(el=>el.dataset.hbFocus===focus)?.focus({preventScroll:true});
    }
    const ready=c=>current(c)&&!c.result_kind_pending&&!unlinked(c).length&&!draft.has(c.candidate_no);
    const quickEligible=c=>ready(c)&&(c.walkover_note ? c.walkover_winner_slot && suggested(c).slot===c.walkover_winner_slot :
      c.confirmed_winner_slot && suggested(c).slot===c.confirmed_winner_slot);
    const imageEligible=c=>ready(c)&&!c.walkover_note&&imageHints.has(c.candidate_no)&&suggested(c).slot===imageHints.get(c.candidate_no);
    function quick(pick,winner){
      const list=ledger.candidates.filter(pick).slice(0,128-draft.size);
      for(const c of list)draft.set(c.candidate_no,{candidate_no:c.candidate_no,winner_slot:winner(c),kind:c.walkover_note?"walkover":"played"});
      notice(`${list.length}試合を下書きに追加しました。内容を確認するまで登録されません。`);
      saveDraft();render();
    }
    $("batchQuick").onclick=()=>quick(quickEligible,c=>c.walkover_note?c.walkover_winner_slot:c.confirmed_winner_slot);
    $("batchImageQuick").onclick=()=>quick(imageEligible,c=>imageHints.get(c.candidate_no));
    const resultLine=r=>{
      const winner=names(slots.get(r.winner_slot)), loser=names(slots.get(r.loser_slot));
      return `${roundLabel(r.round)}：${r.kind==="walkover"?`不戦勝 ${winner} ／ 棄権 ${loser}`:`${winner} 勝 ／ ${loser} 敗`}${r.evidence ? " ／ "+r.evidence : ""}`;
    };
    async function previewBatch(batch,singleWalkover=false) {
      if(sending)return;
      sending=true;render();
      try{
        const result=await review({batch,preview:true});
        pending={batch,result,singleWalkover};
        for(const row of batch)errors.delete(row.candidate_no);
        for(const row of result.hold)errors.set(row.candidate_no,row.reason);
        const items=$("batchReviewItems");items.replaceChildren();
        for(const [label,rows,format] of [["新規",result.add,resultLine],["登録済み",result.existing,resultLine],
          ["入力を見直す",result.hold,r=>`${roundLabel(r.round)} 対戦 ${r.candidate_no}：${r.reason}`]]){
          if(singleWalkover && !rows.length)continue;
          items.append(make("h3","",`${label} ${rows.length}試合`));
          if(rows.length){const list=make("ul","");list.append(...rows.map(r=>make("li","",format(r))));items.append(list);}
        }
        $("batchReviewTitle").textContent=singleWalkover?"不戦勝の登録確認":"登録内容の確認";
        $("batchAttestField").classList.toggle("hidden",singleWalkover || !result.add.length);
        $("batchAttest").checked=false;
        $("batchCommit").textContent=singleWalkover?"この不戦勝を登録":"この内容で保存";
        $("batchCommit").disabled=!singleWalkover || !result.add.length;
        $("batchWalkoverHint").hidden=!singleWalkover || !result.add.length;
        $("batchSaveMessage").textContent="";
        $("batchReview").showModal();
      }catch(e){notice(e.message,true);}
      finally{sending=false;render();}
    }
    $("batchPreview").onclick=()=>previewBatch([...draft.values()].map(row=>({...row})));
    $("batchAttest").onchange=()=>{$("batchCommit").disabled=!$("batchAttest").checked||!pending?.result.add.length;};
    $("batchCommit").onclick=async()=>{
      if(!pending?.result.add.length || sending || (!pending.singleWalkover && !$("batchAttest").checked))return;
      sending=true;$("batchCommit").disabled=true;
      try{
        const out=await review({batch:pending.batch,batch_token:pending.result.batch_token,source_confirmed:true});
        for(const r of [...out.add,...out.existing])draft.delete(r.candidate_no);
        saveDraft();
        $("batchReview").close();onSaved(out);
        notice(`${pending.singleWalkover && out.added ? "不戦勝を登録しました。" : out.added+"試合を選手DBに反映しました。"}${out.hold.length?` ${out.hold.length}試合の下書きが残っています。`:""}`);
        $("batchTitle").tabIndex=-1;$("batchTitle").focus({preventScroll:true});
      }catch(e){$("batchSaveMessage").textContent=e.message;}
      finally{sending=false;render();}
    };

    const imageStatus=text=>{$("batchImageStatus").textContent=text;};
    const scanStatus=text=>{$("batchScanStatus").textContent=text;};
    function drawMarkers() {
      $("batchMarkers").replaceChildren(...[...scan.points,...(scan.cursor?[scan.cursor]:[])].map(p=>{
        const marker=make("span","");
        marker.style.left=`${100*p.x/scan.image.width}%`;marker.style.top=`${100*p.y/scan.image.height}%`;
        return marker;
      }));
    }
    function cancelCalibration(){
      scan.state=null;scan.cursor=null;scan.points=[];
      delete $("batchPhoto").dataset.scan;
      $("batchPhoto").removeAttribute("tabindex");
      drawMarkers();
    }
    function magnify(delta){
      scan.level=Math.max(1,Math.min(3,scan.level+delta));
      $("batchPhoto").style.width=`${100*scan.level}%`;
      $("batchSmaller").disabled=!scan.image||scan.level<=1;
      $("batchLarger").disabled=!scan.image||scan.level>=3;
    }
    async function loadImage(file) {
      if(!file)return;
      if(!["image/png","image/jpeg","image/webp"].includes(file.type)||file.size>16*1024*1024){
        imageStatus("16MB以下のPNG・JPEG・WebPを選んでください。");return;
      }
      const seq=++scan.sequence, url=URL.createObjectURL(file), img=new Image();
      img.src=url;
      let keep=false;
      try{
        await img.decode();
        if(seq!==scan.sequence)return;
        if(img.naturalWidth*img.naturalHeight>28e6)throw new Error("画像が大きすぎます。必要な範囲を切り出してください。");
        const scale=Math.min(1,2500/Math.max(img.naturalWidth,img.naturalHeight));
        const canvas=document.createElement("canvas");
        canvas.width=Math.round(img.naturalWidth*scale);canvas.height=Math.round(img.naturalHeight*scale);
        canvas.getContext("2d").drawImage(img,0,0,canvas.width,canvas.height);
        scan.image=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height);
        if(scan.url)URL.revokeObjectURL(scan.url);
        scan.url=url;keep=true;scan.level=1;imageHints.clear();cancelCalibration();
        $("batchImage").src=url;$("batchSheet").hidden=false;$("batchScan").hidden=!ledger?.candidates.length;
        scanStatus("");magnify(0);render();
        imageStatus("表示中の画像はこのブラウザ内だけで使用します。");
      }catch(e){if(seq===scan.sequence)imageStatus(e.message||"画像を開けませんでした。");}
      finally{if(!keep)URL.revokeObjectURL(url);}
    }
    $("batchFile").onchange=()=>loadImage($("batchFile").files[0]);
    $("batch").addEventListener("paste",e=>{
      const file=[...e.clipboardData.files].find(f=>["image/png","image/jpeg","image/webp"].includes(f.type));
      if(!file)return;
      e.preventDefault();setView("source");loadImage(file);
    });
    $("batchSmaller").onclick=()=>magnify(-.25);
    $("batchLarger").onclick=()=>magnify(.25);
    magnify(0);
    $("batchCalibrate").onclick=()=>{
      const first=$("batchFirstSlot").valueAsNumber,last=$("batchLastSlot").valueAsNumber;
      if(!scan.image||!slots.has(first)||!slots.has(last)||last<=first||last-first>127){
        scanStatus("同じ列の先頭・末尾の枠番号を確認してください。");return;
      }
      const order=roundOrder();
      const earliest=ledger.candidates.map(c=>c.round).sort((a,b)=>order.indexOf(a)-order.indexOf(b))[0];
      const startRound=order.indexOf(earliest)<=order.indexOf("1回戦");
      if(!startRound||round!==earliest){scanStatus("原本で枠が固定されている最初の回戦を対戦一覧で選んでください。");return;}
      scan.points=[];
      scan.state={first,last,round};
      scan.cursor={x:Math.round(scan.image.width/2),y:Math.round(scan.image.height/2)};
      $("batchPhoto").dataset.scan="active";$("batchPhoto").tabIndex=0;
      $("batchPhoto").setAttribute("aria-label","赤線の位置。矢印キーで移動、Enterで確定");
      $("batchPhoto").focus({preventScroll:true});
      scanStatus(`枠${first}の横線の中央を指定してください。`);
      drawMarkers();
    };
    function recordPoint(p) {
      scan.points.push(p);scan.cursor=null;drawMarkers();
      if(scan.points.length===1){scanStatus(`枠${scan.state.last}の横線を、最初と同じ横位置で指定してください。`);return;}
      const [start,end]=scan.points;
      const rows=ledger.candidates.filter(c=>c.round===scan.state.round);
      const hints=readRedHints(scan.image,{...scan.state,start,end},rows);
      let count=0;
      for(const hint of hints){imageHints.set(hint.candidate_no,hint.winner_slot);count++;}
      delete $("batchPhoto").dataset.scan;scan.state=null;
      scanStatus(count?`${count}試合の赤線候補を表示しました。対戦一覧で勝者を確認してください。`:
        "赤線の候補を特定できませんでした。線の位置を見直すか、対戦一覧で入力してください。");
      render();
    }
    $("batchPhoto").onclick=e=>{
      if(!scan.state)return;
      const box=$("batchImage").getBoundingClientRect();
      recordPoint({x:Math.round((e.clientX-box.left)*scan.image.width/box.width),
        y:Math.round((e.clientY-box.top)*scan.image.height/box.height)});
    };
    $("batchPhoto").onkeydown=e=>{
      if(!scan.state)return;
      if(e.key==="Escape"){cancelCalibration();scanStatus("赤線の位置指定を取り消しました。");$("batchCalibrate").focus();return;}
      if(e.key==="Enter"){e.preventDefault();recordPoint(scan.cursor||scan.points.at(-1));return;}
      const offsets={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
      if(!offsets)return;
      e.preventDefault();
      const pos=scan.cursor||scan.points.at(-1),step=e.shiftKey?16:3;
      scan.cursor={x:Math.max(0,Math.min(scan.image.width-1,pos.x+offsets[0]*step)),
        y:Math.max(0,Math.min(scan.image.height-1,pos.y+offsets[1]*step))};
      drawMarkers();
    };
    return {invalidateSlotDrafts(changes){
      const affected=new Set(changes.flatMap(row=>[row.from,row.to]));
      for(const c of ledger.candidates) {
        if(!affected.has(c.slot_a) && !affected.has(c.slot_b))continue;
        draft.delete(c.candidate_no);
      }
      saveDraft();imageHints.clear();cancelCalibration();
      scanStatus("");
    },setLedger(next){
      ledger=next;slots=new Map(ledger.slots.map(s=>[s.slot,s]));
      const valid=new Map(ledger.candidates.map(c=>[c.candidate_no,c]));
      for(const [n,row] of draft) {
        const c=valid.get(n);
        if(!c || ![c.slot_a,c.slot_b].includes(row.winner_slot))draft.delete(n);
      }
      for(const n of errors.keys())if(!valid.has(n))errors.delete(n);
      saveDraft();
      $("batchScan").hidden=!scan.image||!ledger.candidates.length;
      render();
    }};
  }
  if(typeof module==="object"&&module.exports)module.exports={readRedHints};
  else root.HistoricalBatch={create,showQueue};
})(globalThis);
