// チームDBの成績・所属履歴・抽選参考を、同じ表示条件でExcelと印刷用PDFに出す。
"use strict";
const path=require("node:path");
const pct=v=>v==null?"―":v+"%";
function tables(r) {
  if (r.candidates) return [
    ["抽選参考",["枠","左","右","過去3年の対戦数"],r.pairs.map((p,i)=>[2*i+1,p.left,p.right,p.meetings??"―"])],
    ["シード参考",["選手・ペア","所属","勝","敗","登録シード"],r.candidates.map(p=>[p.name,p.team,p.wins,p.losses,p.seed||"―"])]
  ];
  const stats=(title,list)=>[title,["区分","大会","勝","敗","勝率","優勝","4強以上"],list.map(s=>[s.name||s.label||"年度不明",s.tournaments,s.wins,s.losses,pct(s.rate),s.titles,s.top4])];
  return [
    stats("成績",[{...r.summary,name:r.name}]),stats("年度別",r.annual),stats("大会別",r.tournaments),stats("種目別",r.events),
    stats("選手別",r.roster.filter(p=>p.count||p.selected)),stats("ペア",r.pairs),
    ["対戦相手",["相手所属","勝","敗","勝率","直近"],r.opponents.map(x=>[x.label,x.wins,x.losses,pct(x.rate),x.date])],
    ["試合明細",["日付","大会","種目","回戦","選手","当時所属","相手","相手所属","勝敗","勝者G","敗者G","集計除外"],
      r.games.map(g=>[g.date,g.label,g.event,g.round,g.side.name,g.side.club,g.opp.name,g.opp.club,g.won?"勝":"敗",
        g.high||null,g.high?g.low:null,g.excluded])],
    ["所属履歴",["選手","開始","終了"],r.transfers.map(t=>[t.name,t.start||"不明",t.end||"在籍中"])],
    ["申込団体別",["年度","申込枠","ID人数","未照合枠","判明額（円）","推計件数","不明件数"],r.entries.map(e=>[e.year,e.entries,e.players,e.missing,e.yen,e.estimated,e.unknown])]
  ];
}
function excel(data) {
  const XLSX=require("xlsx"),book=XLSX.utils.book_new();
  for (const [title,labels,rows] of data) {
    const sheet=XLSX.utils.aoa_to_sheet([labels,...rows]);
    sheet["!cols"]=labels.map((v,i)=>({wch:Math.min(50,Math.max(12,...rows.map(r=>String(r[i]??"").length*2+2)))}));
    sheet["!autofilter"]={ref:sheet["!ref"]};
    XLSX.utils.book_append_sheet(book,sheet,title);
  }
  return XLSX.write(book,{bookType:"xlsx",type:"buffer"});
}
async function paper(title,data) {
  const PDFDocument=require("pdfkit");
  const doc=new PDFDocument({size:"A4",layout:"landscape",margin:30,autoFirstPage:false});
  doc.font(path.join(__dirname,"../assets/fonts/NotoSansCJKjp-Regular.otf"));
  let page=0,y=600;
  for(const [section,labels,rows] of data) {
    if (!rows.length) continue;
    const cols=labels.length===12?[62,122,90,55,88,72,88,72,32,29,29,43]:labels.map((_,i)=>i?510/(labels.length-1):260);
    const heading=()=>{
      if (y>453) {
        doc.addPage(); y=30;
        doc.fillColor("#14294a").fontSize(13).text(title,30,y,{width:760});
        y=doc.y+8;
        doc.fontSize(9).text("KTTA Platform　管理用　"+(++page),30,548);
      }
      doc.fontSize(11).fillColor("#14294a").text(section,30,y+6);
      y=doc.y+4;
      row(labels,true);
    };
    function row(values,header=false) {
      const cells=values.map(x=>String(x??""));
      doc.fontSize(9);
      const height=Math.max(...cells.map((v,i)=>doc.heightOfString(v,{width:cols[i]-6})),14)+7;
      if(!header && y+height>540) { y=600; heading(); doc.fontSize(9); }
      let x=30;
      if (header) doc.rect(x,y,782,height).fill("#14294a");
      doc.fillColor(header?"white":"#182330");
      cells.forEach((v,i)=>{doc.text(v,x+3,y+3,{width:cols[i]-6});x+=cols[i];});
      y+=height;
      doc.moveTo(30,y).lineTo(812,y).strokeColor("#cfdae3").stroke();
    }
    heading();
    for (let i=0;i<rows.length;i++) {
      row(rows[i]);
      if (i%20===19) await new Promise(done=>setImmediate(done));
    }
  }
  doc.end();
  return doc;
}
async function exportTeam(res,r,format) {
  const title=r.candidates?r.title+"　"+r.event+"　抽選参考案":r.name+"　"+r.mode+"　"+(r.year?r.year+"年度":"通算")+
    (r.selected.length?"　選択"+r.selected.length+"人":"");
  const data=tables(r);
  if(format==="xlsx") {
    data.unshift(["集計条件",["対象","集計上の注意"],[[title,r.candidates?"原本には未反映":"年度別・申込団体別は全年度。勝敗は除外欄が空の試合のみ。"]]]);
    return res.attachment("team.xlsx").send(excel(data));
  }
  if(format!=="pdf") return res.status(400).json({error:"形式を選んでください"});
  res.type("application/pdf").set("Content-Disposition",'inline; filename="team.pdf"');
  await require("node:stream/promises").pipeline(await paper(title,data),res);
}
module.exports={exportTeam,tables,excel,paper};
