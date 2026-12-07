const test=require("node:test");
const assert=require("node:assert/strict");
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
