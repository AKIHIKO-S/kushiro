"use strict";
const path=require("node:path");
const PDFDocument=require("pdfkit");

// PDF保存時だけ和文フォントを読み込む。会場の連続印刷は従来どおりブラウザで組版する。
module.exports=function ticketPdf(p,qr) {
  return new Promise((resolve,reject)=>{
    const doc=new PDFDocument({size:"A5",layout:"landscape",margin:0,
      info:{Title:"対戦票 "+p.code,Author:"KTTA Platform"}});
    const chunks=[];
    doc.on("data",v=>chunks.push(v));
    doc.on("end",()=>resolve(Buffer.concat(chunks)));
    doc.on("error",reject);
    doc.font(path.join(__dirname,"../assets/fonts/NotoSansCJKjp-Regular.otf"));
    const mid=doc.page.width/2;
    function text(value,x,y,w,size=11,bold=false) {
      const label=String(value || "").replace(/[\r\n]/g," ");
      if (!label) return;
      doc.fontSize(size);
      while (doc.widthOfString(label)>w && size>7) doc.fontSize(size-=.5);
      const width=doc.widthOfString(label);
      if (width>w) throw Error("用紙の幅を超える表記です");
      doc.lineWidth(bold?.35:0).text(label,x+(w-width)/2,y,{lineBreak:false,stroke:bold,fill:true});
    }
    const line=(x,y,a,b)=>doc.lineWidth(.7).moveTo(x,y).lineTo(a,b).stroke();
    doc.lineWidth(1.5).rect(24,22,2*mid-48,374).stroke();
    for (const y of [99,145,331]) line(24,y,2*mid-24,y);
    for (const x of [242,395]) line(x,99,x,145);
    text(p.tournament,31,31,436,17,true);
    text([p.date,p.venue].filter(Boolean).join("　"),31,61,436,10);
    text(p.code+"　原本 第"+p.revision+"版　対戦票 "+p.serial+"枚目　／　結果入力用QR",31,79,436,9);
    doc.image(qr,2*mid-106,24,{width:73});
    text("種目",30,102,206,9);
    text(p.event,30,117,206,15,true);
    text(p.round,246,102,145,14,true);
    text("第"+p.position+"試合",246,127,145,9);
    text("コート番号",399,102,167,9);
    text(p.court,399,114,167,18,true);
    p.players.forEach((side,i)=>{
      const x=i?382:31;
      const y=side.people.length>1?151:178;
      text((i?"右":"左")+"　原本 "+side.no+"番",x,y,181,12,true);
      side.people.forEach((person,j)=>{
        const top=y+22+j*71;
        text(person.name,x,top,181,18,true);
        text(person.team,x,top+27,181,11);
        text(person.other.map(a=>a.event.replace(/男子|女子/g,"").replace("シングルス","単").replace("ダブルス","複")+" "+a.no+"番").join("　"),x,top+46,181,8);
      });
    });
    const center=(s,y,n=10)=>text(s,mid-80,y,160,n);
    center(p.required?(p.required*2-1)+"ゲーム制・"+p.required+"ゲーム先取":"ゲーム数",163);
    center("対",206,14);
    line(mid-70,229,mid-15,229);
    line(mid+15,229,mid+70,229);
    center("棄権は明記してください",238);
    center(p.next?"勝者の進出先":"決勝",276);
    if (p.next) center(p.next+" の"+(p.slot===1?"左":"右")+"枠",294,9);
    text("審判　"+(p.referees.join("・")||"＿＿＿＿＿＿＿＿＿＿"),31,336,532,12,true);
    text(p.reporting?"両者で確認し、右上のQRから本部に報告できます。勝者はこの用紙を本部へ。":
      "審判は結果を記入し、両者で確認してください。勝者はこの用紙を本部へ。",31,358,532,10);
    text(p.sameCourtReferee?"敗者は同じ台の次戦の審判です。ダブルスは2人とも台に残ってください。":"次の試合の審判は本部の指示に従ってください。",31,375,532,10);
    doc.end();
  });
};
