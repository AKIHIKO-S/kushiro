// 原本画像の赤線を勝者候補として読める条件を検証する。曖昧な線や位置からの誤判定も確かめる。
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const {readRedHints}=require("../public/admin/historical-batch");

test("画像上の赤い横線だけを勝者候補にし、両側の赤・黒・位置不明の線は推定しない",()=>{
  const width=150,height=200,data=new Uint8ClampedArray(width*height*4).fill(255);
  const image={width,height,data};
  const paint=(y,r,g,b,from=35,to=65)=>{
    for(let x=from;x<=to;x++)data.set([r,g,b,255],(y*width+x)*4);
  };
  paint(21,172,41,48);
  paint(40,31,39,51);
  paint(60,151,56,34);
  paint(80,182,35,45);
  paint(100,70,70,70);
  paint(120,170,34,47,46,49);
  paint(140,35,35,35);
  paint(160,165,35,39);
  const calibration={first:1,last:8,start:{x:50,y:20},end:{x:50,y:160}};
  const pairs=[[1,2],[3,4],[5,6],[7,8],[1,3],[0,1]].map(([slot_a,slot_b],i)=>({candidate_no:i+1,slot_a,slot_b}));
  assert.deepEqual(readRedHints(image,calibration,pairs),[{candidate_no:1,winner_slot:1},{candidate_no:4,winner_slot:8}]);
  assert.deepEqual(readRedHints(image,{...calibration,end:{x:100,y:160}},pairs),[]);
  assert.deepEqual(readRedHints(image,{...calibration,end:{x:50,y:10}},pairs),[]);
});

test("保存済みの下書きを開くとスーパーシード戦が次の対戦候補に表示される",()=>{
  const createNode=()=>({
    dataset:{}, style:{}, children:[], classList:{toggle(){}},
    append(...children){this.children.push(...children);},
    replaceChildren(...children){this.children=children;},
    setAttribute(){}, addEventListener(){}, add(){}, querySelector(){return null;},
  });
  const nodes=new Map();
  const $=id=>{
    if(!nodes.has(id))nodes.set(id,createNode());
    return nodes.get(id);
  };
  Object.assign($("batchFilter"),{value:"all",options:Array.from({length:4},()=>({}))});
  $("batchQuick").parentElement=createNode();
  const browser={
    document:{createElement:createNode,createTextNode:textContent=>({textContent})},
    sessionStorage:{getItem:()=>JSON.stringify({draft:[[1,{winner_slot:1,kind:"played"}]]})},
    Option:function(){},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/admin/historical-batch"),"utf8"),browser);
  const batch=browser.HistoricalBatch.create({$,key:"test"});
  $("batchRoundMode").onclick();
  const candidates=[["1回戦",1,2],["4回戦",1,3],["スーパーシード戦",1,4]]
    .map(([round,slot_a,slot_b],i)=>({round,slot_a,slot_b,candidate_no:i+1,advanced_slots:[]}));
  batch.setLedger({
    round_options:["1回戦","3回戦","スーパーシード戦","4回戦"],
    slots:[1,2,3,4].map(slot=>({slot,name:"架空 "+slot,team:"検証団体"})),
    candidates,matches:[],issues:[],summary:{identity_slots:0},has_roster:true,
  });
  const row=$("batchRows").children[0];
  const footer=row.children.find(node=>node.className==="hb-rowfoot");
  assert.equal(footer.children[0].textContent,"スーパーシード戦の対戦 3に進出候補");
  assert.deepEqual($("batchRounds").children.map(tab=>tab.textContent),["1回戦","スーパーシード戦","4回戦"]);
});
