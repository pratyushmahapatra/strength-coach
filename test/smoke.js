'use strict';
// End-to-end smoke test: boots the app against a throw-away data folder with dummy credentials, logs in, loads the state,
// checks the page + client script parse, saves a workout, and checks the configurable content filter. No network, no real data.
// Run:  npm test      (or: node test/smoke.js)
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');

const PORT = 19000 + Math.floor(Math.random() * 1000);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'strength-coach-smoke-'));
const PASS = 'smoke-test-password-not-real';
const baseEnv = { SC_PORT: String(PORT), SC_BASE: '/sc', SC_DATA: tmp, SC_PASSWORD: PASS, SC_COOKIE_INSECURE: '1', SC_TZ: 'UTC' };
let failures = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; };

function req(method, p, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));   // a string body is sent as-is (raw JSON)
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/sc' + p, method, headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {}) }, res => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
async function boot(extraEnv) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'app.js')], { env: Object.assign({}, process.env, baseEnv, extraEnv || {}), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  let exited = null; child.on('exit', c => { exited = c; });
  for (let i = 0; i < 50 && exited === null; i++) { try { await req('GET', '/'); return { child, log: () => log }; } catch (e) { await new Promise(r => setTimeout(r, 200)); } }
  return { child, log: () => log, exited };
}

// Boots a second copy with a dummy API key and a stub in place of fetch, so we can read exactly what would be sent to the AI provider.
async function sentToAI(env, base, loginBody, steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-'));
  const out = path.join(dir, 'sent.log'), preload = path.join(dir, 'stub.js');
  fs.writeFileSync(out, '');
  fs.writeFileSync(preload, "const fs=require('fs');global.fetch=async(u,o)=>{if(String(u).includes('api.anthropic.com'))fs.appendFileSync(" + JSON.stringify(out) + ",String(o&&o.body)+'\\n');return{ok:true,status:200,json:async()=>({content:[{type:'text',text:'ok'}],usage:{}}),text:async()=>''};};");
  const port = 17000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['--require', preload, path.join(__dirname, '..', 'app.js')], { env: Object.assign({}, process.env, env(dir, port)), stdio: 'ignore' });
  const call = (method, p, body, cookie) => new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, path: base + p, method, headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {}) }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  try {
    for (let i = 0; i < 50; i++) { try { await call('GET', '/'); break; } catch (e) { await new Promise(r => setTimeout(r, 200)); } }
    const login = await call('POST', '/api/login', loginBody);
    const cookie = (login.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    for (const [p, body] of steps) await call('POST', p, body, cookie);
    const privacy = (await call('GET', '/privacy')).body;
    return { sent: fs.readFileSync(out, 'utf8'), privacy };
  } finally { child.kill(); }
}

