// PO token provider server + YouTube download server.
// Starts the bgutil-pot token server (a single Rust binary) on an internal
// port and keeps it alive, runs Cloudflare WARP (usque) as a local SOCKS5
// proxy so YouTube sees a non-datacenter address, and runs a small HTTP
// server on PORT that:
//  - proxies /ping and /get_pot to the bgutil-pot binary,
//  - proxies POST /youtubei to https://www.youtube.com/youtubei/v1/player,
//  - serves POST /ytfetch: forwards one YouTube watch/player request,
//    exits in priority order: WARP first, the URnetwork proxy
//    (UR_PROXY_URL) second, direct last,
//  - serves POST /ytdlp: runs yt-dlp through the WARP proxy and returns a
//    direct download URL for a YouTube video (audio or video).
// DNS is resolved via Cloudflare 1.1.1.1.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const dns = require('dns');
const warp = require('./warp');
const { fetch: undiciFetch } = require('undici');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');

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

// URnetwork residential exit (optional). Set UR_PROXY_URL on the host to
// the HTTPS proxy URL (never commit it). When set, YouTube requests leave
// through that residential address instead of this server's datacenter
// address; when unset, they go direct as before.
const UR_PROXY_URL = (process.env.UR_PROXY_URL || '').trim();
let urAgent = null;
function getUrAgent() {
  if (!UR_PROXY_URL) return null;
  if (!urAgent) {
    try {
      // HttpsProxyAgent, not undici's ProxyAgent: the UR exit is an
      // HTTPS proxy (TLS to the proxy itself), which undici's agent
      // does not speak, so every UR attempt failed before egress.
      urAgent = new HttpsProxyAgent(UR_PROXY_URL);
    } catch (e) {
      console.error('UR proxy URL invalid: ' + e.message);
      return null;
    }
  }
  return urAgent;
}

// Error text with the proxy value and host scrubbed out, safe to return
// in diagnostics.
function scrubProxy(text) {
  let out = String(text || '');
  if (UR_PROXY_URL) {
    out = out.split(UR_PROXY_URL).join('[proxy]');
    try { out = out.split(new URL(UR_PROXY_URL).hostname).join('[proxy-host]'); } catch (e) { /* ignore */ }
  }
  return out.slice(0, 200);
}

// Fetch a URL via a proxy agent (WARP SOCKS5 or the UR HTTPS proxy)
// using Node https, and return it as a Response so callers use one
// shape. Set-Cookie headers are appended one by one so getSetCookie()
// keeps them separate.
function fetchViaAgent(url, options, agent) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: (options && options.method) || 'GET',
      headers: (options && options.headers) || {},
      agent,
      timeout: 30000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (k === 'set-cookie') {
            const arr = Array.isArray(v) ? v : [v];
            for (const c of arr) headers.append('set-cookie', c);
          } else {
            headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
          }
        }
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode || 500, headers }));
      });
    });
    req.on('timeout', () => req.destroy(new Error('proxy fetch timed out')));
    req.on('error', reject);
    if (options && options.body) req.write(options.body);
    req.end();
  });
}

// A response that means this exit is flagged, so the next one is tried:
// rate-limited, bot-checked, or a server/proxy error. A 400 or 404 is
// about the request or the video, not the exit, so it is returned as-is.
function isBlockedStatus(status) {
  return status === 429 || status === 403 || status >= 500;
}

