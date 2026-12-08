// 安装入口；不缓存私人消息、配对链接、附件或任何 API 响应。
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
