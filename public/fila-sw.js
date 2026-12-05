// Service worker da Fila FOB: instalação do app e notificações. Não guarda nada em cache.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function () {}); // tudo segue direto para a rede

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data.json(); } catch (erro) {}
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (janelas) {
      var naTela = janelas.some(function (j) {
        return j.url.indexOf('/fila.html') !== -1 && j.visibilityState === 'visible';
      });
      return self.registration.showNotification(d.titulo || 'Fila FOB', {
        body: d.corpo || 'Abra o app para ver sua situação.',
        icon: '/fila-icone-192.png',
        tag: d.tag || 'fila',
        renotify: !naTela,
        silent: naTela, // com o app na tela quem toca é o MP3
        requireInteraction: true
      });
    })
  );
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (janelas) {
      for (var i = 0; i < janelas.length; i++) {
        if (janelas[i].url.indexOf('/fila.html') !== -1) return janelas[i].focus();
      }
      return self.clients.openWindow('/fila.html');
    })
  );
});
