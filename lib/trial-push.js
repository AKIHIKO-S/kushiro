"use strict";
// 試演用サーバーの外向き通信禁止を維持し、署名・暗号化済みのWeb Pushだけ別プロセスで送る。
const http = require("node:http");
const https = require("node:https");
const socketPath = "/run/ktta-trial-push.sock";
function allowed(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol==="https:" && !u.port && !u.username && !u.password && !u.hash && u.pathname!=="/" &&
      /^(?:fcm\.googleapis\.com|android\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|web\.push\.apple\.com|(?:[a-z0-9-]+\.)+(?:notify|wns)\.windows\.com)$/.test(u.hostname);
  } catch { return false; }
}

async function send(sub,body,options) {
  const r = require("web-push").generateRequestDetails(sub,body,options);
  const data = JSON.stringify({endpoint:r.endpoint,authorization:r.headers.Authorization,content:r.body.toString("base64")});
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:"/push",method:"POST",signal:AbortSignal.timeout(10000)},res=>{
      res.resume();
      if (res.statusCode===204) resolve();
      else reject(Object.assign(new Error("観戦通知の送信失敗"),{statusCode:res.statusCode}));
    });
    req.on("error",reject);
    req.end(data);
  });
}

function relay(req,res) {
  const end = status=>{res.writeHead(status);res.end();};
  if (req.method==="GET" && req.url==="/health") return end(204);
  if (req.method!=="POST" || req.url!=="/push") return end(400);
  let text="";
  req.on("data",chunk=>{text+=chunk; if(text.length>12288) req.destroy();});
  req.on("end",()=>{
    try {
      const {endpoint,authorization,content}=JSON.parse(text);
      if (!allowed(endpoint) || typeof authorization!=="string" || !authorization.startsWith("vapid ") ||
        typeof content!=="string") return end(400);
      const buffer=Buffer.from(content,"base64");
      if (buffer.length<100 || buffer.length>4096) return end(400);
      // 転送するヘッダーを固定する。リダイレクトや任意のURLへの転送はしない。
      const request=https.request(endpoint,{method:"POST",signal:AbortSignal.timeout(8000),headers:{
        Authorization:authorization,TTL:120,Urgency:"high","Content-Encoding":"aes128gcm",
        "Content-Type":"application/octet-stream","Content-Length":buffer.length,
      }},response=>{
        response.resume();
        end(response.statusCode>=200 && response.statusCode<300 ? 204 : response.statusCode);
      });
      request.on("error",()=>{if (!res.headersSent) end(502);});
      request.end(buffer);
    } catch {end(400);}
  });
}
if (require.main===module) http.createServer(relay).listen({fd:3});
module.exports={allowed,send,relay};
