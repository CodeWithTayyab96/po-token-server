// PO token provider server + YouTube InnerTube proxy.
// Starts the bgutil-pot token server (a single Rust binary) on an internal
// port and keeps it alive, and runs a small HTTP server on PORT that:
//  - proxies /ping and /get_pot to the bgutil-pot binary, and
//  - proxies POST /youtubei to https://www.youtube.com/youtubei/v1/player,
//    so the InnerTube call goes out from this server's address instead of
//    from a blocked datacenter address.
// DNS is resolved via Cloudflare 1.1.1.1.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const dns = require('dns');

dns.setServers(['1.1.1.1']);

const PORT = process.env.PORT || process.env.SERVER_PORT || 4416;
const INTERNAL_PORT = process.env.INTERNAL_PORT || 14416;
const BIN = path.join(__dirname, 'bgutil-pot');
const RELEASE_URL = 'https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-pot-linux-x86_64';
const YT_PLAYER = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

function downloadBinary() {
  console.log('bgutil-pot binary not found, downloading from the official release...');
  try {
    execSync('curl -L -o "' + BIN + '" "' + RELEASE_URL + '"', { stdio: 'inherit' });
    fs.chmodSync(BIN, 0o755);
    console.log('Downloaded bgutil-pot.');
    return true;
  } catch (e) {
    console.error('Failed to download bgutil-pot: ' + e.message);
    return false;
  }
}

if (!fs.existsSync(BIN)) {
  if (!downloadBinary()) {
    console.error('bgutil-pot binary not found next to index.js and download failed.');
    process.exit(1);
  }
}
try { fs.chmodSync(BIN, 0o755); } catch (e) { /* ignore */ }

function startPot() {
  console.log('Starting bgutil-pot server on 127.0.0.1:' + INTERNAL_PORT);
  const child = spawn(BIN, ['server', '--host', '127.0.0.1', '--port', String(INTERNAL_PORT)], { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    console.log('bgutil-pot exited (code ' + code + ', signal ' + signal + '). Restarting in 5s...');
    setTimeout(startPot, 5000);
  });
  child.on('error', (err) => {
    console.error('Failed to start bgutil-pot: ' + err.message);
    setTimeout(startPot, 5000);
  });
}

function forward(req, res, targetUrl, extraHeaders) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks);
    try {
      const r = await fetch(targetUrl, {
        method: req.method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}),
        body: body.length ? body : undefined,
      });
      const text = await r.text();
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json' });
      res.end(text);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'proxy failed: ' + e.message }));
    }
  });
  req.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'proxy request failed' }));
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/ping' || u.pathname === '/get_pot') {
    forward(req, res, 'http://127.0.0.1:' + INTERNAL_PORT + u.pathname + u.search);
    return;
  }
  if (u.pathname === '/youtubei' && req.method === 'POST') {
    forward(req, res, YT_PLAYER, {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'X-YouTube-Client-Name': '1',
      'X-YouTube-Client-Version': '2.20261125.00.00',
      'Origin': 'https://www.youtube.com',
      'Referer': 'https://www.youtube.com/',
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Proxy server listening on 0.0.0.0:' + PORT + ' (DNS via 1.1.1.1)');
  startPot();
});