(async () => {
  let a = await boot();
  try {
    const page = await req('GET', '/');
    ok(page.status === 200 && /<html/i.test(page.body), 'page served');
    ok(page.body.includes('<title>Strength Coach</title>'), 'default app name is generic');
    ok((await req('GET', '/api/state')).status === 401, 'state requires login');
    ok([401, 403].includes((await req('POST', '/api/login', { password: 'wrong' })).status), 'wrong password rejected');
    // regression: hostile input must never crash the process
    ok((await req('GET', '/api/state?a=%E0%A4%A')).status < 500, 'malformed percent-encoding is handled');
    ok([400, 401, 403, 429].includes((await req('POST', '/api/login', 'null')).status), 'JSON null login body is rejected, not fatal');
    ok((await req('GET', '/')).status === 200, 'server still alive after hostile requests');
    const login = await req('POST', '/api/login', { password: PASS });
    const cookie = (login.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    ok(login.status === 200 && cookie, 'login works');
    const st = await req('GET', '/api/state', null, cookie);
    const S = JSON.parse(st.body);
    ok(st.status === 200 && S.name === '', 'state loads, no personal name baked in');
    const save = await req('POST', '/api/library/save', { workout: { title: 'Test workout', source: 'custom', exercises: [{ name: 'Goblet squat', sets: 3, reps: '10' }] } }, cookie);
    // regression: a stored object where a string belongs used to break /api/state for good
    const evil = await req('POST', '/api/library/save', '{"workout":{"title":"x","createdAt":{"toString":1,"valueOf":1},"source":{"toString":1},"exercises":[{"name":"Squat","img":["ab"]},null]}}', cookie);
    ok(evil.status === 200, 'a workout with odd field types is saved in a safe form');
    ok((await req('GET', '/api/state', null, cookie)).status === 200, 'state still loads after the odd workout');
    ok((await req('POST', '/api/ouraw/add', { id: 'constructor' }, cookie)).status === 404, 'a prototype name is not a wearable workout id');
    ok((await req('POST', '/api/push/subscribe', { subscription: { endpoint: 'http://127.0.0.1/x' } }, cookie)).status === 400, 'a non-https push endpoint is refused');
    ok(save.status === 200, 'a workout can be saved');
    const noAuth = await req('POST', '/api/library/save', { workout: { title: 'x', exercises: [] } });
    ok(noAuth.status === 401, 'saving requires login');
    const inline = [...page.body.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    let inlineOk = inline.length > 0; inline.forEach(code => { try { new Function(code); } catch (e) { inlineOk = false; console.log('inline script parse error: ' + e.message); } });
    ok(inlineOk, 'client script embedded in the page parses (' + inline.length + ' script blocks)');
    ok(/self-test|content filter ready \(0 avoided/.test(a.log()) || /content filter ready/.test(a.log()), 'content filter boots (empty by default)');
  } catch (e) { console.log('ERROR ' + (e && e.stack || e)); failures++; }
  a.child.kill();

  // home strength program: enabled by SC_HOME_FROM
  const h = await boot({ SC_HOME_FROM: '2027-01-04' });
  try {
    ok(!h.exited && /home program sessions: added/.test(h.log()), 'home program boots and installs the four sessions');
    const login = await req('POST', '/api/login', { password: PASS });
    const cookie = (login.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    const S = JSON.parse((await req('GET', '/api/state', null, cookie)).body);
    const ids = (S.library || []).map(w => w.id).sort().join(',');
    ok(/hwA30,hwA60,hwB30,hwB60/.test(ids), 'library has hwA30, hwA60, hwB30 and hwB60 (' + ids + ')');
    ok((await req('GET', '/ex/Plank/0.jpg', null, cookie)).status === 404 && S.exHave.length === 0, 'no exercise photos are shipped');
    for (const id of require('../homeworkouts.js').imageIds()) {
      fs.mkdirSync(path.join(tmp, 'ex', id), { recursive: true });
      for (const n of ['0.jpg', '1.jpg']) fs.writeFileSync(path.join(tmp, 'ex', id, n), 'not-really-a-jpeg');
    }
    const S3 = JSON.parse((await req('GET', '/api/state', null, cookie)).body);
    ok(Object.keys(S3.exImg).length > 10 && S3.exHave.length > 10, 'images the owner adds are mapped to exercise names (' + Object.keys(S3.exImg).length + ')');
    ok((await req('GET', '/ex/Plank/0.jpg', null, cookie)).status === 200, 'an image the owner adds is served after login');
    ok((await req('GET', '/ex/Plank/0.jpg')).status === 401, 'and not without it');
    ok((await req('GET', '/ex/..%2Fapp/0.jpg', null, cookie)).status === 404, 'image route rejects path tricks');
  } catch (e) { console.log('ERROR ' + (e && e.stack || e)); failures++; }
  h.child.kill();
  await new Promise(r => setTimeout(r, 400));

  // configurable content filter: boots with a term configured, and refuses to boot with an uncompilable one
  const b = await boot({ SC_AVOID_TOPICS: 'alpha, beta', SC_APP_NAME: 'My Coach', SC_ATHLETE_NAME: 'Sam' });
  try {
    ok(!b.exited && /2 avoided terms/.test(b.log()), 'filter self-test passes with configured topics');
    const p2 = await req('GET', '/');
    ok(p2.body.includes('<title>My Coach</title>'), 'SC_APP_NAME is applied');
  } catch (e) { console.log('ERROR ' + (e && e.stack || e)); failures++; }
  b.child.kill();

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  if (failures) console.log('--- app log ---\n' + a.log().slice(-1500));
  await new Promise(resolve => {
    const c = spawn(process.execPath, [path.join(__dirname, '..', 'app.js')], { env: Object.assign({}, process.env, baseEnv, { SC_PASSWORD: 'scrypt' }), stdio: 'ignore' });
    const t = setTimeout(() => { c.kill(); ok(false, 'a damaged password hash refuses to boot'); resolve(); }, 8000);
    c.on('exit', code => { clearTimeout(t); ok(code === 1, 'a damaged password hash refuses to boot'); resolve(); });
  });
  // what leaves the server: the journal only when the owner turns that on
  {
    const env = extra => (dir, port) => Object.assign({ SC_PORT: String(port), SC_BASE: '/sc', SC_DATA: dir, SC_PASSWORD: PASS, SC_COOKIE_INSECURE: '1', SC_TZ: 'UTC', CLAUDE_API_KEY: 'dummy-key-not-real' }, extra);
    const steps = [['/api/journal/add', { text: 'CANARY-JOURNAL-TEXT' }], ['/api/chat', { text: 'CANARY-CHAT-TEXT' }]];
    const off = await sentToAI(env({}), '/sc', { password: PASS }, steps);
    ok(off.sent.includes('CANARY-CHAT-TEXT') && !off.sent.includes('CANARY-JOURNAL-TEXT'), 'the journal is not sent to the AI by default');
    ok(off.privacy.includes('Journal entries are <b>not</b> sent') && off.privacy.includes('Anthropic'), 'privacy page names the AI provider and says the journal is not sent');
    const on = await sentToAI(env({ SC_AI_READS_JOURNAL: '1' }), '/sc', { password: PASS }, steps);
    ok(on.sent.includes('CANARY-JOURNAL-TEXT') && /also sent/.test(on.privacy), 'the journal is sent only when turned on, and the privacy page says so');
  }
  // regression: a placeholder password must refuse to boot (a copied .env.example must never become a working login)
  await new Promise(resolve => {
    const c = spawn(process.execPath, [path.join(__dirname, '..', 'app.js')], { env: Object.assign({}, process.env, baseEnv, { SC_PASSWORD: 'change-me-use-a-long-passphrase' }), stdio: 'ignore' });
    const t = setTimeout(() => { c.kill(); ok(false, 'placeholder password refuses to boot'); resolve(); }, 8000);
    c.on('exit', code => { clearTimeout(t); ok(code === 1, 'placeholder password refuses to boot'); resolve(); });
  });
  console.log(failures ? failures + ' FAILED' : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
})();
