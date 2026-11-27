// Small supervisor for the YouTube PO token provider server.
// Starts the bgutil-pot token server (a single Rust binary) and keeps it alive.
// Works on Render (reads PORT) and on any Node.js host.
// If the binary is missing at startup, it is downloaded from the official
// GitHub release (jim60105/bgutil-ytdlp-pot-provider-rs) before starting.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || process.env.SERVER_PORT || 4416;
const BIN = path.join(__dirname, 'bgutil-pot');
const RELEASE_URL = 'https://github.com/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-pot-linux-x86_64';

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

function start() {
  console.log('Starting bgutil-pot server on 0.0.0.0:' + PORT);
  const child = spawn(BIN, ['server', '--host', '0.0.0.0', '--port', String(PORT)], { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    console.log('bgutil-pot exited (code ' + code + ', signal ' + signal + '). Restarting in 5s...');
    setTimeout(start, 5000);
  });
  child.on('error', (err) => {
    console.error('Failed to start bgutil-pot: ' + err.message);
    setTimeout(start, 5000);
  });
}
start();
