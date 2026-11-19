import WebSocket from 'ws';

const socket = new WebSocket('ws://127.0.0.1:3001', {
  headers: { Authorization: 'Bearer ' + process.env.QQ_TOKEN },
  handshakeTimeout: 3500,
});
const timeout = setTimeout(() => finish(false), 5000);
function finish(online) {
  clearTimeout(timeout);
  socket.terminate();
  process.exit(online ? 0 : 1);
}
socket.on('error', () => finish(false));
socket.on('open', () => socket.send(JSON.stringify({ action: 'get_status', params: {}, echo: 'health' })));
socket.on('message', data => {
  const packet = JSON.parse(data);
  if (packet.echo === 'health') finish(packet.retcode === 0 && packet.data?.online === true);
});
