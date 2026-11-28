// PO token provider server + YouTube download server.
// Starts the bgutil-pot token server (a single Rust binary) on an internal
// port and keeps it alive, runs Cloudflare WARP (usque) as a local SOCKS5
// proxy so YouTube sees a non-datacenter address, and runs a small HTTP
// server on PORT that:
//  - proxies /ping and /get_pot to the bgutil-pot binary,
//  - proxies POST /youtubei to https://www.youtube.com/youtubei/v1/player,
//  - serves POST /ytdlp: runs yt-dlp through the WARP proxy and returns a
//    direct download URL for a YouTube video (audio or video).
// DNS is resolved via Cloudflare 1.1.1.1.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const dns = require('dns');
const warp = require('./warp');

dns.setServers(['1.1.1.1']);

const PORT = process.env.PORT || process.env.SERVER_PORT || 4416;
const INTERNAL_PORT = process.env.INTERNAL_PORT || 14416;
const BIN = path.join(__dirname, 'bgutil-pot');
const YTDLP_BIN = path.join(__dirname, 'yt-dlp');
const PY_YTDLP_BIN = path.join(__dirname, '.venv', 'bin', 'yt-dlp');
const POT_URL = 'http://127.0.0.1:' + INTERNAL_PORT;
const RELEASE_URL = 'https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-pot-linux-x86_64';
const YTDLP_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
const YT_PLAYER = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const WARP_ENABLED = process.env.WARP !== '0';

let warpProxyUrl = null;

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

if (!fs.existsSync(YTDLP_BIN)) {
  console.log('yt-dlp binary not found, downloading from the official release...');
  try {
    execSync('curl -L -o "' + YTDLP_BIN + '" "' + YTDLP_URL + '"', { stdio: 'inherit' });
    fs.chmodSync(YTDLP_BIN, 0o755);
    console.log('Downloaded yt-dlp.');
  } catch (e) {
    console.error('Failed to download yt-dlp: ' + e.message + ' (the /ytdlp endpoint will be unavailable)');
  }
}
try { fs.chmodSync(YTDLP_BIN, 0o755); } catch (e) { /* ignore */ }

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

async function startWarp() {
  if (!WARP_ENABLED) {
    console.log('WARP disabled (WARP=0); yt-dlp will run direct.');
    return;
  }
  try {
    warpProxyUrl = await warp.start(console.log);
    console.log('WARP proxy up: ' + warpProxyUrl);
  } catch (e) {
    console.error('WARP failed to start: ' + e.message + ' (yt-dlp will run direct)');
    warpProxyUrl = null;
  }
}

// Run yt-dlp -j for a URL and pick a direct download URL.
// type: 'audio' or 'video'. client: optional YouTube player client
// ('android', 'ios', 'tv', 'web', ...). Returns
// { title, thumbnail, duration, download, format, site }.
function runYtdlp(url, type, client) {
  return new Promise((resolve, reject) => {
    // The mweb client needs a PO token, which only the Python yt-dlp can
    // supply (the bgutil plugin is a Python plugin; the standalone binary
    // has no Python). Use the venv yt-dlp with the plugin for mweb.
    const useMweb = client === 'mweb' && fs.existsSync(PY_YTDLP_BIN);
    const bin = useMweb ? PY_YTDLP_BIN : YTDLP_BIN;
    const args = ['-j', '--no-playlist', '--no-warnings', '--socket-timeout', '30'];
    if (useMweb) {
      args.push('--extractor-args', 'youtube:player_client=mweb');
      args.push('--extractor-args', 'youtubepot-bgutilhttp:base_url=' + POT_URL);
    } else if (client && client !== 'default' && client !== 'mweb') {
      args.push('--extractor-args', 'youtube:player_client=' + client);
    }
    if (warpProxyUrl) args.push('--proxy', warpProxyUrl);
    args.push(url);
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      reject(new Error('yt-dlp timed out after 90s'));
    }, 90000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('yt-dlp failed to start: ' + e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = (err || out).trim().split('\n').pop() || ('exit code ' + code);
        return reject(new Error('yt-dlp failed: ' + msg));
      }
      let info;
      try {
        info = JSON.parse(out);
      } catch (e) {
        return reject(new Error('yt-dlp returned unparsable output'));
      }
      const formats = Array.isArray(info.formats) ? info.formats : [];
      let picked = null;
      if (type === 'audio') {
        const audioOnly = formats.filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none' && f.url);
        const anyAudio = formats.filter((f) => f.acodec && f.acodec !== 'none' && f.url);
        const pool = audioOnly.length ? audioOnly : anyAudio;
        pool.sort((a, b) => (b.abr || 0) - (a.abr || 0));
        picked = pool[0] || null;
      } else {
        const combined = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.url && (f.height || 0) <= 720);
        combined.sort((a, b) => (b.height || 0) - (a.height || 0));
        picked = combined[0] || null;
        if (!picked) {
          const anyVideo = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.url);
          anyVideo.sort((a, b) => (b.height || 0) - (a.height || 0));
          picked = anyVideo[0] || null;
        }
      }
      if (!picked || !picked.url) return reject(new Error('yt-dlp found no usable format'));
      resolve({
        title: info.title || 'Unknown',
        thumbnail: info.thumbnail || (info.thumbnails && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1].url : null),
        duration: info.duration || null,
        download: picked.url,
        format: picked.format_id || null,
        site: 'youtube',
      });
    });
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', () => reject(new Error('failed to read body')));
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      warp: !WARP_ENABLED ? 'disabled' : (warpProxyUrl ? 'up' : 'down'),
      warpProxy: warpProxyUrl,
      ytdlp: fs.existsSync(YTDLP_BIN),
      ytdlpPython: fs.existsSync(PY_YTDLP_BIN),
      uptime: Math.round(process.uptime()),
    }));
    return;
  }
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
  if (u.pathname === '/ytdlp' && req.method === 'POST') {
    (async () => {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
        return;
      }
      const url = body.url;
      const type = body.type === 'video' ? 'video' : 'audio';
      const client = (typeof body.client === 'string' && /^[a-z0-9_]+$/.test(body.client)) ? body.client : 'default';
      if (!url || typeof url !== 'string' || !/^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(url)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'a YouTube URL is required' }));
        return;
      }
      const needBin = client === 'mweb' ? PY_YTDLP_BIN : YTDLP_BIN;
      if (!fs.existsSync(needBin)) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: client === 'mweb' ? 'the Python yt-dlp (mweb) is not installed on this server' : 'yt-dlp is not installed on this server' }));
        return;
      }
      try {
        const result = await runYtdlp(url, type, client);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    })();
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Proxy server listening on 0.0.0.0:' + PORT + ' (DNS via 1.1.1.1)');
  startPot();
  startWarp();
});
