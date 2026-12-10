// A web server with no checks of its own, for tests/front-check.test.ts: it answers every request, upgrade
// and CONNECT, and says so. Whatever stops a request before it gets here is the check under test.
import http from 'node:http';

const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/plain');
  response.end(`reached ${request.method} ${request.url}`);
});
server.on('upgrade', (request, socket) => {
  socket.end(['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket', '', ''].join(String.fromCharCode(13, 10)));
});
server.on('connect', (request, socket) => {
  socket.end(['HTTP/1.1 200 Connection Established', '', ''].join(String.fromCharCode(13, 10)));
});
// SOLDECK_TEST_LISTEN_HOST: where to listen (a test of a server started on every address by mistake).
server.listen(0, process.env.SOLDECK_TEST_LISTEN_HOST || '127.0.0.1', () => {
  const marker = globalThis[Symbol.for('soldeck.front-check')] === true;
  console.log(JSON.stringify({ port: server.address().port, marker }));
});
