const net = require('node:net');
const originalConnect = net.Socket.prototype.connect;
function permitted(host) { return ['localhost','127.0.0.1','::1','[::1]','0.0.0.0','::'].includes(host); }
net.Socket.prototype.connect = function(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : 'localhost';
  if (host && !permitted(host)) throw new Error('OFFLINE_TEST_NETWORK_BLOCKED');
  return originalConnect.apply(this,args);
};
if (globalThis.fetch) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function(input,init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!permitted(url.hostname)) throw new Error('OFFLINE_TEST_NETWORK_BLOCKED');
    return originalFetch(input,init);
  };
}
