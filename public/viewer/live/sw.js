// 競技者と観客の登録・解除を分離するため、観戦画面だけのスコープを使う。
importScripts("/shared/sw-cache.js");
self.addEventListener("push",event=>{
  const {title,body,url,tag}=event.data.json();
  event.waitUntil(self.registration.showNotification(title,{
    body,tag,icon:"/shared/assets/icon-192.png",data:{url},
  }));
});
self.addEventListener("notificationclick",event=>{
  event.notification.close();
  const url=new URL(event.notification.data.url,self.location.origin);
  if (url.origin!==self.location.origin || url.pathname!=="/viewer/live/") return;
  // 台が再使用されても別の対戦に移動しないよう、通知の試合IDで開く。
  event.waitUntil(self.clients.openWindow(url.href));
});
