// 過去結果のまとめ入力。未登録の対戦を探し、回戦内で勝者・ゲーム数を選んで確認する。
(function (root) {
  "use strict";
  const fallbackOrder = ["予備戦","1回戦","2回戦","3回戦","スーパーシード戦","4回戦","5回戦","6回戦","準々決勝","準決勝","決勝"];

  // よく使うゲーム数をボタンで選べるようにする。それ以外の数字は追加の入力欄で扱う。
  function gameCount(id,caption,{onSelect,disabled=false,max=9}={}) {
    const element=document.createElement("div"), label=document.createElement("div");
    const options=document.createElement("div"), more=document.createElement("details"), summary=document.createElement("summary");
    const advanced=document.createElement("input"), buttons=new Map();
    element.className="hb-game-count";element.id=id;
    label.className="hb-game-label";label.id=id+"-label";label.textContent=caption;
    element.setAttribute("role","group");element.setAttribute("aria-labelledby",label.id);
    options.className="hb-game-options";
    more.className="hb-game-more";
    advanced.type="number";advanced.inputMode="numeric";advanced.min=0;
    if(max!==null)advanced.max=max;
    advanced.setAttribute("aria-label",caption+"（数字入力）");
    let value="", unavailable=disabled;
    const syncInput=()=>{advanced.disabled=unavailable || !more.open;};
    function setDisabled(next) {
      unavailable=next;
      for(const choice of buttons.values())choice.disabled=unavailable;
      more.inert=unavailable;syncInput();
    }
    function showValue() {
      for(const [count,choice] of buttons)choice.setAttribute("aria-pressed",String(count===value));
      summary.textContent=Number(value)>=4 ? "4以上（"+value+"）" : "4以上";
    }
    function setValue(next) {
      const selected=String(next ?? "");
      if(selected!==value) {
        value=selected;
        const extra=!!value && !buttons.has(value);
        advanced.value=extra?value:"";
        more.open=extra;
        syncInput();
      }
      showValue();
    }
    for(let count=0;count<=3;count++) {
      const choice=document.createElement("button"), number=String(count);
      choice.type="button";choice.className="quiet hb-game-option";
      choice.textContent=number;choice.dataset.hbFocus=id+"-"+number;
      choice.onclick=()=>{
        setValue(number);
        advanced.value="";more.open=false;syncInput();
        onSelect?.(value);
      };
      buttons.set(number,choice);options.append(choice);
    }
    advanced.oninput=()=>{value=advanced.value;showValue();onSelect?.(value);};
    more.addEventListener("toggle",syncInput);
    more.append(summary,advanced);
    element.append(label,options,more);showValue();setDisabled(disabled);
    return {element,setValue,setDisabled,get value(){return value;},focus(){
      if(Number(value)>=4 && !unavailable){more.open=true;syncInput();advanced.focus();}
      else (buttons.get(value) || buttons.get("0")).focus();
    }};
  }

  // 原本画像の赤線から勝者の候補を作る。色の判定は入力候補に限り、確定した結果として保存しない。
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
  // 大会や種目をまたいで、未登録の対戦とID未照合の出場枠を探せる一覧を開く。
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
    let {items}=await request("/api/admin/historical-ledgers");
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
      let total=0,people=0,merged=0,blocked=0,decided=0,saved=0,ready=0;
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
        people+=sum("people");merged+=sum("merged");blocked+=sum("blocked");decided+=sum("decided");saved+=sum("saved");ready+=sum("ready");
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
              if(k==="blocked" && e.decided)link.append(node("small","うち勝者確定 "+e.decided+"試合"));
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
        ["missing","blocked"].includes(kind)?"未登録でID不足 "+blocked+"試合"+(decided?"（うち勝者確定 "+decided+"試合）":""):"",
        ["missing","saved"].includes(kind)?"登録済みでID不足 "+saved+"試合":""];
      $("hqSummary").replaceChildren(...(total?summary.filter(Boolean):["条件に合う大会はありません。"]).map(text=>node("span",text)));
      const registrable=items.reduce((n,t)=>n+registrableIn(t),0);
      $("hqAdvance").hidden=!registrable;
      $("hqAdvanceCount").textContent="全大会で、選手IDがそろい勝者が決まっている未登録の試合　"+registrable+"試合";
    }
    const registrableIn=t=>t.events.reduce((n,e)=>n+(e.registrable || 0),0);
    // IDがそろった試合の勝敗を、大会ごとに中身を確かめてから続けて登録する。
    const dialog=$("advanceReview"), commit=$("advanceCommit"), state=$("advanceStatus"), hold=$("advanceHold");
    const endpoint=t=>"/api/admin/historical-ledgers/"+encodeURIComponent(t.id)+"/matches";
    let plans=[], run=0, saving=false;
    const resultRow=r=>{
      const row=node("li"), prefix=r.kind==="walkover"?"不戦":"";
      row.append(node("small",r.event+"　"+r.round_label),node("span",prefix+"勝 "+r.winner),node("span",prefix+"敗 "+r.loser));
      if(r.sets)row.append(node("span",r.sets.join("－")));
      return row;
    };
    // 外せるチェックと、開いたときだけ作る明細を1組にする。
    function choice(title,amount,caption,onChange,rows) {
      const box=node("li"),label=node("label"),check=node("input"),details=node("details"),lines=node("ul");
      box.className="hq-choice";
      check.type="checkbox";check.checked=true;check.onchange=onChange;
      label.append(check,title,node("small",amount));
      details.append(node("summary",caption),lines);
      details.ontoggle=()=>{if(details.open && !lines.childElementCount)lines.append(...rows());};
      box.append(label,details);
      return {box,check};
    }
    function advanceCup(t,results) {
      const row=choice(node("span",t.name),results.length+"試合","試合の内容",countPlans,()=>results.map(resultRow));
      $("advanceItems").append(row.box);
      return row;
    }
    function countPlans() {
      const chosen=plans.filter(p=>p.check.checked && !p.done), n=chosen.reduce((sum,p)=>sum+p.results.length,0);
      state.textContent=n ? chosen.length+"大会・"+n+"試合の勝敗を登録します。登録後も1試合ずつ訂正できます。" : "登録する大会を選んでください。";
      commit.disabled=!n;
    }
    async function previewAdvance() {
      const version=++run, held=[], targets=items.filter(registrableIn);
      plans=[];commit.disabled=true;hold.hidden=true;hold.open=false;
      $("advanceItems").replaceChildren();
      dialog.showModal();
      for(const [i,t] of targets.entries()) {
        state.textContent="大会ごとに内容を確認しています…　"+(i+1)+"／"+targets.length;
        try {
          const found=await request(endpoint(t),"POST",{decided:true,preview:true});
          if(version!==run || !dialog.open)return;
          if(found.results.length)plans.push({t,results:found.results,token:found.results_token,...advanceCup(t,found.results)});
          held.push(...found.held.map(h=>({t,event:h.event,head:t.name+"　"+h.event+"　"+h.round_label,title:h.people.join(" 対 "),reason:h.reason})));
        } catch(err) {
          if(version!==run || !dialog.open)return;
          if(/ログイン/u.test(err.message)){state.textContent=err.message;return;}
          held.push({t,title:t.name,reason:err.message});
        }
      }
      hold.hidden=!held.length;
      hold.querySelector("summary").textContent="登録せず確認に回す試合　"+held.length+"件";
      hold.querySelector("ul").replaceChildren(...held.map(h=>{
        const row=node("li"),link=node("a",h.title);
        link.href="?"+new URLSearchParams({tournament:h.t.id,...(h.event?{event:h.event,view:"ready"}:{}),year:year.value,kind:filter.value});
        if(h.head)row.append(node("small",h.head));
        row.append(link,node("div",h.reason));
        return row;
      }));
      if(plans.length)countPlans();
      else state.textContent="まとめて登録できる試合はありません。"+(held.length?"確認が必要な試合は、下の一覧から開けます。":"");
    }
    async function commitAdvance() {
      if(saving)return;
      const chosen=plans.filter(p=>p.check.checked && !p.done);
      let saved=0,failed=0;
      saving=true;commit.disabled=true;$("advanceBack").disabled=true;dialog.scrollTop=0;
      for(const p of plans)p.check.disabled=true;
      for(const [i,p] of chosen.entries()) {
        state.textContent="登録しています…　"+(i+1)+"／"+chosen.length;
        try {
          saved+=(await request(endpoint(p.t),"POST",{decided:true,attested:true,results_token:p.token,...(i?{}:{backup:true})})).results.length;
          p.done=true;p.box.remove();
        } catch(err) {
          failed++;
          const note=node("p",err.message);note.className="error";note.setAttribute("role","alert");p.box.append(note);
        }
      }
      saving=false;$("advanceBack").disabled=false;
      const done=saved+"試合の勝敗を登録しました。";
      try{({items}=await request("/api/admin/historical-ledgers"));render();}catch{}
      $("message").textContent=done;
      $("message").classList.add("ok");
      if(failed)state.textContent=done+failed+"大会は登録できませんでした。戻ってから、もう一度お試しください。";
      else dialog.close();
    }
    $("hqAdvanceOpen").onclick=previewAdvance;
    commit.onclick=commitAdvance;
    dialog.addEventListener("cancel",e=>{if(saving)e.preventDefault();});

    // 選手IDをまとめて照合する。選手DBから見つかった人(found)も、運営が確かめた一覧(Excel)の人(listed)も、同じ画面で確かめて保存する。
    // 氏名を含むので一覧とは別に読み、上級管理者でログインしていなければ何も出さない。
    const peopleUrl="/api/admin/historical-ledgers/people",peopleDialog=$("peopleReview"),link=$("peopleCommit"),peopleState=$("peopleStatus"),peopleHold=$("peopleHold");
    const distant=p=>p.links.some(l=>l.evidence?.days>730), amount=list=>list.reduce((n,p)=>n+p.links.length,0);
    const headcount=list=>new Set(list.map(p=>p.id)).size+"人・"+amount(list)+"枠分";
    const nextStep=()=>items.some(registrableIn)?"続けて、勝敗をまとめて登録できます。":"";
    const found={title:"選手IDをまとめて照合",intro:"原本と同じ氏名の人が、選手DBに1人だけいる枠です。違う人が含まれていたら、チェックを外してください。",
      commit:"この内容で照合",empty:"照合する人を選んでください。",people:[],held:[],token:"",
      summary:chosen=>headcount(chosen)+"を照合します。選手の現在の所属と、登録済みの勝敗は変わりません。",
      groups() {
        const sure=this.people.filter(p=>!p.step),far=sure.filter(distant).length;
        return [["ほかの大会にも同じ所属で出ている人",far && far<sure.length?"根拠の大会が2年以上離れている"+far+"人を先に並べています。":"",sure],
          ["進学で学校が変わったとみられる人","学校の種類と年度から見た学年は合いますが、当時の学校で出た記録はありません。照合する場合は選んでください。",this.people.filter(p=>p.step)]];
      },
      save() {
        return request(peopleUrl,"POST",{attested:true,token:this.token,except:this.people.filter(p=>!p.step && !p.on).map(p=>p.id),step:this.people.filter(p=>p.step && p.on).map(p=>p.id)});
      },
      report:r=>r.people+"人・"+r.slots+"枠分の選手IDを照合しました。"+nextStep()};
    const listed={title:"確かめた一覧から登録",intro:"一覧の「登録」に○を付けた人です。保存の前に、自動でバックアップを取ります。",
      commit:"この内容で登録",people:[],held:[],done:0,token:"",file:null,
      get empty() {
        return this.people.length?"登録する人を選んでください。":this.done?"一覧の"+this.done+"人は登録済みです。":"登録できる人がいません。理由は下で確認できます。";
      },
      summary(chosen) {
        return headcount(chosen)+"を登録します。新しく選手IDを発行するのは"+chosen.filter(p=>!p.number).length+"人で、非公開で登録します。"+
          (this.done?"登録済みの"+this.done+"人は変わりません。":"");
      },
      groups() {
        return [["新しく選手IDを発行する人","選手DBに同じ氏名の人がいないか、別人と確かめた人です。当時の所属は、開催日ごとの記録として残します。",this.people.filter(p=>!p.number)],
          ["選手DBにいる人と照合する人","一覧に選手IDが入っている人です。",this.people.filter(p=>p.number)]];
      },
      send(fields) {
        const body=new FormData();
        body.append("file",this.file,"list.xlsx");
        for(const [name,value] of Object.entries(fields))body.append(name,value);
        return request(peopleUrl+"-list","POST",body);
      },
      save() { return this.send({attested:"true",token:this.token,except:JSON.stringify(this.people.filter(p=>!p.on).map(p=>p.key))}); },
      report:r=>(r.created?r.created+"人に選手IDを発行し、":"")+r.people+"人・"+r.slots+"枠分を照合しました。"+nextStep()};
    let source=found,groups=[],linking=false;
    async function loadPeople() {
      let plan={links:[]},problem="",owner=true;
      try{plan=await request(peopleUrl,"POST",{});}catch(err){owner=!/ログイン/u.test(err.message);if(owner)problem=err.message;}
      const before=new Map(found.people.map(p=>[p.key,p.on])),rows=new Map();
      for(const l of plan.links) {
        const key=l.id+(l.step?"+":"");
        if(!rows.has(key))rows.set(key,{key,id:l.id,step:l.step,number:l.number,name:l.player,team:l.current,links:[],on:before.get(key) ?? !l.step});
        rows.get(key).links.push(l);
      }
      found.people=[...rows.values()].sort((a,b)=>distant(b)-distant(a) || a.team.localeCompare(b.team,"ja") || a.name.localeCompare(b.name,"ja"));
      found.token=plan.token;
      $("hqPeople").hidden=!found.people.length && !problem;
      $("hqPeopleOpen").hidden=!found.people.length;
      $("hqPeopleCount").textContent=problem || "全大会で、選手DBの本人とみられる未照合の人　"+headcount(found.people);
      $("hqListed").hidden=!owner;
    }
    async function loadListed() {
      const before=new Map(listed.people.map(p=>[p.key,p.on]));
      const plan=await listed.send({});
      listed.people=plan.people.map(p=>({...p,id:p.id || p.key,on:before.get(p.key) ?? true,
        team:p.number?p.current:[...new Set(p.links.map(l=>l.team).filter(Boolean))].join("／")}));
      Object.assign(listed,{held:plan.held,done:plan.done,token:plan.token});
    }
    const linkRow=l=>{
      const row=node("li"),e=l.evidence;
      row.append(node("small",[l.day,l.title,l.event].join("　")),
        node("span","原本　"+(l.player===undefined || norm(l.name)!==norm(l.player)?l.name+"　":"")+(l.team || "所属の記載なし")));
      if(l.player!==undefined)row.append(node("span","根拠　"+(!e?"選手の統合で本人と確認済み":
        e.days===0 && e.title===l.title?"同じ大会の別の種目（"+e.team+"）":e.day+"　"+e.title+"（"+e.team+"）")));
      return row;
    };
    function personRow(p) {
      const who=node("span",p.name);
      who.append(node("small",[p.number && "ID "+p.number,p.team,p.listed && norm(p.listed)!==norm(p.name) && "一覧の氏名は "+p.listed].filter(Boolean).join("　")));
      const row=choice(who,p.links.length+"枠分",source===found?"大会と根拠":"出場した大会",()=>{p.on=p.check.checked;countPeople();},()=>p.links.map(linkRow));
      p.check=row.check;showChoice(p);
      return row.box;
    }
    const unsure=p=>p.step && source.people.some(x=>!x.step && x.id===p.id && !x.on);
    function showChoice(p) {
      if(unsure(p))p.on=false;
      if(p.check){p.check.checked=p.on;p.check.disabled=linking || unsure(p);}
    }
    function countPeople() {
      source.people.forEach(showChoice);
      for(const g of groups) {
        const on=g.members.filter(p=>p.on).length;
        g.check.checked=on===g.members.length;g.check.indeterminate=on>0 && on<g.members.length;g.check.disabled=linking;
      }
      const chosen=source.people.filter(p=>p.on);
      peopleState.textContent=chosen.length ? source.summary(chosen) : source.empty;
      link.disabled=!chosen.length;
    }
    function fillPeople() {
      for(const p of source.people)p.check=null;
      groups=source.groups().filter(([,,members])=>members.length).map(([title,note,members])=>{
        const {box,check}=choice(node("span",title),headcount(members),"1人ずつ確かめる",()=>{for(const p of members)p.on=check.checked;countPeople();},()=>members.map(personRow));
        if(note)box.children[0].after(node("p",note));
        return {members,check,box};
      });
      $("peopleItems").replaceChildren(...groups.map(g=>g.box));
      peopleHold.hidden=!source.held.length;
      peopleHold.querySelector("summary").textContent="登録しない人と枠　"+source.held.length+"件";
      peopleHold.querySelector("ul").replaceChildren(...source.held.map(h=>{
        const row=node("li");
        row.append(node("small","候補番号 "+h.key+"　"+h.entries+"枠分"),node("span",h.name),node("div",h.reason));
        return row;
      }));
      countPeople();
    }
    function showPeople(next) {
      source=next;groups=[];peopleHold.hidden=true;link.disabled=true;
      $("peopleReviewTitle").textContent=next.title;$("peopleIntro").textContent=next.intro;link.textContent=next.commit;
      $("peopleItems").replaceChildren();
      peopleDialog.showModal();
    }
    async function commitPeople() {
      if(linking)return;
      const now=source;
      let done,failed="";
      linking=true;countPeople();link.disabled=true;$("peopleBack").disabled=true;peopleDialog.scrollTop=0;
      peopleState.textContent="保存しています…";
      try{done=await now.save();}catch(err){failed=err.message;}
      if(done) {
        try{({items}=await request("/api/admin/historical-ledgers"));render();}catch{}
        $("message").textContent=now.report(done);
        $("message").className="ok";
      }
      await loadPeople();
      if(!done && now===listed)try{await loadListed();}catch{}
      linking=false;$("peopleBack").disabled=false;
      if(done)peopleDialog.close();
      else{fillPeople();peopleState.textContent=failed;}
    }
    $("hqPeopleOpen").onclick=()=>{showPeople(found);fillPeople();};
    $("hqListedOpen").onclick=()=>$("hqListedFile").click();
    $("hqListedFile").onchange=async e=>{
      const file=e.target.files[0];
      if(!file)return;
      showPeople(listed);
      peopleState.textContent="一覧を確認しています…";
      listed.people=[];listed.held=[];
      try {
        // 確認のあとでExcelを保存し直しても、確かめた内容のまま登録できるように、ここで読み切る。
        listed.file=new Blob([await file.arrayBuffer()]);
        await loadListed();
        if(source===listed && peopleDialog.open)fillPeople();
      } catch(err){if(source===listed)peopleState.textContent=err.message;}
      e.target.value="";
    };
    link.onclick=commitPeople;
    peopleDialog.addEventListener("cancel",e=>{if(linking)e.preventDefault();});
    year.onchange=filter.onchange=search.oninput=render;
    $("idQueue").hidden=false;
    render();
    loadPeople();
    window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});
  }
  // 選んだ回戦の入力状態を持つ。確認画面には保存できると判定した行と保留理由を表示する。
  function create({$,key,review,onSaved,correctOpponent,openIdentity,openSaved,openBracketReview,beforeNavigation}) {
    const storageKey="ktta.historical.batch:"+key;
    const draft=new Map(), errors=new Map(), imageHints=new Map();
    let ledger, slots=new Map(), round="", pending, sending=false;
    let workflow="focus", activeEntry="", visibleEntries=[], lastFilter=$("batchFilter").value;
    let previewReturn=null;
    const focusMode=()=>workflow==="focus" && $("batchFilter").value!=="slots";
    const canNavigate=()=>!sending && (!beforeNavigation || beforeNavigation());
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
    function matchRevision(c,winner) {
      if(!c)return;
      const loser=c.slot_a===winner?c.slot_b:c.slot_a;
      const revisions=[slots.get(winner)?.identity_revision,slots.get(loser)?.identity_revision];
      if(revisions.every(Boolean))return [c.round,...revisions];
    }
    const decidedLabel=c=>c.decided_kind==="walkover"?"不戦勝確定":"勝者確定";
    const suggested=c=>{
      if(c.decided_winner_slot) {
        const slot=c.decided_winner_slot, fromImage=imageHints.get(c.candidate_no);
        if(fromImage && fromImage!==slot)return {text:"資料間で勝者が一致しません"};
        return {slot,decided:true,text:decidedLabel(c)};
      }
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
    const resultKind=(c,slot)=>c.decided_winner_slot===slot ? c.decided_kind : c.walkover_winner_slot===slot ? "walkover" : "played";
    const setView=view=>{
      $("batchGrid").dataset.view=view;
      $("batchMatchesView").setAttribute("aria-pressed",String(view==="matches"));
      $("batchSourceView").setAttribute("aria-pressed",String(view==="source"));
    };
    $("batchMatchesView").onclick=()=>{if(!sending)setView("matches");};
    $("batchSourceView").onclick=()=>{if(!sending)setView("source");};
    const crossRound=()=>["unlinked","blocked","linkedSaved","ready","slots"].includes($("batchFilter").value);
    $("batchFilter").onchange=()=>{
      if(!canNavigate()){$("batchFilter").value=lastFilter;return;}
      activeEntry="";notice("");render();
    };
    function changeWorkflow(mode) {
      if(mode===workflow || !canNavigate())return;
      workflow=mode;activeEntry="";setView("matches");notice("");render();
    }
    $("batchFocusMode").onclick=()=>changeWorkflow("focus");
    $("batchRoundMode").onclick=()=>changeWorkflow("round");
    $("slotSearch").oninput=()=>render();
    const tag=(label,state)=>{
      const n=make("span","hb-tag",label);n.dataset.state=state;return n;
    };
    const action=(id,label,click)=>{
      const b=button(label,click);b.dataset.hbFocus=id;return b;
    };
    function choice({slot,name,team,winner,decided,kind,click,key,disabled,identity}) {
      const b=button("",click,"hb-choice");
      b.disabled=disabled;b.dataset.hbFocus=key;
      if(identity)b.setAttribute("aria-haspopup","dialog");
      else b.setAttribute("aria-pressed",String(winner));
      if(identity || decided)b.dataset.winner=String(!!(winner || decided));
      const result=kind==="walkover" ? (winner || decided?"不戦勝":"不戦敗") : winner || decided?"勝":"";
      b.setAttribute("aria-label",`${name}${slot?`、枠${slot}`:""}${team?`、${team}`:""}${kind==="walkover"?`、${result}`:decided?"、勝者確定":""}${identity?"、選手IDを照合":""}`);
      const contents=make("span","hb-person");
      contents.append(make("strong","",name),make("small","",team));
      b.append(make("span","hb-number",slot==null?"":String(slot)),contents,make("span","hb-win",result));
      return b;
    }
    const incompleteMatch=m=>m.identity_pending===true;
    const needsReentry=m=>m.review_state==="recheck" && !m.bracket_outcome;
    function renderSaved(m) {
      const row=make("li","hb-row"), head=make("div","hb-rowhead"), pair=make("div","hb-choices");
      row.dataset.saved=m.id;
      const incomplete=incompleteMatch(m);
      const needsReview=needsReentry(m);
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
        if(!needsReview && m.identity_direct) {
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
      const previous=draft.get(no);
      if(previous?.winner_slot===slot && previous.kind===kind)return;
      const nextDraft={candidate_no:no,winner_slot:slot,kind,verified_kind:true,expected_match:matchRevision(c,slot)};
      if(kind==="played" && c.source_games_winner_slot===slot && Array.isArray(c.source_games)) {
        [nextDraft.winner_sets,nextDraft.loser_sets]=c.source_games;
      }
      draft.set(no,nextDraft);
      errors.delete(no);
      const next=downstream(c,slot);
      const saved=kind==="walkover"?"不戦勝で下書きに追加しました。":"通常試合で下書きに追加しました。";
      notice(saved+(next?` 次の対戦候補は${roundLabel(next.round)}（対戦 ${next.candidate_no}）です。`:""));
      saveDraft();render();
    }
    function scoreInput(value, requireAnswer) {
      const row={candidate_no:value.candidate_no,winner_slot:value.winner_slot,kind:value.kind};
      if(value.verified_kind===true)row.verified_kind=true;
      if(value.evidence)row.evidence=value.evidence;
      if(value.expected_match)row.expected_match=value.expected_match;
      if(value.kind==="walkover")return {row};
      if(value.no_games===true)return {row:{...row,winner_sets:null,loser_sets:null}};
      const won=String(value.winner_sets ?? "").trim(), lost=String(value.loser_sets ?? "").trim();
      if(!won && !lost) return requireAnswer ? {error:"ゲーム数を入力するか、原本に記載がないことを選んでください。"} : {row};
      if(!won || !lost) return {error:"両方のゲーム数を入力してください。",field:won?"loser_sets":"winner_sets"};
      if(!/^\d$/.test(won) || !/^\d$/.test(lost)) {
        return {error:"ゲーム数は0〜9の整数で入力してください。",field:/^\d$/.test(won)?"loser_sets":"winner_sets"};
      }
      const winner_sets=Number(won),loser_sets=Number(lost);
      if(winner_sets<=loser_sets) {
        return {error:`勝者に選んだ枠${value.winner_slot}のゲーム数が、相手より多くなるように入力してください。`,
          field:"winner_sets",reversed:winner_sets<loser_sets};
      }
      return {row:{...row,winner_sets,loser_sets}};
    }
    function disagreesWithSource(c,row) {
      return !!row && row.kind==="played" && Object.hasOwn(row,"winner_sets") &&
        c.source_games_winner_slot===row.winner_slot && Array.isArray(c.source_games) &&
        (row.winner_sets!==c.source_games[0] || row.loser_sets!==c.source_games[1]);
    }
    function renderResultFields(c,value,order,focused=false) {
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
        if(focused)focusActive(no+"-"+value.winner_slot);
        else $("batchRows").querySelector(`[data-candidate="${no}"] .hb-choice`)?.focus({preventScroll:true});
      });
      undo.disabled=sending;fields.append(label,undo);
      const warning=make("p","sub hb-score-warning");
      warning.id="score-message-"+no;
      warning.setAttribute("aria-live","polite");
      const differentWinner=c.advanced_slots.length>1 || (c.source_winner_slot && c.source_winner_slot!==value.winner_slot);
      const needsNote=value.kind==="walkover" ? c.walkover_winner_slot!==value.winner_slot :
        c.walkover_winner_slot || (c.result_kind_pending && c.walkover_note);
      const noteLabel=make("label","hb-result-evidence","原本の確認メモ");
      const note=make("input");note.type="text";note.maxLength=240;note.value=value.evidence || "";note.disabled=sending;
      note.setAttribute("aria-describedby",warning.id);
      note.placeholder=value.kind==="walkover"?"例　原本2ページ、枠12に取り消し線あり":"原本で確認した勝者やゲーム数の記載";
      noteLabel.append(note);
      const inputs=new Map();
      let swap, omit;
      const preview=focused ? button("登録内容を確認",()=>{
        const {checked,needsMemo}=updateControls();
        if(checked.error)(inputs.get(checked.field) || inputs.values().next().value)?.focus();
        else if(needsMemo)note.focus();
        else previewBatch([checked.row]);
      },"primary hb-match-preview") : null;
      if(preview) {
        preview.dataset.hbFocus="score-preview-"+no;preview.disabled=sending;
      }
      const updateControls=()=>{
        const checked=scoreInput(value,focused);
        const differentScore=disagreesWithSource(c,checked.row);
        noteLabel.hidden=!(needsNote || differentWinner || differentScore);
        note.required=!noteLabel.hidden;
        const needsMemo=note.required && !value.evidence?.trim();
        warning.textContent=checked.error || (needsMemo ? (differentScore ?
          "原本メモのゲーム数（"+c.source_games.join("－")+"）と異なります。原本の確認メモを入力してください。" :
          "原本の確認メモを入力してください。") : "");
        warning.classList.toggle("error",!!checked.field || !!needsMemo);
        for(const [field,input] of inputs) {
          input.setValue(value.no_games?"":value[field]);
          input.element.setAttribute("aria-invalid",String(checked.field===field));
        }
        note.setAttribute("aria-invalid",String(!checked.error && needsMemo));
        if(omit)omit.setAttribute("aria-pressed",String(value.no_games===true));
        if(swap)swap.hidden=!checked.reversed;
        return {checked,needsMemo};
      };
      const saveScores=()=>{
        errors.delete(no);saveDraft();updateControls();
      };
      note.oninput=()=>{value.evidence=note.value;saveScores();};
      if(value.kind==="played") {
        const games=make("div","hb-game-fields");
        const counts=make("div","hb-game-counts");
        for(const slot of order) {
          const winner=slot===value.winner_slot;
          const field=winner?"winner_sets":"loser_sets";
          const input=gameCount(field+"-"+no,`枠${slot}（${winner?"勝者":"敗者"}）のゲーム数`,{
            disabled:sending,onSelect:count=>{value[field]=count;value.no_games=false;saveScores();},
          });
          input.element.setAttribute("aria-describedby",warning.id);
          counts.append(input.element);inputs.set(field,input);
        }
        omit=button("原本にゲーム数の記載なし",()=>{
          value.no_games=!value.no_games;
          saveScores();
        },"quiet hb-no-games");
        omit.disabled=sending;
        swap=button("左右のゲーム数を入れ替える",()=>{
          [value.winner_sets,value.loser_sets]=[value.loser_sets,value.winner_sets];
          saveScores();
          if(preview)preview.focus({preventScroll:true});
          else inputs.get("winner_sets").focus();
        });
        swap.disabled=sending;
        games.append(counts,omit);
        fields.append(games);
      }
      fields.append(noteLabel,warning);
      if(swap)fields.append(swap);
      if(preview)fields.append(preview);
      updateControls();
      return fields;
    }
    // 勝者が決まっている対戦は、選び直さずに登録内容の確認へ進む。
    function quickResult(c,hint) {
      const walkover=hint.slot && resultKind(c,hint.slot)==="walkover";
      if(!hint.decided && !walkover)return [];
      const kind=walkover?"walkover":"played";
      const register=action(kind+"-"+c.candidate_no,walkover?"不戦勝を登録":"この勝敗を登録",
        ()=>previewBatch([{candidate_no:c.candidate_no,winner_slot:hint.slot,kind}],walkover));
      register.disabled=sending;return [register];
    }
    function renderCandidate(c) {
      const no=c.candidate_no, row=make("li","hb-row"), head=make("div","hb-rowhead"), pair=make("div","hb-choices");
      row.dataset.candidate=String(no);
      const blocked=unlinked(c), value=draft.get(no), hint=suggested(c);
      head.append(make("h3","",(crossRound()?roundLabel(c.round)+"　":"")+`対戦 ${no}`));
      if(value) head.append(tag(value.kind==="walkover"?"不戦勝・下書き":"下書き","draft"));
      else if(hint.decided) head.append(tag(hint.text,"hint"));
      else if(hint.slot) head.append(tag(c.walkover_winner_slot?"棄権の記録あり":"勝者候補あり","todo"));
      if(blocked.length) head.append(tag("ID未照合","hold"));
      // 原本や送信データの枠順は変えず、根拠のある候補だけを左に置く。
      const order=hint.slot===c.slot_b ? [c.slot_b,c.slot_a] : [c.slot_a,c.slot_b];
      for(const slot of order){
        const s=slots.get(slot), chosen=value?.winner_slot===slot;
        const settled=!value && hint.decided;
        pair.append(choice({slot,name:names(s)||`枠${slot}`,team:teams(s),winner:chosen,decided:settled && hint.slot===slot,
          kind:settled?c.decided_kind:value?.kind,
          disabled:!!blocked.length || !!ledger.issues.length || sending,key:`${no}-${slot}`,
          click:()=>{if(!chosen)selectResult(c,slot,resultKind(c,slot));}}));
      }
      const foot=make("div","hb-rowfoot");
      const next=value && downstream(c,value.winner_slot);
      const waiting=hint.decided && blocked.length ? "IDがそろうと勝敗を登録します" : "";
      const source=make("p","sub",[waiting || (hint.text && (hint.slot?`${hint.text}：${names(slots.get(hint.slot))}`:hint.text)),
        next?`${roundLabel(next.round)}の対戦 ${next.candidate_no}に進出候補`:""].filter(Boolean).join(" / "));
      if(c.source)source.title=c.source;
      foot.append(source);
      if(blocked.length) {
        for(const slot of order.filter(n=>blocked.includes(n)))foot.append(action(`identity-${no}-${slot}`,`枠${slot}のID照合`,e=>openIdentity(slot,e.currentTarget)));
      } else if(!ledger.issues.length) {
        if(!value)foot.append(...quickResult(c,hint));
        const opponent=action("opponent-"+no,"対戦相手を訂正",()=>correctOpponent(c));
        opponent.disabled=sending;foot.append(opponent);
      }
      row.append(head,pair);
      if(value && !blocked.length && !ledger.issues.length)row.append(renderResultFields(c,value,order));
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
    const savedEntry=m=>({key:"saved:"+m.id,item:m,saved:true});
    const candidateEntry=c=>({key:"candidate:"+c.candidate_no,item:c,saved:false});
    function focusActive(key) {
      const title=$("batchRows").querySelector("[data-hb-match-title]");
      const field=key && $("batchRows").querySelector("[data-hb-focus='"+CSS.escape(String(key))+"']");
      (field || title)?.focus({preventScroll:true});
      (field || title)?.scrollIntoView({block:"nearest"});
    }
    function openEntry(entry) {
      if(!canNavigate())return;
      activeEntry=entry.key;notice("");render();focusActive();
    }
    function nextEntry() {
      const remaining=visibleEntries.filter(entry=>entry.key!==activeEntry &&
        (!entry.saved || needsReentry(entry.item) || incompleteMatch(entry.item)));
      const index=visibleEntries.findIndex(entry=>entry.key===activeEntry);
      const after=visibleEntries.slice(index+1).find(entry=>remaining.includes(entry));
      const next=after || remaining[0];
      if(next)openEntry(next);
      else notice("この表示に、ほかに入力・照合が必要な試合はありません。");
    }
    function focusedHeader(row,label,no,statuses) {
      row.classList.add("hb-focused-row");
      const head=make("div","hb-match-head"), group=make("div","hb-match-heading");
      if(label)group.append(make("span","sub",label));
      const title=make("h3","",no);title.tabIndex=-1;title.dataset.hbMatchTitle="";
      const status=make("div","hb-match-status");status.append(...statuses);
      group.append(title);head.append(group,status);row.append(head);
    }
    function sourceMemo(text) {
      const memo=make("details","hb-source-memo");
      memo.append(make("summary","","原本メモ"),make("p","",text));
      return memo;
    }
    function laneNames(first,partner) {
      const title=make("div","hb-lane-name");
      for(const name of [first,partner].filter(Boolean))title.append(make("span","",name));
      return title;
    }
    function focusedCandidate(c) {
      const row=make("li","hb-row"), value=draft.get(c.candidate_no), blocked=unlinked(c), hint=suggested(c);
      const missing=blocked.reduce((sum,slot)=>sum+(slots.get(slot)?.identity_missing || 1),0);
      row.dataset.candidate=String(c.candidate_no);
      focusedHeader(row,roundLabel(c.round),"第"+c.candidate_no+"試合",[
        value ? tag("下書き","draft") : tag("未登録","todo"),
        missing ? tag("ID未照合 "+missing+"人","hold") : tag("ID照合済み","saved"),
      ]);
      const board=make("div","hb-scoreboard");
      const order=hint.slot===c.slot_b?[c.slot_b,c.slot_a]:[c.slot_a,c.slot_b];
      for(const number of order) {
        const s=slots.get(number), missingId=blocked.includes(number), chosen=value?.winner_slot===number;
        const settled=!value && hint.decided && hint.slot===number;
        const side=make("section","hb-lane");side.dataset.chosen=String(chosen || settled);
        const label=make("div","hb-lane-head");
        label.append(make("strong","","枠"+number));
        if(chosen)label.append(tag("下書きの勝者","draft"));
        else if(hint.slot===number)label.append(tag(settled?hint.text:resultKind(c,number)==="walkover"?"不戦勝候補":"勝者候補","hint"));
        side.append(label,laneNames(s?.display_main_name || s?.name || "氏名未確認",s?.display_partner_name || s?.partner_name),
          make("div","hb-lane-team",teams(s)||"所属の記載なし"));
        if(missingId){
          const partial=s?.partner_name && s.identity_missing===1;
          const detail=partial ? (s.number?"相方のみ未照合":"先頭の選手のみ未照合") : "ID未照合";
          const block=make("div","hb-lane-id");
          const pick=action("identity-"+c.candidate_no+"-"+number,"候補を見る",e=>openIdentity(number,e.currentTarget));
          pick.setAttribute("aria-label","枠"+number+"のID照合");pick.disabled=sending || !s;
          block.append(tag(detail,"hold"),pick);side.append(block);
        } else {
          const numbers=[s.number,s.partner_number].filter(Boolean);
          if(numbers.length)side.append(make("p","hb-lane-id sub","ID "+numbers.join(" / ")));
        }
        if(!blocked.length && !ledger.issues.length) {
          const win=action(c.candidate_no+"-"+number,chosen?"勝者に選択済み":"勝者に選ぶ",
            ()=>selectResult(c,number,resultKind(c,number)));
          win.classList.add("hb-lane-win");
          win.setAttribute("aria-pressed",String(chosen));
          win.setAttribute("aria-label",(names(s)||"")+"、枠"+number+"を勝者に選ぶ");
          win.disabled=sending;side.append(win);
        }
        board.append(side);
      }
      row.append(board);
      if(c.source || hint.text)row.append(sourceMemo(c.source || hint.text));
      const result=make("div","hb-match-result");
      result.append(make("h4","","試合結果"));
      if(ledger.issues.length)result.append(make("p","hb-lock-note","台帳の注意事項を確認してください。"));
      else if(missing)result.append(make("p","hb-lock-note",missing+"人のIDを照合すると、"+
        (hint.decided?(c.decided_kind==="walkover"?"この不戦勝を登録します。":"この勝敗を登録します。"):"勝者とゲーム数を入力できます。")));
      else if(value)result.append(renderResultFields(c,value,order,true));
      else if(!hint.decided)result.append(make("p","sub","原本で確認した勝者を選んでください。"));
      if(!value && c.decided_hold)result.append(make("p","sub","勝者は要確認："+c.decided_hold));
      if(errors.has(c.candidate_no))result.append(make("p","error hb-result-error",errors.get(c.candidate_no)));
      const foot=make("div","hb-rowfoot");
      const advance=value && downstream(c,value.winner_slot);
      if(advance)foot.append(make("p","sub",roundLabel(advance.round)+"の対戦 "+advance.candidate_no+"に進出候補"));
      if(!blocked.length && !ledger.issues.length) {
        if(!value)foot.append(...quickResult(c,hint));
        const opponent=action("opponent-"+c.candidate_no,"対戦相手を訂正",()=>{if(canNavigate())correctOpponent(c);});
        opponent.disabled=sending;foot.append(opponent);
      }
      foot.append(action("next-match","次の試合へ",nextEntry));result.append(foot);row.append(result);
      return row;
    }
    function focusedSaved(m) {
      const row=make("li","hb-row"), board=make("div","hb-scoreboard");
      const recheck=needsReentry(m), missing=incompleteMatch(m);
      const bracket=!!(m.bracket_reentry || m.bracket_outcome);
      const score=m.bracket_outcome==="both_withdrew"?"両者棄権":m.bracket_outcome==="unopposed"?"対戦なしで進出":
        m.is_walkover?"不戦勝":m.winner_sets>0?m.winner_sets+"－"+m.loser_sets:"ゲーム数の記載なし";
      row.dataset.saved=m.id;
      const statuses=[recheck?tag("未登録","todo"):tag("登録済み","saved")];
      if(missing)statuses.push(tag("ID未照合","hold"));
      else if(!bracket)statuses.push(tag("ID照合済み","saved"));
      focusedHeader(row,roundLabel(m.round),m.match_no?"第"+m.match_no+"試合":"対戦結果",statuses);
      for(const [index,side] of ["winner","loser"].entries()) {
        const player="player"+(index+1), lane=make("section","hb-lane");
        const laneTitle=make("div","hb-lane-head"), number=m[side+"_slot"];
        const label=bracket ? "選手"+(index+1) : index===0 ? "勝者側" : "敗者側";
        laneTitle.append(make("strong","",number?"枠"+number:label));
        if(!bracket && !recheck) {
          const decision=(m.is_walkover?"不戦":"")+(index===0?"勝":"敗");
          laneTitle.append(tag(decision,index===0?"saved":"todo"));
        }
        lane.dataset.chosen=String(!bracket && !recheck && index===0);
        const team=bracket ? m[player+"_team"] : m[side+"_display_team"] ?? m[side+"_team"];
        const first=bracket ? m[player+"_name"] : m[side+"_display_main_name"] || m[side+"_name"] || matchNames(m,side);
        const partner=bracket ? "" : m[side+"_display_partner_name"] || m["historical_"+side+"_partner_name"];
        lane.append(laneTitle,laneNames(first,partner),
          make("div","hb-lane-team",team || "所属の記載なし"));
        board.append(lane);
      }
      row.append(board);
      if(m.review_note)row.append(sourceMemo(m.review_note));
      const result=make("div","hb-match-result"), foot=make("div","hb-rowfoot");
      if(!recheck) {
        result.append(make("h4","","登録された結果"),make("strong","hb-saved-score",score));
        if(m.advancing)result.append(make("p","sub","進出者 "+m.advancing));
      }
      if(m.bracket_reentry)foot.append(button("結果を再入力",()=>openBracketReview(m)));
      else if(recheck && m.identity_editable)foot.append(action("saved-detail-"+m.id,
        "結果を再入力",e=>openSaved(m,null,false,e.currentTarget)));
      else if(m.identity_direct)foot.append(action("saved-identity-"+m.id,
        missing?"選手IDだけを照合":"選手IDだけを訂正",e=>openSaved(m,null,true,e.currentTarget)));
      else if(m.identity_bulk && missing)foot.append(action("saved-detail-"+m.id,
        "選手IDを照合",e=>openSaved(m,null,false,e.currentTarget)));
      else if(missing)result.append(make("p","sub","大会の試合管理から選手を確認してください。"));
      foot.append(action("next-match","次の試合へ",nextEntry));result.append(foot);row.append(result);
      return row;
    }
    function renderQueue(entries) {
      $("batchQueue").hidden=!focusMode();
      $("batchQueueCount").textContent=entries.length+"試合";
      $("batchQueueList").replaceChildren(...($("batchQueue").hidden ? [] : entries.map(entry=>{
        const {item,saved}=entry, row=make("li","");
        const link=button("",()=>openEntry(entry),"hb-queue-item");
        link.dataset.entry=entry.key;link.dataset.hbFocus=entry.key;
        link.setAttribute("aria-current",String(activeEntry===entry.key));
        const heading=make("span","hb-queue-no",String((saved?item.match_no:item.candidate_no) || "結果"));
        const details=make("span","hb-queue-detail");
        const left=saved?(item.bracket_outcome?item.player1_name:matchNames(item,"winner")):names(slots.get(item.slot_a));
        const right=saved?(item.bracket_outcome?item.player2_name:matchNames(item,"loser")):names(slots.get(item.slot_b));
        details.append(make("small","",roundLabel(item.round)),make("strong","",[left,right].filter(Boolean).join(" / ")));
        const missing=saved?incompleteMatch(item):unlinked(item).length;
        let status=missing?"ID未照合":draft.has(item.candidate_no)?"下書き":"結果入力可";
        if(saved)status=needsReentry(item)?"再入力":missing?"登録済み・ID未照合":"登録済み";
        link.append(heading,details,tag(status,missing?"hold":saved?"saved":"hint"));
        row.append(link);return row;
      })));
    }
    function renderProgress(saved,unregistered,unlinked,people,ready,decided) {
      const kpi=(label,n,unit,type)=>{
        const panel=make("div","hb-progress-item");panel.dataset.type=type;
        const total=make("div","hb-progress-value");
        total.append(make("strong","",n),make("span","sub",unit));
        panel.append(make("small","",label),total);return panel;
      };
      const registered=kpi("結果を登録済み",saved," / "+(saved+unregistered)+"試合","saved");
      const meter=make("progress","hb-meter");
      meter.max=Math.max(1,saved+unregistered);meter.value=saved;
      meter.setAttribute("aria-label","結果の登録進捗");registered.append(meter);
      const missing=kpi("ID未照合",unlinked,"試合","hold");
      if(people)missing.append(make("small","sub","出場枠 "+people+"人分"));
      if(decided)missing.append(make("small","sub","勝者確定 "+decided+"試合"));
      $("batchProgress").replaceChildren(registered,missing,kpi("結果を入力できる",ready,"試合","ready"));
    }
    function render() {
      if(!ledger)return;
      const order=roundOrder(), filter=$("batchFilter").value, focused=focusMode();
      const focus=document.activeElement?.dataset?.hbFocus;
      const recheck=ledger.recheck || [];
      const saved=[...ledger.matches,...(ledger.bracket_records || [])];
      const found=[...new Set([...ledger.candidates,...saved,...recheck].map(m=>m.round))];
      const rank=value=>order.includes(value)?order.indexOf(value):order.length;
      found.sort((a,b)=>rank(a)-rank(b));
      if(!found.includes(round))round=found[0]||"";
      lastFilter=filter;
      $("batch").dataset.workflow=workflow;
      $("batchFocusMode").setAttribute("aria-pressed",String(workflow==="focus"));
      $("batchRoundMode").setAttribute("aria-pressed",String(workflow==="round"));
      $("batchTitle").textContent=workflow==="focus"?"試合の照合と結果入力":"回戦まとめ入力";
      $("batchRounds").hidden=workflow==="focus" || crossRound();
      $("batchRounds").replaceChildren(...($("batchRounds").hidden?[]:found.map(r=>{
        const b=button(roundLabel(r)||"回戦なし",()=>{
          if(!canNavigate())return;
          round=r;notice("");render();
        },"");
        b.dataset.hbFocus="round-"+found.indexOf(r);
        b.setAttribute("aria-current",String(r===round));
        b.append(make("small","",saved.filter(m=>m.round===r).length+" 登録済み"));
        return b;
      })));
      $("batchQuick").parentElement.hidden=workflow==="focus" || !["all","todo"].includes(filter);
      const unlinkedMatches=ledger.matches.filter(incompleteMatch);
      const missing=ledger.slots.filter(s=>s.identity_pending && s.disposition!=="absent" && s.result!=="欠場・取消");
      const people=missing.reduce((n,s)=>n+(s.identity_missing || 1),0);
      const blocked=ledger.candidates.filter(c=>unlinked(c).length);
      const corrections=recheck.filter(incompleteMatch);
      const resolved=ledger.candidates.filter(c=>!unlinked(c).length);
      const blockedTotal=blocked.length+corrections.length,linkedTotal=blockedTotal+unlinkedMatches.length;
      const labels={unlinked:"ID未照合 "+linkedTotal+"試合",blocked:"未登録・ID未照合 "+blockedTotal+"試合",
        linkedSaved:"登録済み・ID未照合 "+unlinkedMatches.length+"試合",ready:"未登録・ID照合済み "+resolved.length+"試合",
        slots:"未照合の出場枠 "+missing.length+"枠"};
      for(const o of $("batchFilter").options)if(labels[o.value])o.textContent=labels[o.value];
      $("slotFind").hidden=filter!=="slots";
      $("showUnlinked").hidden=!linkedTotal;
      $("showUnlinked").textContent="未照合の試合 "+linkedTotal+"件";
      $("showSlots").hidden=!missing.length;
      $("showSlots").textContent="未照合の出場枠 "+missing.length+"枠";
      $("identityRequired").hidden=!linkedTotal && !missing.length;

      const inRound=m=>focused || current(m);
      const unregistered=[...ledger.candidates.filter(inRound).map(candidateEntry),...recheck.filter(inRound).map(savedEntry)];
      let entries=[];
      if(filter==="unlinked")entries=[...blocked.map(candidateEntry),...corrections.map(savedEntry),...unlinkedMatches.map(savedEntry)];
      if(filter==="blocked")entries=[...blocked.map(candidateEntry),...corrections.map(savedEntry)];
      if(filter==="linkedSaved")entries=unlinkedMatches.map(savedEntry);
      if(filter==="ready")entries=resolved.map(candidateEntry);
      if(filter==="todo")entries=unregistered;
      if(filter==="saved")entries=saved.filter(inRound).map(savedEntry);
      if(filter==="all")entries=[...unregistered,...saved.filter(inRound).map(savedEntry)];

      let rows=[];
      visibleEntries=entries;
      if(filter==="slots") {
        const norm=value=>value.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
        const term=norm($("slotSearch").value);
        rows=missing.filter(s=>!term || norm([s.slot,names(s),s.name,s.partner_name,s.team,s.partner_team,teams(s)].join(" ")).includes(term)).map(renderSlot);
      } else if(focused) {
        visibleEntries=[...entries].sort((a,b)=>rank(a.item.round)-rank(b.item.round) ||
          Number(a.saved)-Number(b.saved) || (a.item.candidate_no || a.item.match_no || 0)-(b.item.candidate_no || b.item.match_no || 0));
        const pinned=[...ledger.candidates.map(candidateEntry),...recheck.map(savedEntry),...saved.map(savedEntry)].find(entry=>entry.key===activeEntry);
        const selected=pinned || visibleEntries.find(entry=>!entry.saved || needsReentry(entry.item)) || visibleEntries[0];
        if(selected){
          activeEntry=selected.key;
          if(!visibleEntries.some(entry=>entry.key===activeEntry))visibleEntries.unshift(selected);
          rows.push(selected.saved?focusedSaved(selected.item):focusedCandidate(selected.item));
        }
      } else rows=entries.map(entry=>entry.saved?renderSaved(entry.item):renderCandidate(entry.item));
      const keptMemo=$("batchRows").querySelector(".hb-source-memo[open]")?.closest("li");
      $("batchRows").replaceChildren(...(rows.length?rows:[make("li","hb-empty",filter==="slots"?"該当する未照合の出場枠はありません。":"該当する対戦はありません。")]));
      if(keptMemo && rows[0] && keptMemo.dataset.candidate===rows[0].dataset.candidate && keptMemo.dataset.saved===rows[0].dataset.saved) {
        const memo=rows[0].querySelector(".hb-source-memo");if(memo)memo.open=true;
      }
      renderQueue(visibleEntries);
      renderProgress(saved.length,ledger.candidates.length+recheck.length,linkedTotal,people,
        ledger.issues.length?0:resolved.length+recheck.length-corrections.length,blocked.filter(c=>suggested(c).decided).length);
      $("batchActions").hidden=focused;
      $("batchCounts").textContent="下書き "+draft.size+"件";
      $("batchQuick").disabled=sending||!!ledger.issues.length||!ledger.candidates.some(c=>quickEligible(c));
      $("batchImageQuick").hidden=!imageHints.size;
      $("batchImageQuick").disabled=sending||!!ledger.issues.length||!ledger.candidates.some(c=>imageEligible(c));
      $("batchPreview").disabled=sending||!draft.size||!!ledger.issues.length;
      $("batchIndividual").textContent=workflow==="focus"?"その他の入力・整備":ledger.has_roster?"個別入力・ID照合":"登録済みの明細";
      if(focus)[...$("batch").querySelectorAll("[data-hb-focus]")].find(el=>el.dataset.hbFocus===focus)?.focus({preventScroll:true});
    }
    const ready=c=>current(c)&&!unlinked(c).length&&!draft.has(c.candidate_no);
    const quickEligible=c=>ready(c)&&!!suggested(c).decided;
    const imageEligible=c=>ready(c)&&(suggested(c).decided || (!c.result_kind_pending&&!c.walkover_note))&&
      imageHints.has(c.candidate_no)&&suggested(c).slot===imageHints.get(c.candidate_no);
    function quick(pick,winner){
      const list=ledger.candidates.filter(pick).slice(0,128-draft.size);
      for(const c of list) {
        const slot=winner(c);
        draft.set(c.candidate_no,{candidate_no:c.candidate_no,winner_slot:slot,kind:resultKind(c,slot),
          expected_match:matchRevision(c,slot)});
      }
      notice(`${list.length}試合を下書きに追加しました。内容を確認するまで登録されません。`);
      saveDraft();render();
    }
    $("batchQuick").onclick=()=>quick(quickEligible,c=>c.decided_winner_slot);
    $("batchImageQuick").onclick=()=>quick(imageEligible,c=>imageHints.get(c.candidate_no));
    const resultLine=r=>{
      const winner=`${names(slots.get(r.winner_slot))}（枠${r.winner_slot}）`;
      const loser=`${names(slots.get(r.loser_slot))}（枠${r.loser_slot}）`;
      const cause=r.kind==="walkover" ? `不戦勝 ${winner}\n不戦敗 ${loser}` : `勝 ${winner}\n敗 ${loser}`;
      const games=r.kind==="walkover" ? "" : r.winner_sets>0 ? `\nゲーム数 ${r.winner_sets}－${r.loser_sets}` : "\nゲーム数の記載なし";
      return `${roundLabel(r.round)} 第${r.candidate_no}試合\n${cause}${games}${r.evidence ? "\n"+r.evidence : ""}`;
    };
    async function previewBatch(batch,singleWalkover=false,localHolds=[]) {
      if(sending)return;
      const previous=document.activeElement?.dataset?.hbFocus || "";
      batch=batch.map(row=>({...row,expected_match:row.expected_match ??
        matchRevision(ledger.candidates.find(c=>c.candidate_no===row.candidate_no),row.winner_slot)}));
      sending=true;render();
      try{
        const result=await review({batch,preview:true});
        pending={batch,result,singleWalkover,localHolds};
        for(const row of batch)errors.delete(row.candidate_no);
        const holds=[...result.hold,...localHolds];
        for(const row of holds)errors.set(row.candidate_no,row.reason);
        const items=$("batchReviewItems");items.replaceChildren();
        for(const [label,rows,format] of [["新規",result.add,resultLine],["登録済み",result.existing,resultLine],
          ["入力を見直す",holds,r=>`${roundLabel(r.round)} 対戦 ${r.candidate_no}：${r.reason}`]]){
          if((singleWalkover || focusMode()) && !rows.length)continue;
          items.append(make("h3","",`${label} ${rows.length}試合`));
          if(rows.length){const list=make("ul","");list.append(...rows.map(r=>make("li","hb-reviewed-match",format(r))));items.append(list);}
        }
        $("batchReviewTitle").textContent=singleWalkover?"不戦勝の登録確認":"登録内容の確認";
        $("batchReviewGuide").hidden=singleWalkover || !result.add.length;
        $("batchCommit").textContent=singleWalkover?"この不戦勝を登録":"原本を確認して登録";
        $("batchCommit").disabled=!result.add.length;
        $("batchWalkoverHint").hidden=!singleWalkover || !result.add.length;
        $("batchSaveMessage").textContent="";
        previewReturn={focused:focusMode(),key:previous};
        $("batchReview").showModal();
      }catch(e){notice(e.message,true);}
      finally{sending=false;render();}
    }
    $("batchReview").addEventListener("close",()=>{
      if(!previewReturn || sending)return;
      const {focused,key}=previewReturn;previewReturn=null;
      if(focused)focusActive(key);
      else $("batchPreview").focus({preventScroll:true});
    });
    for(const name of ["cancel","submit"])$("batchReview").addEventListener(name,e=>{if(sending)e.preventDefault();});
    $("batchPreview").onclick=()=>{
      const rows=[], holds=[];
      for(const value of draft.values()) {
        const checked=scoreInput(value,false);
        if(checked.error) {
          const candidate=ledger.candidates.find(c=>c.candidate_no===value.candidate_no);
          holds.push({candidate_no:value.candidate_no,round:candidate?.round,reason:checked.error});
        } else rows.push(checked.row);
      }
      if(rows.length)previewBatch(rows,false,holds);
      else if(holds.length) {
        for(const row of holds)errors.set(row.candidate_no,row.reason);
        notice("第"+holds[0].candidate_no+"試合　"+holds[0].reason,true);render();
      }
    };
    $("batchCommit").onclick=async()=>{
      if(!$("batchReview").open || !pending?.result.add.length || sending)return;
      sending=true;$("batchCommit").disabled=true;
      try{
        const out=await review({batch:pending.batch,batch_token:pending.result.batch_token,source_confirmed:true});
        for(const r of [...out.add,...out.existing])draft.delete(r.candidate_no);
        if(focusMode()) {
          const finished=[...out.add,...out.existing].find(r=>"candidate:"+r.candidate_no===activeEntry);
          const saved=finished && out.ledger.matches.find(m=>
            m.round===finished.round && m.winner_slot===finished.winner_slot && m.loser_slot===finished.loser_slot);
          if(saved)activeEntry="saved:"+saved.id;
        }
        saveDraft();
        previewReturn=null;
        $("batchReview").close();onSaved(out);
        const remaining=out.hold.length+pending.localHolds.length;
        notice(`${pending.singleWalkover && out.added ? "不戦勝を登録しました。" : out.added+"試合を選手DBに反映しました。"}${remaining?` ${remaining}試合の下書きが残っています。`:""}`);
        if(focusMode())focusActive();
        else {$("batchTitle").tabIndex=-1;$("batchTitle").focus({preventScroll:true});}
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
    return {focusMode,focusActive,notice,invalidateSlotDrafts(changes){
      const affected=new Set(changes.flatMap(row=>[row.from,row.to]));
      for(const c of ledger.candidates) {
        if(!affected.has(c.slot_a) && !affected.has(c.slot_b))continue;
        draft.delete(c.candidate_no);
      }
      saveDraft();imageHints.clear();cancelCalibration();
      scanStatus("");
    },setLedger(next){
      const shown=ledger?.candidates.find(c=>"candidate:"+c.candidate_no===activeEntry);
      ledger=next;slots=new Map(ledger.slots.map(s=>[s.slot,s]));
      const valid=new Map(ledger.candidates.map(c=>[c.candidate_no,c]));
      if(shown && !valid.has(shown.candidate_no)) {
        const pair=[shown.slot_a,shown.slot_b];
        const registered=ledger.matches.find(m=>m.round===shown.round && pair.includes(m.winner_slot) && pair.includes(m.loser_slot));
        if(registered)activeEntry="saved:"+registered.id;
      }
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
  else root.HistoricalBatch={create,showQueue,gameCount};
})(globalThis);