// The bot check rarely arrives as an HTTP error: the player answers 200
// with playabilityStatus LOGIN_REQUIRED ("Sign in to confirm you're not
// a bot"), and the watch page embeds that same player response in its
// HTML. Status-only fallthrough therefore never left a flagged WARP
// exit for the residential one. A bot-checked body counts as blocked
// too. A genuinely unavailable video (private, removed, age-gated)
// carries a different reason and is returned as-is.
function isBlockedBody(url, text) {
  if (!text) return false;
  if (url.includes('/youtubei/v1/player')) {
    try {
      const ps = JSON.parse(text).playabilityStatus;
      if (ps && ps.status === 'LOGIN_REQUIRED') return true;
      if (ps && ps.status && ps.status !== 'OK' &&
          /bot|sign in to confirm/i.test(ps.reason || '')) return true;
    } catch (e) { /* not JSON: not a bot check we can name */ }
    return false;
  }
  if (url.includes('/watch')) {
    if (/"playabilityStatus":\{"status":"LOGIN_REQUIRED"/.test(text)) return true;
    if (!text.includes('"visitorData"')) return true;
  }
  return false;
}

// Fetch a YouTube URL, exits in priority order: WARP first (free and
// unlimited), the URnetwork residential proxy second, direct last. The
// first exit that answers without a blocking failure wins; the exit
// used and the body text are returned alongside so callers can report
// the exit and need not re-read a consumed body.
async function fetchYouTube(url, options) {
  const attempts = [];
  if (warpProxyUrl) attempts.push('warp');
  if (getUrAgent()) attempts.push('ur');
  attempts.push('direct');
  let last = null;
  let lastError = null;
  const tried = [];
  for (const kind of attempts) {
    try {
      let res;
      if (kind === 'warp') res = await fetchViaAgent(url, options, new SocksProxyAgent(warpProxyUrl));
      else if (kind === 'ur') res = await fetchViaAgent(url, options, getUrAgent());
      else res = await undiciFetch(url, options);
      const text = await res.text();
      const blocked = isBlockedStatus(res.status) || isBlockedBody(url, text);
      tried.push({ exit: kind, status: res.status, blocked });
      last = { res, exit: kind, text, attempts: tried };
      if (blocked) continue;
      return last;
    } catch (e) {
      tried.push({ exit: kind, error: scrubProxy(e.message) });
      lastError = e;
    }
  }
  if (last) return last;
  throw lastError || new Error('YouTube fetch failed');
}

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
// WARP first; a bot-check failure retries once through the URnetwork
// residential exit (metadata only: the media URL yt-dlp returns is
// fetched by the caller, not through the proxy).
async function runYtdlp(url, type, client) {
  try {
    return await runYtdlpOnce(url, type, client, warpProxyUrl);
  } catch (e) {
    const blocked = /bot|sign in to confirm|LOGIN_REQUIRED|HTTP Error 403|HTTP Error 429/i.test(e.message);
    if (!blocked || !UR_PROXY_URL) throw e;
    return runYtdlpOnce(url, type, client, UR_PROXY_URL);
  }
}

function runYtdlpOnce(url, type, client, proxyUrl) {
  return new Promise((resolve, reject) => {
    const isX = /(^|\.)(x\.com|twitter\.com)$/i.test(new URL(url).hostname);
    // The mweb client needs a PO token, which only the Python yt-dlp can
    // supply (the bgutil plugin is a Python plugin; the standalone binary
    // has no Python). Use the venv yt-dlp with the plugin for mweb.
    const useMweb = !isX && client === 'mweb' && fs.existsSync(PY_YTDLP_BIN);
    const bin = useMweb ? PY_YTDLP_BIN : YTDLP_BIN;
    const args = ['-j', '--no-playlist', '--no-warnings', '--socket-timeout', '30'];
    if (useMweb) {
      args.push('--extractor-args', 'youtube:player_client=mweb');
      args.push('--extractor-args', 'youtubepot-bgutilhttp:base_url=' + POT_URL);
    } else if (!isX && client && client !== 'default' && client !== 'mweb') {
      args.push('--extractor-args', 'youtube:player_client=' + client);
    }
    if (proxyUrl) args.push('--proxy', proxyUrl);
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
        let msg = (err || out).trim().split('\n').pop() || ('exit code ' + code);
        if (UR_PROXY_URL) msg = msg.split(UR_PROXY_URL).join('[proxy]');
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
        // Prefer a direct file over an HLS playlist: a direct mp4 is what
        // a bot can send as-is. X's direct mp4s report no vcodec/acodec,
        // so the codec filter above skips them and lands on HLS; if the
        // pick is HLS but a direct file exists, take the tallest direct
        // file at or under 720p instead. Broadcasts are HLS-only and keep
        // the HLS pick.
        const isHls = (f) => f && (f.protocol === 'm3u8_native' || f.protocol === 'm3u8' || (f.url || '').endsWith('.m3u8'));
        if (isHls(picked)) {
          const directVideo = formats.filter((f) => !isHls(f) && f.url && (f.height || 0) > 0);
          const direct720 = directVideo.filter((f) => (f.height || 0) <= 720);
          direct720.sort((a, b) => (b.height || 0) - (a.height || 0));
          picked = direct720[0] || null;
          if (!picked) {
            directVideo.sort((a, b) => (b.height || 0) - (a.height || 0));
            picked = directVideo[0] || null;
          }
          if (!picked) {
            const anyVideo = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.url);
            anyVideo.sort((a, b) => (b.height || 0) - (a.height || 0));
            picked = anyVideo[0] || null;
          }
        }
      }
      if (!picked || !picked.url) return reject(new Error('yt-dlp found no usable format'));
      resolve({
        title: info.title || 'Unknown',
        thumbnail: info.thumbnail || (info.thumbnails && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1].url : null),
        duration: info.duration || null,
        download: picked.url,
        format: picked.format_id || null,
        site: isX ? 'x' : 'youtube',
      });
    });
  });
}

