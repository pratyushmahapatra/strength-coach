#!/usr/bin/env node
'use strict';
// Repo hygiene scanner: fails if anything that should never be committed shows up — API keys, private/internal
// network addresses, personal hosting hostnames, key files, runtime data stores, or non-placeholder email addresses.
//
// Run:  node scripts/security-check.js          (also runs in CI: .github/workflows/security-check.yml)
//
// YOUR OWN blocklist: put one regex per line (case-insensitive; blank lines and lines starting with # are ignored) in
// scripts/blocklist.local.txt — your name, your domain, your home street, your gym... That file is gitignored, so the
// strings you are protecting never appear in the repo itself. Point SECURITY_BLOCKLIST at a different file to override.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'data']);
const SKIP_FILES = new Set(['.env.example', 'security-check.js', 'blocklist.local.txt']);
const FORBIDDEN_FILES = [/^\.env$/, /^\.env\..+/, /^store\.json$/, /^sessions\.json$/, /^auth\.json$/, /\.pem$/, /\.key$/, /^id_(rsa|ed25519|ecdsa)/, /\.p12$/, /\.pfx$/, /^\.DS_Store$/, /\.bak/];
const ALLOWED_FORBIDDEN = new Set(['.env.example']);

// [label, regex] — kept specific to avoid false positives on legitimate code.
const RULES = [
  ['Private/internal IP address', /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/],
  ['Personal / dynamic-DNS hosting hostname', /\b[\w-]+\.(?:synology\.me|ddns\.net|duckdns\.org|dyndns\.[a-z]+|no-ip\.[a-z]+|trycloudflare\.com)\b/i],
  ['Anthropic API key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style API key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['Google API key', /AIzaSy[A-Za-z0-9_-]{20,}/],
  ['Groq API key', /gsk_[A-Za-z0-9]{20,}/],
  ['NVIDIA API key', /nvapi-[A-Za-z0-9_-]{20,}/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{20,}/],
  ['Slack token', /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['Generic secret literal', /\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"][^'"\s]{8,}['"]/i],
  ['Long hex/base64 credential assigned to a secret-looking name', /\b(?:client_secret|CLIENT_SECRET|STRAVA_CLIENT_SECRET|OURA_CLIENT_SECRET|RC_STORE_KEY|INGEST_TOKEN)\s*[:=]\s*['"]?[A-Za-z0-9+/=_-]{24,}['"]?/],
  ['SSH / PEM private key material', /-----BEGIN (?:RSA |OPENSSH |DSA |EC |ENCRYPTED )?PRIVATE KEY-----/],
  ['Email address (must be a placeholder such as admin@example.com)', /\b[a-zA-Z0-9._%+-]+@(?!example\.(com|org|net)\b)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/],
  ['GPS-looking coordinate pair (a real location?)', /\b-?\d{1,2}\.\d{4,},\s*-?\d{1,3}\.\d{4,}\b/],
];

let blocklist = [];
const blFile = process.env.SECURITY_BLOCKLIST || path.join(__dirname, 'blocklist.local.txt');
try {
  blocklist = fs.readFileSync(blFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#')).map(s => new RegExp(s, 'i'));
  console.log('security-check: using ' + blocklist.length + ' personal blocklist pattern(s) from ' + path.basename(blFile));
} catch (e) {
  console.log('security-check: no personal blocklist found (optional: scripts/blocklist.local.txt)');
}

let hits = 0;
function report(file, lineNo, label, line) {
  hits++;
  const rel = path.relative(ROOT, file);
  console.error('X ' + rel + (lineNo ? ':' + lineNo : '') + ' - ' + label + (line ? '\n    ' + line.trim().slice(0, 160) : ''));
}

function scanFile(file) {
  const name = path.basename(file);
  if (!ALLOWED_FORBIDDEN.has(name) && FORBIDDEN_FILES.some(re => re.test(name))) report(file, 0, 'File that should never be committed (secrets / runtime data / backups)', '');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return; }   // binary or unreadable
  if (text.indexOf('\u0000') !== -1) return;
  text.split('\n').forEach((line, i) => {
    for (const [label, re] of RULES) if (re.test(line)) report(file, i + 1, label, line);
    for (const re of blocklist) if (re.test(line)) report(file, i + 1, 'Matches your personal blocklist', line.replace(re, m => '[' + m.length + ' chars]'));
  });
  // the file NAME is checked against the blocklist too
  for (const re of blocklist) if (re.test(file.slice(ROOT.length))) report(file, 0, 'File name matches your personal blocklist', '');
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && !SKIP_FILES.has(entry.name)) scanFile(full);
    else if (entry.isFile() && entry.name === '.env.example') scanFile(full);   // examples are scanned too (secrets must be placeholders)
  }
}

walk(ROOT);
if (hits > 0) {
  console.error('\nsecurity-check FAILED: ' + hits + ' finding(s) above.');
  console.error('If one is a false positive, tighten the pattern in scripts/security-check.js rather than deleting the check.');
  process.exit(1);
}
console.log('security-check passed: no secrets, private IPs, personal hostnames, key files or runtime data found.');
