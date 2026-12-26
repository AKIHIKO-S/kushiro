// 競技者と観客の登録・解除を分離するため、観戦画面だけのスコープを使う。
importScripts("/shared/sw-cache.js");
// テストだけ受信結果をこの端末に記録する。通知本文・氏名・通知先は保管しない。
async function recordTest(testId,shown) {
  const receipt={testId,shown,at:Date.now()};
  const windows=await self.clients.matchAll({type:"window",includeUncontrolled:true});
  for (const client of windows) {
    if (new URL(client.url).pathname.startsWith("/viewer/live/")) client.postMessage({watchReceipt:receipt});
  }
  // 観戦画面を閉じている間に届いた分も、次に開いたときに確認できるようにする。
  const cache=await caches.open("ktta-watch-tests-v1");
  await cache.put("/viewer/live/_receipt/"+testId,new Response(JSON.stringify(receipt)));
  const keys=await cache.keys();
  await Promise.all(keys.slice(0,-8).map(key=>cache.delete(key)));
}
self.addEventListener("push",event=>{
  const {title,body,url,tag,testId}=event.data.json();
  event.waitUntil((async()=>{
    let shown=false;
    try {
      await self.registration.showNotification(title,{
        body,tag,icon:"/shared/assets/icon-192.png",data:{url},
      });
      shown=true;
    } finally {
      if (typeof testId==="string" && /^[a-f0-9]{32}$/.test(testId))
        await recordTest(testId,shown).catch(()=>{});
    }
  })());
});
self.addEventListener("notificationclick",event=>{
  event.notification.close();
  const url=new URL(event.notification.data.url,self.location.origin);
  if (url.origin!==self.location.origin || url.pathname!=="/viewer/live/") return;
  // 台が再使用されても別の対戦に移動しないよう、通知の試合IDで開く。
  event.waitUntil(self.clients.openWindow(url.href));
});
