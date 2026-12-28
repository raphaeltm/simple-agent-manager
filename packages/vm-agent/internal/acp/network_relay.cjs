// Launched with node -e as the same workspace user as the adapter. No TLS termination.
// Standard input is a lifetime pipe. Standard output is private to the collector.
const http = require('node:http');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
if (Object.keys(process.env).some((k) => /^(https?|all)_proxy$/i.test(k))) {
  require('node:fs').writeSync(1, JSON.stringify({ inheritedProxy: true }) + '\n');
  process.exit(0);
}
const password = randomBytes(24).toString('hex');
const authorization = 'Basic ' + Buffer.from('sam:' + password).toString('base64');
const report = (row) => {
  if (!process.stdout.writableEnded) process.stdout.write(JSON.stringify(row) + '\n');
};
const active = new Set();
const headersTimeout = Number(process.env.NETWORK_AUDIT_HEADER_TIMEOUT);
const connectTimeout = Number(process.env.NETWORK_AUDIT_CONNECT_TIMEOUT);
const reportInterval = Number(process.env.NETWORK_AUDIT_REPORT_INTERVAL);
const server = http.createServer({ headersTimeout, requestTimeout: headersTimeout }, (_, res) =>
  res.writeHead(405).end()
);
server.on('connect', (req, downstream, head) => {
  downstream.on('error', () => downstream.destroy());
  if (req.headers['proxy-authorization'] !== authorization) {
    // Git negotiates proxy auth. Tell it to retry on a new socket after the empty challenge.
    downstream.end(
      'HTTP/1.1 407 Proxy Authentication Required\r\n' +
        'Proxy-Authenticate: Basic realm="workspace"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
    );
    return;
  }
  const match = /^(?:\[([a-fA-F0-9:.]+)\]|([a-zA-Z0-9_][a-zA-Z0-9._-]{0,252})):(\d{1,5})$/.exec(req.url);
  const port = Number(match?.[3]);
  if (!port || port > 65535 || (match[1] && !net.isIPv6(match[1]))) {
    downstream.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  const host = (match[1] || match[2]).toLowerCase().replace(/\.$/, '');
  if (!host) return downstream.destroy();
  const upstream = net.connect({ host: match[1] || match[2], port });
  let connected = false;
  let timer;
  let sent = 0,
    received = 0;
  const flush = (connections) => {
    const sentBytes = upstream.bytesWritten - sent;
    const receivedBytes = upstream.bytesRead - received;
    sent += sentBytes;
    received += receivedBytes;
    if (connections || sentBytes || receivedBytes) {
      report({ host, port, connections, sentBytes, receivedBytes });
    }
  };
  upstream.setTimeout(connectTimeout, () => upstream.destroy());
  upstream.on('error', () => upstream.destroy());
  downstream.once('close', () => upstream.destroy());
  upstream.once('close', () => {
    clearInterval(timer);
    active.delete(flush);
    if (connected) {
      flush(0);
      downstream.end();
    } else downstream.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  upstream.once('connect', () => {
    connected = true;
    upstream.setTimeout(0);
    downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    flush(1);
    active.add(flush);
    timer = setInterval(() => flush(0), reportInterval);
    downstream.pipe(upstream).pipe(downstream);
  });
});
process.stdin.resume();
function finish() {
  if (process.stdout.writableEnded) return;
  for (const flush of active) flush(0);
  process.stdout.end(() => process.exit(0));
}
process.stdin.once('end', finish);
process.once('SIGTERM', finish);
server.listen(0, '127.0.0.1', () => report({ port: server.address().port, password }));