// Run yt-dlp -j for any URL through WARP and return the parsed info.
// Unlike runYtdlp, this returns the full info (title, thumbnail, formats)
// instead of picking a download URL, so the caller can download the bytes
// itself. Used by /ytdlp-download for TikTok.
function runYtdlpInfo(url) {
  return new Promise((resolve, reject) => {
    const args = ['-j', '--no-playlist', '--no-warnings', '--socket-timeout', '30'];
    if (warpProxyUrl) args.push('--proxy', warpProxyUrl);
    args.push(url);
    const child = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error('yt-dlp returned unparsable output'));
      }
    });
  });
}

function forward(req, res, targetUrl, extraHeaders, viaUr) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks);
    try {
      const doFetch = viaUr ? fetchYouTube : fetch;
      const out = await doFetch(targetUrl, {
        method: req.method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}),
        body: body.length ? body : undefined,
      });
      const r = viaUr ? out.res : out;
      const text = viaUr ? out.text : await r.text();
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
      urProxy: UR_PROXY_URL ? 'configured' : 'unset',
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
    }, true);
    return;
  }
  // POST /ytfetch: forward one YouTube request (watch page or player),
  // exits in priority order: WARP first, the URnetwork proxy second,
  // direct last. The worker uses it so its VisionOS watch-page visit and
  // player call leave from the best available exit instead of
  // Cloudflare's flagged address.
  // Body: { url, method, headers, body }. Only youtube.com /watch (GET)
  // and /youtubei/v1/player (POST) are allowed. Answers with
  // { status, headers, body, exit } so the caller keeps cookies and HTML
  // and can see which exit answered.
  if (u.pathname === '/ytfetch' && req.method === 'POST') {
    (async () => {
      let input;
      try {
        input = await readJsonBody(req);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
        return;
      }
      const method = String(input.method || 'GET').toUpperCase();
      let targetUrl;
      try {
        targetUrl = new URL(String(input.url || ''));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'a valid URL is required' }));
        return;
      }
      const okHost = targetUrl.protocol === 'https:' && (targetUrl.hostname === 'www.youtube.com' || targetUrl.hostname === 'youtube.com');
      const okPath = (targetUrl.pathname === '/watch' && method === 'GET') ||
        (targetUrl.pathname === '/youtubei/v1/player' && method === 'POST');
      if (!okHost || !okPath) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'only YouTube watch and player requests are allowed' }));
        return;
      }
      const allowedHeaders = ['content-type', 'user-agent', 'cookie', 'x-youtube-client-name', 'x-youtube-client-version', 'x-goog-visitor-id', 'origin', 'referer', 'accept-language'];
      const headers = {};
      const given = (input.headers && typeof input.headers === 'object') ? input.headers : {};
      for (const k of Object.keys(given)) {
        if (allowedHeaders.includes(k.toLowerCase())) headers[k] = String(given[k]);
      }
      let out;
      try {
        out = await fetchYouTube(targetUrl.toString(), {
          method,
          headers,
          body: (method === 'POST' && input.body) ? String(input.body) : undefined,
        });
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy failed: ' + e.message }));
        return;
      }
      const r = out.res;
      const text = out.text;
      const outHeaders = { 'content-type': r.headers.get('content-type') || '' };
      if (typeof r.headers.getSetCookie === 'function') {
        outHeaders['set-cookie'] = r.headers.getSetCookie();
      } else if (r.headers.get('set-cookie')) {
        outHeaders['set-cookie'] = [r.headers.get('set-cookie')];
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: r.status, headers: outHeaders, body: text, exit: out.exit, attempts: out.attempts }));
    })();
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
      if (!url || typeof url !== 'string' || !/^https?:\/\/(www\.)?(youtube\.com|youtu\.be|x\.com|twitter\.com)\//.test(url)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'a YouTube or X URL is required' }));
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
  // POST /ytdlp-download: download one TikTok or Instagram video with
  // yt-dlp and stream its bytes back. TikTok's CDN needs the session
  // cookies and Referer that only yt-dlp sends, and Instagram's media
  // needs the Referer too, so fetching a bare media URL (the old
  // /mediafetch idea) answers 403 even from a good address. Doing the
  // whole download here, on one machine through WARP, is what works.
  // Body: { url, type }. Answers the bytes with Content-Type,
  // Content-Disposition, X-Title and X-Thumbnail, or a JSON error.
  if (u.pathname === '/ytdlp-download' && req.method === 'POST') {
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
      const type = body.type === 'audio' ? 'audio' : 'video';
      if (!url || typeof url !== 'string' || !/^https?:\/\/(www\.)?(tiktok\.com|instagram\.com)\//.test(url)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'a TikTok or Instagram URL is required' }));
        return;
      }
      if (!fs.existsSync(YTDLP_BIN)) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'yt-dlp is not installed on this server' }));
        return;
      }
      let info;
      try {
        info = await runYtdlpInfo(url);
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
        return;
      }
      const formats = info.formats || [];
      let picked = null;
      if (type === 'audio') {
        const audio = formats.filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.url);
        audio.sort((a, b) => (b.abr || 0) - (a.abr || 0));
        picked = audio[0] || null;
      } else {
        // TikTok clips are vertical: judge by the short side (width), not
        // height. Prefer a combined (video+audio) file at or under 720
        // wide, else the smallest combined file.
        const combined = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.url);
        const small = combined.filter((f) => (f.width || 0) <= 720);
        small.sort((a, b) => (b.width || 0) - (a.width || 0));
        picked = small[0] || null;
        if (!picked) {
          combined.sort((a, b) => (a.width || 0) - (b.width || 0));
          picked = combined[0] || null;
        }
        // Instagram's progressive mp4s report no codec info at all (and
        // no width/height), so the codec filter above skips them. They
        // are direct https files, already video+audio, so take one if no
        // combined format was found. (DASH video+audio would need a merge
        // and is only a fallback here.)
        if (!picked) {
          const prog = formats.filter((f) => f.protocol === 'https' && f.ext === 'mp4' && f.url && !(String(f.format_id || '').startsWith('dash')));
          picked = prog[0] || null;
        }
      }
      if (!picked) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'yt-dlp found no downloadable format' }));
        return;
      }
      const tmpFile = path.join('/tmp', 'tiktok-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.mp4');
      try {
        await new Promise((resolve, reject) => {
          const dlArgs = ['-f', picked.format_id, '-o', tmpFile, '--no-warnings', '--no-progress'];
          if (warpProxyUrl) dlArgs.push('--proxy', warpProxyUrl);
          dlArgs.push(url);
          const child = spawn(YTDLP_BIN, dlArgs, {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let err = '';
          child.stderr.on('data', (d) => { err += d.toString(); });
          child.on('error', reject);
          child.on('close', (code) => {
            if (code === 0 && fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 0) resolve();
            else reject(new Error('yt-dlp download failed' + (err ? ': ' + err.slice(0, 200) : '')));
          });
        });
      } catch (e) {
        try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
        return;
      }
      const title = info.title || 'TikTok Video';
      const thumb = info.thumbnail || '';
      const slug = String(title).normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 80).replace(/-+$/, '') || 'download';
      const ext = type === 'audio' ? 'mp3' : 'mp4';
      const size = fs.statSync(tmpFile).size;
      res.writeHead(200, {
        'Content-Type': type === 'audio' ? 'audio/mpeg' : 'video/mp4',
        'Content-Disposition': `attachment; filename="${slug}.${ext}"`,
        'X-Title': encodeURIComponent(title),
        'X-Thumbnail': thumb,
        'Content-Length': String(size),
      });
      const stream = fs.createReadStream(tmpFile);
      stream.on('close', () => { try { fs.unlinkSync(tmpFile); } catch {} });
      stream.on('error', () => { try { fs.unlinkSync(tmpFile); } catch {} });
      stream.pipe(res);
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
