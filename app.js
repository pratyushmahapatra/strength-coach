'use strict';
/*
 * Strength Coach — a self-hosted, single-user strength-training companion.
 * Single-file Node HTTP server, no required npm dependencies. JSON store on disk (sealed at rest when SC_STORE_KEY is set).
 *
 * Core: Oura readiness (optional), workout-sheet scanning (photo/PDF -> structured workout), workout player (set/rest timers,
 * reps + weight logging), weekly planner with AI assist, and a two-way coach chat.
 *
 * AI: Claude only. Haiku for frequent coaching, Opus for sheet scanning. EVERY AI output passes a deterministic content filter
 * (see the SAFETY section) that you configure with SC_AVOID_TOPICS; the filter self-tests at boot and the app refuses to start if it fails.
 * Everything personal comes from environment variables or data/ — never from this code. See README.md.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let webpush = null; try { webpush = require('web-push'); } catch (e) { /* installed at deploy; push disabled until then */ }

// ---------- config ----------
const PORT = parseInt(process.env.SC_PORT || '8081', 10);
const HOST = process.env.SC_HOST || '127.0.0.1';   // loopback by default; put a TLS reverse proxy in front (see README)
const BASE = (process.env.SC_BASE || '/strength-coach').replace(/\/+$/, '');
const SEC = require('./sec.js');
// Fail closed: no built-in fallback credentials. SC_PASSWORD may be plain or a `node sec.js hash` string.
const PASSWORD = process.env.SC_PASSWORD || '';
process.on('unhandledRejection', e => console.error('[unhandledRejection] ' + (e && e.stack || e)));
if (/change-?me/i.test(PASSWORD)) { console.error('FATAL: SC_PASSWORD still holds a placeholder value — set a real secret'); process.exit(1); }
if (!PASSWORD) { console.error('FATAL: set SC_PASSWORD — refusing to start with no credentials'); process.exit(1); }
const STORE_KEY = SEC.parseKey(process.env.SC_STORE_KEY || '');   // optional: encrypts store.json + photos at rest when set
if (!STORE_KEY) console.error('WARNING: SC_STORE_KEY not set — store.json and photos are written in plaintext');
const DATA_DIR = process.env.SC_DATA || path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const TZ = process.env.SC_TZ || 'UTC';   // IANA zone, e.g. America/New_York — decides what "today" means
const APP_NAME = (process.env.SC_APP_NAME || 'Strength Coach').replace(/[<>"'&`$\\]/g, '').slice(0, 40) || 'Strength Coach';
const APP_SHORT = APP_NAME.slice(0, 20);
const ATHLETE_NAME = (process.env.SC_ATHLETE_NAME || '').replace(/[<>"'&`$\\]/g, '').trim().slice(0, 40);   // optional: used only for the greeting
const ORIGIN = (process.env.SC_ORIGIN || 'http://localhost:' + PORT).replace(/\/+$/, '');   // the public https origin of YOUR deployment (OAuth callback)
const PUBLIC_URL = ORIGIN + BASE;
fs.mkdirSync(DATA_DIR, { recursive: true });
const AUTH = SEC.createAuth({ file: path.join(DATA_DIR, 'sessions.json'), cookie: 'sc_auth', base: BASE, password: PASSWORD, secure: process.env.SC_COOKIE_INSECURE !== '1' });

const OURA = {
  id: process.env.OURA_CLIENT_ID || '', secret: process.env.OURA_CLIENT_SECRET || '',
  authUrl: 'https://cloud.ouraring.com/oauth/authorize', tokenUrl: 'https://api.ouraring.com/oauth/token',
  scope: 'daily heartrate workout personal', cb: PUBLIC_URL + '/api/oura/callback' // 'workout' scope: ring/manual workouts
};

// ---------- date helpers (SC_TZ time zone) ----------
function ymd(d) { return d.toLocaleDateString('en-CA', { timeZone: TZ }); }
function todayStr() { return ymd(new Date()); }
function parseYMD(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function addDays(s, n) { const d = parseYMD(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function dowMon0(s) { const d = parseYMD(s); return (d.getUTCDay() + 6) % 7; } // Mon=0..Sun=6
function daysBetween(a, b) { return Math.round((parseYMD(b) - parseYMD(a)) / 86400000); }
const WEEKDAY = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function to(ms) { try { return AbortSignal.timeout(ms); } catch (e) { return undefined; } }

// ---------- store ----------
function loadStore() {
  let raw; try { raw = fs.readFileSync(STORE_FILE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') { console.error('FATAL: cannot read ' + STORE_FILE + ': ' + e.message); process.exit(1); } return {}; }   // first run: no file yet
  // A file that exists but can't be read (wrong/missing key, corruption) must STOP the app — silently
  // starting empty would overwrite the real data on the next save.
  try { return JSON.parse(SEC.unseal(raw, STORE_KEY)); }
  catch (e) { console.error('FATAL: cannot read ' + STORE_FILE + ': ' + e.message); process.exit(1); }
}
function saveStore(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const txt = JSON.stringify(s, null, STORE_KEY ? 0 : 2);
  SEC.writeAtomic(STORE_FILE, STORE_KEY ? SEC.seal(txt, STORE_KEY) : txt);
}
let store = loadStore();
store.integrations = store.integrations || {};
store.oauth = store.oauth || {};
store.sync = store.sync || {};
store.daily = store.daily || {};        // date -> {readiness,temp,hrv,rhr,resp,sleepH}
store.library = store.library || [];    // [{id,title,source,createdAt,trainerNotes,exercises:[{name,sets,reps,weightNote,restSec,formNotes}]}]
store.plan = store.plan || {};          // '0'..'6' (Mon..Sun) -> [workoutId]
store.sessions = store.sessions || [];  // [{id,date,ts,workoutId,title,entries:[{ex,set,reps,weight}],durationMin,feel,note,reaction}]
store.chat = store.chat || [];          // {role:'you'|'coach', text, ts}
store.gentle = store.gentle || {};      // date -> true
store.ai = store.ai || { counts: {}, daily: null };
store.filterLog = store.filterLog || []; // audit trail of filter interventions
store.journal = store.journal || [];     // [{ts,date,text}] — private; sent to the AI only with SC_AI_READS_JOURNAL=1
store.checkins = store.checkins || {};   // date -> {energy:1-5} (optional, skippable)
store.push = store.push || { vapid: null, subs: [] };
store.ai.weekly = store.ai.weekly || null; // Sunday reflection {date,text}
store.photos = store.photos || [];         // milestones album: [{id,date,ts,note}]; jpegs in DATA_DIR/photos/.
                                           // PRIVATE BY DESIGN: never enters AI context, never mentioned by the coach.
store.planOverrides = store.planOverrides || {}; // date -> [ids]: TODAY-only tweaks (9AM adjust); never touches the weekly template
store.planChat = store.planChat || [];      // planning-session thread (reset at each session start)
store.ai.weekDraft = store.ai.weekDraft || null; // {days,focus,note} proposed during a planning session
store.ai.sessionDraft = store.ai.sessionDraft || null; // {title,exercises,date} a session the coach assembled in chat
store.ai.weekFocus = store.ai.weekFocus || null; // {weekStart,focus} agreed at planning — steers all coaching that week
store.settings = store.settings || { planDay: 6 };  // planDay Mon=0..Sun=6 — their weekly-planning ritual day
store.ai.adjust = store.ai.adjust || null;  // 9AM suggestion {date,action:'keep'|'gentle'|'swap',ids,note,applied,dismissed}
store.ouraW = store.ouraW || {};           // ring-detected workouts by oura id: {id,day,activity,minutes,intensity}
store.ouraDismissed = store.ouraDismissed || {}; // oura workout ids they said "not this one" to
store.ouraAdded = store.ouraAdded || {};   // oura workout ids already added to history
store.reminders = store.reminders || [];   // [{id,label,time'HH:MM'|null,push,showToday,enabled}] — their own daily-care items
store.reminderDone = store.reminderDone || {}; // date -> {reminderId:true} check-offs

// ============================================================
// SAFETY — deterministic content filter.
// Every AI-generated string passes through here before being stored or shown. Set SC_AVOID_TOPICS to a comma-separated list of words or
// word-stems the coach must never write (any topic you want kept out of coaching). Each term blocks any word STARTING with it, case-insensitively.
// Over-blocking is accepted by design. With the list empty the filter passes everything through (the pipeline stays in place).
// The app refuses to boot if the self-test fails or a term cannot be compiled.
// ============================================================
const AVOID_TOPICS = (process.env.SC_AVOID_TOPICS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).slice(0, 80);
const esc_re = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let BLOCK_PATTERNS;
try { BLOCK_PATTERNS = AVOID_TOPICS.map(t => new RegExp('\\b' + esc_re(t), 'i')); }
catch (e) { console.error('[SAFETY] SC_AVOID_TOPICS could not be compiled — refusing to start: ' + e.message); process.exit(1); }
function filterHits(text) {
  if (!text) return [];
  const hits = [];
  for (const p of BLOCK_PATTERNS) { const m = String(text).match(p); if (m) hits.push(m[0]); }
  return hits;
}
function redact(text) {
  let out = String(text || '');
  for (const p of BLOCK_PATTERNS) out = out.replace(new RegExp(p.source, p.flags + 'g'), '—');
  return out;
}
function logFilter(where, hits, text) {
  store.filterLog.push({ ts: new Date().toISOString(), where, hits, sample: String(text || '').slice(0, 120) });
  store.filterLog = store.filterLog.slice(-50);
  console.error('[SAFETY] filter intervened at ' + where + ': ' + hits.join(', '));
}
const CANNED_REPLY = 'Let’s keep it simple today: listen to your body, move with intention, and take whatever rest you need — that’s always a good plan. I’m here whenever you want to talk training.';

// Boot self-test: fail closed. If the filter ever regresses, the app must not run.
const FILTER_MUST_PASS = [
  'The forecast calls for light rain tomorrow',
  'Remember to drink water and stretch afterwards'
];
(function selfTest() {
  const fail = [];
  AVOID_TOPICS.forEach(t => { const probe = 'a sentence that mentions ' + t + ' here'; if (filterHits(probe).length === 0) fail.push('MISSED: ' + probe); });
  FILTER_MUST_PASS.forEach(t => { if (AVOID_TOPICS.length && !AVOID_TOPICS.some(a => t.toLowerCase().includes(a)) && filterHits(t).length > 0) fail.push('FALSE-POSITIVE (' + filterHits(t).join(',') + '): ' + t); });
  if (fail.length) { console.error('[SAFETY] FILTER SELF-TEST FAILED — refusing to start:\n' + fail.join('\n')); process.exit(1); }
  console.log('[SAFETY] content filter ready (' + AVOID_TOPICS.length + ' avoided term' + (AVOID_TOPICS.length === 1 ? '' : 's') + ')');
})();

// ---------- AI (Claude only; private) ----------
const AI = {
  claudeKey: process.env.CLAUDE_API_KEY || '',
  coachModel: process.env.COACH_MODEL || 'claude-haiku-4-5',   // frequent: chat, notes, plan assist
  opusModel: process.env.CLAUDE_MODEL || 'claude-opus-4-8',    // rare: sheet scanning
  COACH_CAP: 80, OPUS_CAP: 12
};
function aiEnabled() { return !!AI.claudeKey; }
function budgetOk(kind) {
  const d = todayStr(), c = store.ai.counts;
  if (c.date !== d) { c.date = d; c.coach = 0; c.opus = 0; }
  const cap = kind === 'opus' ? AI.OPUS_CAP : AI.COACH_CAP;
  if ((c[kind] || 0) >= cap) return false;
  c[kind] = (c[kind] || 0) + 1; return true;
}

// The hard rules injected into EVERY system prompt. The deterministic filter above
// is the enforcement backstop; this is the first line of defense.
const SAFETY_SYS = 'ABSOLUTE CONTENT RULES — these override everything else and apply to every word you write:\n' +
  (AVOID_TOPICS.length ? '- NEVER mention or allude to any of these topics, in any form: ' + AVOID_TOPICS.join(', ') + '. No exceptions.\n' : '') +
  '- You are a coach, not a clinician: never diagnose. If the athlete reports chest pain, fainting, or pain that persists, tell them to stop and seek medical care.\n' +
  '- A missed session is fine and unremarkable; rest is always a valid choice.\n';

// Low-level Anthropic call. content may be a string or an array of content blocks
// (for vision/PDF). System is sent as a cached block — inert below the 4096-token
// floor today, auto-engages if context grows.
async function anthropicCall(system, content, maxTok, model, timeoutMs) {
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      signal: to(timeoutMs || 60000), method: 'POST',
      headers: { 'x-api-key': AI.claudeKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, max_tokens: maxTok || 800,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content }]
      })
    });
    const j = await r.json();
    if (j.error) { console.error('[AI] ' + model + ': ' + JSON.stringify(j.error).slice(0, 200)); return null; }
    return ((j.content && j.content[0] && j.content[0].text) || '').trim() || null;
  } catch (e) { console.error('[AI] ' + model + ' exception: ' + e.message); return null; }
}

// Safety pipeline for ALL coaching text, any model:
// prompt rules -> generate -> filter -> (regenerate once, sterner) -> canned fallback.
async function safeGen(system, prompt, maxTok, where, model, budgetKind) {
  if (!AI.claudeKey || !budgetOk(budgetKind)) return null;
  const sys = SAFETY_SYS + '\n' + system;
  let txt = await anthropicCall(sys, prompt, maxTok, model, 60000);
  if (txt === null) return null;
  let hits = filterHits(txt);
  if (hits.length) {
    logFilter(where + '/attempt1', hits, txt);
    txt = await anthropicCall(sys + '\nYOUR PREVIOUS REPLY VIOLATED THE ABSOLUTE CONTENT RULES (it contained: ' + hits.join(', ') + '). Rewrite with zero references of that kind.', prompt, maxTok, model, 60000);
    hits = txt === null ? [] : filterHits(txt);
    if (txt === null) return null;
    if (hits.length) { logFilter(where + '/attempt2-canned', hits, txt); saveStore(store); return CANNED_REPLY; }
  }
  return txt;
}
function coachSafeGen(system, prompt, maxTok, where) { return safeGen(system, prompt, maxTok, where, AI.coachModel, 'coach'); }

// ---------- built-in gentle sessions (always available; not editable/deletable) ----------
// Conservative, low-impact movement for easy or recovery days.
const BUILTIN_GENTLE = [
  {
    id: 'g1', title: 'Light full-body strength', source: 'builtin', gentle: true,
    trainerNotes: 'About 20 minutes with light weights. Smooth, controlled reps; stop anything that hurts.',
    exercises: [
      { name: 'Goblet squat', sets: 2, reps: '8', weightNote: 'light', restSec: 45, formNotes: 'Chest tall, sit between the heels, drive up.' },
      { name: 'Incline push-up', sets: 2, reps: '8', weightNote: '', restSec: 45, formNotes: 'Hands on a bench, body in one line.' },
      { name: 'One-arm DB row', sets: 2, reps: '8/side', weightNote: 'light', restSec: 45, formNotes: 'Flat back, pull the elbow to the hip.' },
      { name: 'Glute bridge', sets: 2, reps: '10', weightNote: '', restSec: 45, formNotes: 'Ribs down, squeeze at the top.' },
      { name: 'Dead bug', sets: 2, reps: '6/side', weightNote: '', restSec: 45, formNotes: 'Low back stays on the floor; exhale as the arm and leg reach.' }
    ]
  },
  {
    id: 'g2', title: 'Full-body mobility flow', source: 'builtin', gentle: true,
    trainerNotes: 'About 10 minutes. Move like syrup — this is a recovery day favorite.',
    exercises: [
      { name: 'Cat-cow', sets: 2, reps: '8', weightNote: '', restSec: 20, formNotes: 'Match the movement to your breath.' },
      { name: 'World’s greatest stretch', sets: 2, reps: '5/side', weightNote: '', restSec: 30, formNotes: 'Long spine, rotate from the mid-back.' },
      { name: 'Hip flexor stretch', sets: 2, reps: '30s/side', weightNote: '', restSec: 20, formNotes: 'Tuck the pelvis slightly; squeeze the back-leg glute.' },
      { name: 'Thoracic openers', sets: 2, reps: '8/side', weightNote: '', restSec: 20, formNotes: 'Follow your hand with your eyes.' },
      { name: 'Child\u2019s pose hold', sets: 1, reps: '60s', weightNote: '', restSec: null, formNotes: 'Knees wide, arms long, breathe low and slow.' }
    ]
  },
  {
    id: 'g3', title: 'Gentle strength foundations', source: 'builtin', gentle: true,
    trainerNotes: 'About 15 minutes. Light and controlled — a "something is better than nothing" day that still counts.',
    exercises: [
      { name: 'Box squat to bench', sets: 2, reps: '8', weightNote: 'bodyweight', restSec: 45, formNotes: 'Slow 3-count lower, light touch, drive through the heels.' },
      { name: 'Wall push-up', sets: 2, reps: '10', weightNote: '', restSec: 45, formNotes: 'Body in one line; push the floor away at the top.' },
      { name: 'Suitcase carry', sets: 2, reps: '30s/side', weightNote: 'light DB', restSec: 45, formNotes: 'Stay tall — don’t lean away from the weight.' },
      { name: 'Band row', sets: 2, reps: '12', weightNote: 'light band', restSec: 45, formNotes: 'Lead with the elbow, squeeze the shoulder blade.' },
      { name: 'Standing calf raise', sets: 2, reps: '12', weightNote: '', restSec: 30, formNotes: 'Pause a beat at the top.' }
    ]
  },
  {
    id: 'g4', title: 'Band lower-body builder', source: 'builtin', gentle: true,
    trainerNotes: 'About 15 minutes with just a resistance band. Glutes and hips love this one — keep every rep smooth.',
    exercises: [
      { name: 'Banded glute bridge', sets: 2, reps: '12', weightNote: 'band above knees', restSec: 40, formNotes: 'Press the knees gently out into the band the whole time.' },
      { name: 'Banded lateral walk', sets: 2, reps: '10/side', weightNote: 'band above knees', restSec: 40, formNotes: 'Stay low and level — no waddling side to side.' },
      { name: 'Banded clamshell', sets: 2, reps: '12/side', weightNote: '', restSec: 30, formNotes: 'Small range, feel the side of the hip, hips stacked.' },
      { name: 'Band good morning', sets: 2, reps: '10', weightNote: 'band under feet, over shoulders', restSec: 40, formNotes: 'Hinge at the hips, long flat back, soft knees.' },
      { name: 'Standing band kickback', sets: 2, reps: '10/side', weightNote: '', restSec: 30, formNotes: 'Squeeze the glute, don’t arch the low back.' }
    ]
  },
  {
    id: 'g5', title: 'Dumbbell upper-body basics', source: 'builtin', gentle: true,
    trainerNotes: 'About 15 minutes with light dumbbells. Posture and pulling strength — an antidote to desk-and-phone slouching.',
    exercises: [
      { name: 'DB bent-over row', sets: 2, reps: '10', weightNote: 'light DBs', restSec: 45, formNotes: 'Flat back, lead with the elbows, squeeze the shoulder blades.' },
      { name: 'DB floor press', sets: 2, reps: '10', weightNote: 'light DBs', restSec: 45, formNotes: 'Elbows about 45° from the body; press smooth.' },
      { name: 'Seated DB shoulder press', sets: 2, reps: '8', weightNote: 'light DBs', restSec: 45, formNotes: 'Ribs down — don’t flare; stop shy of grinding.' },
      { name: 'DB biceps curl', sets: 2, reps: '10', weightNote: '', restSec: 30, formNotes: 'Elbows pinned to your sides.' },
      { name: 'Farmer hold', sets: 2, reps: '30s', weightNote: 'medium DBs', restSec: 45, formNotes: 'Tall posture, shoulders back, breathe normally.' }
    ]
  },
  {
    id: 'g6', title: 'Easy spin + full stretch', source: 'builtin', gentle: true,
    trainerNotes: 'About 20 minutes. Blood-flow day: an easy cycle you could hold a conversation through, then a head-to-toe stretch.',
    exercises: [
      { name: 'Easy stationary cycle', sets: 1, reps: '10-12 min', weightNote: 'conversational pace', restSec: 60, formNotes: 'If you couldn’t chat through it, ease off.' },
      { name: 'Hip flexor stretch', sets: 1, reps: '45s/side', weightNote: '', restSec: 15, formNotes: 'Tuck the pelvis slightly; squeeze the back-leg glute.' },
      { name: 'Figure-4 stretch', sets: 1, reps: '45s/side', weightNote: '', restSec: 15, formNotes: 'Ankle over knee, sit back gently.' },
      { name: 'Hamstring strap stretch', sets: 1, reps: '45s/side', weightNote: 'band or towel', restSec: 15, formNotes: 'Leg long, back of the knee soft.' },
      { name: 'Chest doorway opener', sets: 1, reps: '30s/side', weightNote: '', restSec: 15, formNotes: 'Forearm on the frame, step gently through.' },
      { name: 'Child\u2019s pose hold', sets: 1, reps: '60s', weightNote: '', restSec: null, formNotes: 'Knees wide, arms long, slow low breaths.' }
    ]
  }
];
function findWorkout(id) { return store.library.find(w => w.id === id) || BUILTIN_GENTLE.find(w => w.id === id) || null; }

// ---------- optional home strength program (Tue = A, Thu = B; one month at a time) ----------
// Off by default. When enabled (see below) the four home-program workouts from homeworkouts.js (hwA60/hwA30/hwB60/hwB30, lighter low-impact
// dose) are added to the library once and A/B placed on Tuesday/Thursday without removing anything already planned there. They are
// ordinary workouts: edit or delete them freely. FAIL CLOSED: if any of the text trips the content filter, nothing is written.
// SC_HOME_FROM=YYYY-MM-DD (week 1 = the Monday on/before it) or SC_HOME_PROGRAM=1 (week 1 = the week of first start) turns the program on.
const HOME_DOSE = process.env.SC_HOME_DOSE === 'light' ? 'light' : 'main';   // main | light (the lower-impact version of every move)
const HOME_ON = /^\d{4}-\d{2}-\d{2}$/.test(process.env.SC_HOME_FROM || '') || process.env.SC_HOME_PROGRAM === '1';
let HW = null;
if (HOME_ON) {
  try {
    HW = require('./homeworkouts.js');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(process.env.SC_HOME_FROM || '') && !store.settings.homeStart) { store.settings.homeStart = new Date().toLocaleDateString('en-CA', { timeZone: TZ }); saveStore(store); }
    HW.setStart(process.env.SC_HOME_FROM || store.settings.homeStart);
  } catch (e) { HW = null; console.error('home program not loaded: ' + e.message); }
}
// The program changes every week (one month at a time), so the four home-program workouts (hwA60/hwA30/hwB60/hwB30) are refreshed IN
// PLACE to the current week's version: same ids, so the plan and history keep working. Never re-adds one that was deleted, never
// touches the plan after the first install. FAIL CLOSED: a content-filter hit means nothing is written.
// exercise name (superset prefix stripped, normalized) -> form-image id, from every week of the home program and the library
// Exercise form images are not shipped. Add your own as data/ex/<id>/0.jpg and 1.jpg; only complete pairs are shown.
function exHave() {
  try { return fs.readdirSync(path.join(DATA_DIR, 'ex')).filter(id => fs.existsSync(path.join(DATA_DIR, 'ex', id, '0.jpg')) && fs.existsSync(path.join(DATA_DIR, 'ex', id, '1.jpg'))); } catch (e) { return []; }
}
function exImgMap() {
  const m = {}, key = n => normEx(String(n || '').replace(/^[A-Za-z][0-9]+[ ).-] */, ''));
  const add = e => { if (e && e.img && fs.existsSync(path.join(DATA_DIR, 'ex', e.img, '0.jpg'))) m[key(e.name)] = e.img; };
  if (HW) HW.WEEKS.forEach(w => HW.allFor(HOME_DOSE, w.start).forEach(s => s.exercises.forEach(add)));
  store.library.forEach(w => (w.exercises || []).forEach(add));
  return m;
}
function syncHomeProgram() {
  if (!HW) return;
  const day = todayStr(), wk = HW.WEEKS[HW.weekIndexFor(day)];
  if (store.settings.homeProgramWeek === wk.start && store.settings.homeProgramV >= 3) return;
  const list = HW.allFor(HOME_DOSE, day), hits = filterHits(JSON.stringify(list));
  if (hits.length) { console.error('[SAFETY] home program sessions NOT refreshed — content filter hit: ' + hits.join(', ')); return; }
  const fresh = list.map(x => ({ id: 'hw' + x.key + x.minutes, title: x.title.replace(/ \((60|30) min\)$/, '') + ' · ' + x.week.replace(/^Week ([0-9]+) · /, 'week $1, ') + ' (' + x.minutes + ' min)', source: 'home', createdAt: new Date(0).toISOString(), trainerNotes: x.trainerNotes, exercises: x.exercises }));
  const firstInstall = !store.settings.homeProgramV;
  for (const w of fresh) {
    const cur = store.library.find(x => x.id === w.id);
    if (cur && cur.source === 'home') Object.assign(cur, { title: w.title, trainerNotes: w.trainerNotes, exercises: JSON.parse(JSON.stringify(w.exercises)) });
    else if (!cur && firstInstall) store.library.push(JSON.parse(JSON.stringify(w)));
  }
  if (firstInstall) [['1', 'hwA60'], ['3', 'hwB60']].forEach(([d, id]) => { const cur = store.plan[d] = store.plan[d] || []; if (cur.length < 3 && cur.indexOf(id) < 0) cur.push(id); });
  store.settings.homeProgramV = 3; store.settings.homeProgramWeek = wk.start; saveStore(store);
  console.log('home program sessions: ' + (firstInstall ? 'added' : 'refreshed') + ' for ' + wk.label);
}
syncHomeProgram();
setInterval(() => { try { syncHomeProgram(); } catch (e) { console.error('syncHomeProgram failed: ' + e.message); } }, 60 * 60 * 1000);
// what's actually on for a DATE: a per-date override (9AM adjust) wins over the weekly template
function effectiveIds(date) { return store.planOverrides[date] || store.plan[String(dowMon0(date))] || []; }

// ---------- exercise catalog ----------
// Every exercise from every scanned sheet, pooled into one pickable list.
// DERIVED, never stored: the moment a new sheet is scanned its exercises are in
// circulation, carrying the trainer's own cues. Newest sheet wins on conflicting
// rep schemes (that's the current prescription); cues/rest survive if the new sheet omits them.
function normEx(n) { return String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function exerciseCatalog() {
  const out = {};
  const recentCut = addDays(todayStr(), -14);
  const src = store.library.map(w => ({ w, when: typeof w.createdAt === 'string' ? w.createdAt.slice(0, 10) : '', builtin: false }))
    .concat(BUILTIN_GENTLE.map(w => ({ w, when: '', builtin: true })));
  src.sort((a, b) => (a.when || '') < (b.when || '') ? -1 : 1); // oldest first, so newer overwrites
  for (const s of src) {
    for (const e of (s.w.exercises || [])) {
      const k = normEx(e.name); if (!k) continue;
      const prev = out[k];
      out[k] = {
        key: k,
        name: e.name,
        sets: e.sets, reps: e.reps,
        weightNote: e.weightNote || (prev ? prev.weightNote : ''),
        restSec: e.restSec != null ? e.restSec : (prev ? prev.restSec : null),
        formNotes: e.formNotes || (prev ? prev.formNotes : ''),
        from: prev ? [...new Set(prev.from.concat(s.w.title))] : [s.w.title],
        builtin: prev ? (prev.builtin && s.builtin) : s.builtin,
        isNew: (prev && prev.isNew) || (!prev && !s.builtin && s.when >= recentCut)
      };
    }
  }
  return Object.values(out).sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);
}

// ---------- Oura ----------
function tokenValid(t) { return t && t.access && t.expires_at && (t.expires_at * 1000 - Date.now() > 120000); }
async function oauthPost(tokenUrl, params) {
  const r = await fetch(tokenUrl, {
    signal: to(15000), method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  return r.json();
}
async function ouraExchange(code) {
  const j = await oauthPost(OURA.tokenUrl, { grant_type: 'authorization_code', code, redirect_uri: OURA.cb, client_id: OURA.id, client_secret: OURA.secret });
  if (!j.access_token) throw new Error('oura token: ' + JSON.stringify(j).slice(0, 160));
  return { access: j.access_token, refresh: j.refresh_token, expires_at: Math.floor(Date.now() / 1000) + (j.expires_in || 86400) };
}
async function ouraRefresh() {
  const t = store.integrations.oura; if (!t || !t.refresh) return null;
  const j = await oauthPost(OURA.tokenUrl, { grant_type: 'refresh_token', refresh_token: t.refresh, client_id: OURA.id, client_secret: OURA.secret });
  if (!j.access_token) return null;
  store.integrations.oura = { access: j.access_token, refresh: j.refresh_token || t.refresh, expires_at: Math.floor(Date.now() / 1000) + (j.expires_in || 86400) };
  saveStore(store); return store.integrations.oura;
}
async function ouraToken() { let t = store.integrations.oura; if (!t) return null; if (!tokenValid(t)) t = await ouraRefresh(); return t && t.access; }

async function syncOura() {
  const access = await ouraToken(); if (!access) return { ok: false, reason: 'not connected' };
  const end = todayStr(), start = addDays(end, -21);
  const H = { Authorization: 'Bearer ' + access };
  async function get(p) {
    const r = await fetch('https://api.ouraring.com/v2/usercollection/' + p + '?start_date=' + start + '&end_date=' + end, { headers: H, signal: to(20000) });
    if (!r.ok) return null; return r.json();
  }
  const readiness = await get('daily_readiness');
  const sleep = await get('sleep');
  if (readiness && readiness.data) readiness.data.forEach(d => {
    if (!d.day) return; store.daily[d.day] = store.daily[d.day] || {};
    if (d.score != null) store.daily[d.day].readiness = d.score;
    if (d.temperature_deviation != null) store.daily[d.day].temp = d.temperature_deviation;
  });
  // Only real nights count: naps and "rest" records must never overwrite the main sleep.
  // Keep the longest long_sleep per day; days with no long_sleep get their sleep fields cleared.
  if (sleep && sleep.data) {
    const nights = {};
    sleep.data.forEach(s => {
      if (!s.day || s.type !== 'long_sleep') return;
      if (!nights[s.day] || (s.total_sleep_duration || 0) > (nights[s.day].total_sleep_duration || 0)) nights[s.day] = s;
    });
    for (let i = 0; ; i++) {
      const d = addDays(start, i); if (d > end) break;
      const n = nights[d];
      if (n) {
        store.daily[d] = store.daily[d] || {};
        if (n.average_hrv != null) store.daily[d].hrv = n.average_hrv;
        if (n.lowest_heart_rate != null) store.daily[d].rhr = n.lowest_heart_rate;
        if (n.total_sleep_duration != null) store.daily[d].sleepH = Math.round(n.total_sleep_duration / 360) / 10;
      } else if (store.daily[d]) { delete store.daily[d].hrv; delete store.daily[d].rhr; delete store.daily[d].sleepH; }
    }
  }
  // sleep SCORE lives in its own endpoint (summary often arrives before the detailed session)
  const dSleep = await get('daily_sleep');
  if (dSleep && dSleep.data) dSleep.data.forEach(x => {
    if (!x.day || x.score == null) return;
    store.daily[x.day] = store.daily[x.day] || {};
    store.daily[x.day].sleepScore = x.score;
  });
  // daily steps (same 'daily' scope)
  const dAct = await get('daily_activity');
  if (dAct && dAct.data) dAct.data.forEach(x => {
    if (!x.day || x.steps == null) return;
    store.daily[x.day] = store.daily[x.day] || {};
    store.daily[x.day].steps = x.steps;
  });
  // ring-detected workouts -> gentle "want it in your history?" suggestions
  const ouraWk = await get('workout');
  if (ouraWk && ouraWk.data) ouraWk.data.forEach(w => {
    if (!w.id || !w.day || store.ouraW[w.id]) return;
    let mins = null;
    if (w.start_datetime && w.end_datetime) mins = Math.round((Date.parse(w.end_datetime) - Date.parse(w.start_datetime)) / 60000);
    store.ouraW[w.id] = { id: w.id, day: w.day, activity: w.activity || 'workout', minutes: mins, intensity: w.intensity || null };
  });
  // keep the map bounded (drop entries older than 30 days)
  const cut = addDays(todayStr(), -30);
  for (const k of Object.keys(store.ouraW)) if ((store.ouraW[k].day || '') < cut) { delete store.ouraW[k]; delete store.ouraDismissed[k]; delete store.ouraAdded[k]; }
  store.sync.oura = new Date().toISOString();
  saveStore(store); return { ok: true };
}

// ---------- coaching context ----------
// The journal is private by default. It becomes part of what the AI coach reads only with SC_AI_READS_JOURNAL=1.
const JOURNAL_AI = process.env.SC_AI_READS_JOURNAL === '1';
const COACH_BG = 'You are the personal training coach inside "' + APP_NAME + '", the private strength-training app of one athlete' + (ATHLETE_NAME ? ', ' + ATHLETE_NAME : '') + '. They may work with an in-person trainer who gives them printed workout sheets; this app is where they plan, do, and reflect on those workouts. Coaching style: warm, encouraging, specific, brief. Celebrate consistency and strength gains. Favor recovery when their body asks for it. EQUIPMENT: assume only what the athlete has told you about; ask once if it matters for a suggestion. ' + (HOME_ON ? 'HOME PROGRAM SESSIONS: on Tuesdays ("Home strength A: upper strength + power") and Thursdays ("Home strength B: lower strength + power") they train at home, 60 minutes or a 30-minute version, ' + (HOME_DOSE === 'light' ? 'with low-impact power options. ' : '') + 'Treat them as the main strength sessions on those days and keep them in the weekly plan unless asked otherwise.' : '');

function exerciseLastLoads() {
  const last = {};
  const sess = store.sessions.slice(-60);
  for (const s of sess) for (const e of (s.entries || [])) {
    const k = (e.ex || '').toLowerCase().trim(); if (!k) continue;
    last[k] = { name: e.ex, weight: e.weight, reps: e.reps, date: s.date };
  }
  return last;
}
function ctx() {
  const today = todayStr();
  const days = Object.keys(store.daily).sort().slice(-7).map(d => {
    const x = store.daily[d];
    return d + ': readiness ' + (x.readiness ?? '?') + ', HRV ' + (x.hrv != null ? Math.round(x.hrv) : '?') + ', RHR ' + (x.rhr ?? '?') + ', sleep ' + (x.sleepH ?? '?') + 'h' + (x.sleepScore != null ? ' (score ' + x.sleepScore + ')' : '') + (x.steps != null ? ', ' + x.steps + ' steps' : '');
  });
  const sess = store.sessions.slice(-8).map(s => {
    if (s.source === 'oura') return s.date + ': ' + s.title + ' — ring-detected activity, ' + (s.durationMin || '?') + ' min';
    if (s.source === 'checkoff') return s.date + ': ' + s.title + ' — checked off as done (no sets logged)';
    if (s.source === 'manual') return s.date + ': ' + s.title + ' — logged after the fact' + (s.durationMin ? ', ' + s.durationMin + ' min' : '') + (s.feel ? ', felt ' + s.feel + '/5' : '');
    const vol = (s.entries || []).length;
    const tops = {}; (s.entries || []).forEach(e => { if (e.weight != null && (!tops[e.ex] || e.weight > tops[e.ex])) tops[e.ex] = e.weight; });
    const topsTxt = Object.keys(tops).slice(0, 4).map(k => k + ' ' + tops[k] + 'lb').join(', ');
    return s.date + ': ' + s.title + ' — ' + vol + ' sets logged' + (topsTxt ? ' (' + topsTxt + ')' : '') + (s.feel ? ', felt ' + s.feel + '/5' : '') + (s.note ? ', note: "' + s.note.slice(0, 80) + '"' : '');
  });
  const dow = dowMon0(today);
  const planTxt = [];
  for (let i = 0; i < 3; i++) {
    const dt = addDays(today, i);
    const titles = effectiveIds(dt).map(id => { const w = findWorkout(id); return w ? w.title : null; }).filter(Boolean);
    planTxt.push(WEEKDAY[dowMon0(dt)] + (i === 0 ? ' (today)' : '') + ': ' + (titles.join(' + ') || 'nothing planned'));
  }
  const wkAgo = addDays(today, -7);
  const convo = (store.chat || []).filter(m => (m.ts || '').slice(0, 10) >= wkAgo).slice(-16).map(m => (m.role === 'you' ? 'Athlete' : 'Coach') + ': ' + m.text);
  const r = store.daily[today] || {};
  const energy = store.checkins[today] && store.checkins[today].energy;
  const pains = store.sessions.slice(-10).filter(s => s.pain === 'yes').map(s => s.date + ': ' + s.title + (s.note ? ' ("' + s.note.slice(0, 60) + '")' : ''));
  const journ = (JOURNAL_AI ? store.journal || [] : []).filter(j => (j.date || '') >= wkAgo).slice(-5).map(j => j.date + ': ' + j.text.slice(0, 160));
  // today's planned workout form notes so form questions can cite the trainer's own cues
  const todayIds = effectiveIds(today);
  const todayDetail = todayIds.map(id => { const w = findWorkout(id); if (!w) return null; return w.title + ': ' + w.exercises.map(e => e.name + ' ' + e.sets + 'x' + e.reps + (e.formNotes ? ' (cue: ' + e.formNotes + ')' : '')).join('; '); }).filter(Boolean);
  const monday = addDays(today, -dowMon0(today));
  const wf = (store.ai.weekFocus && store.ai.weekFocus.weekStart === monday) ? store.ai.weekFocus.focus : null;
  return COACH_BG +
    (wf ? '\n\nTHIS WEEK’S FOCUS (agreed with them at planning): ' + wf + ' — let it shape your guidance.' : '') +
    '\n\nTODAY: ' + today + (store.gentle[today] ? ' — THEY HAVE ASKED FOR A GENTLE DAY. Be extra soft; suggest lighter movement or rest; zero pushing.' : '') +
    '\nTODAY’S RECOVERY: readiness ' + (r.readiness ?? 'n/a') + ', HRV ' + (r.hrv != null ? Math.round(r.hrv) : 'n/a') + ', RHR ' + (r.rhr ?? 'n/a') + ', sleep ' + (r.sleepH ?? 'n/a') + 'h' + (r.steps != null ? ', ' + r.steps + ' steps so far today' : '') +
    (energy ? '\nTHEIR ENERGY CHECK-IN TODAY: ' + energy + '/5' + (energy <= 2 ? ' (low — lean gentle)' : '') : '') +
    (pains.length ? '\nRECENT SESSIONS WHERE SOMETHING HURT (be attentive, suggest modifying or checking with a clinician if it persists):\n' + pains.join('\n') : '') +
    '\n\nRECOVERY (Oura) LAST 7 DAYS:\n' + (days.join('\n') || 'not connected yet') +
    '\n\nRECENT SESSIONS (what they actually did):\n' + (sess.join('\n') || 'none logged yet') +
    '\n\nPLAN NEXT 3 DAYS:\n' + planTxt.join('\n') +
    (todayDetail.length ? '\n\nTODAY’S WORKOUT DETAIL (trainer cues — cite them when relevant):\n' + todayDetail.join('\n') : '') +
    (journ.length ? '\n\nTHEIR PRIVATE JOURNAL THIS WEEK (they chose to share this with you — treat gently, never quote back verbatim):\n' + journ.join('\n') : '') +
    (convo.length ? '\n\nRECENT CONVERSATION (last 7 days — honor their constraints, feedback and your commitments):\n' + convo.join('\n') : '');
}

// ---------- AI features ----------
async function generateDailyNote(force) {
  if (!aiEnabled()) return;
  const d = todayStr();
  if (!force) {
    if (store.ai.daily && store.ai.daily.date === d) return;
    // don't write the morning note off midnight syncs — their ring hasn't reported the night yet.
    // The 9AM pass regenerates with real morning data; before 6AM we stay quiet.
    if (parseInt(nowHHMM().slice(0, 2), 10) < 6) return;
  }
  const sys = 'Write a short good-morning note (2-3 sentences) for the athlete. Weigh today’s recovery AND their recent sessions. If recovery is low or they asked for a gentle day, actively suggest lighter movement or rest and make it feel like a win. Practical, warm, specific. Plain text only — no markdown, no headings, no bullet lists.\n\n' + ctx();
  const txt = await coachSafeGen(sys, 'Write this morning’s note.', 160, 'dailyNote');
  if (txt) { store.ai.daily = { date: d, text: txt }; if (!force) { try { await sendPush('Good morning ☀️', txt.slice(0, 150), 'daily'); } catch (e) { } } }
  saveStore(store);
}
// 9AM morning pass: fresh Oura sync -> regenerated note -> a concrete, one-tap plan
// suggestion for TODAY ONLY (per-date override; the weekly template is never touched).
// Suggest-and-approve, like everything else in this app.
async function generateAdjust() {
  if (!aiEnabled()) return;
  const today = todayStr();
  const curIds = effectiveIds(today);
  const cur = curIds.map(id => (findWorkout(id) || {}).title).filter(Boolean).join(' + ') || 'nothing planned';
  const lib = store.library.concat(BUILTIN_GENTLE).map(w => w.id + ': ' + w.title).join('; ');
  const sys = 'It is 9AM. Based on the athlete’s recovery this morning (readiness, sleep score, HRV) and their recent training, decide whether TODAY’s plan should change. Respond with STRICT JSON only, no fences: {"action":"keep"|"gentle"|"swap","ids":["..."],"note":"1-2 warm sentences explaining why"}. ' +
    '"keep" = plan is right (use when recovery is fine — most days!); "gentle" = they should have a gentle day; "swap" = replace today with a better-fitting combination (ids from their workouts only, max 2). Never swap just for variety — only when recovery clearly calls for it.\n' +
    'THEIR WORKOUTS (id: title): ' + lib + '\nPLANNED TODAY: ' + cur + '\n\n' + ctx();
  const raw = await coachSafeGen(sys, 'Decide today’s adjustment now (JSON only).', 220, 'morningAdjust');
  if (!raw || raw === CANNED_REPLY) return;
  let p; try { p = JSON.parse(raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()); } catch (e) { return; }
  const action = ['keep', 'gentle', 'swap'].includes(p.action) ? p.action : 'keep';
  const ids = action === 'swap' ? (Array.isArray(p.ids) ? p.ids.filter(id => !!findWorkout(id)).slice(0, 2) : []) : [];
  if (action === 'swap' && !ids.length) return;
  store.ai.adjust = { date: today, action, ids, note: redact(String(p.note || '').slice(0, 300)), applied: false, dismissed: false };
  saveStore(store);
  if (action !== 'keep') { try { await sendPush('Morning check 🌤️', store.ai.adjust.note.slice(0, 150), 'adjust'); } catch (e) { } }
}
async function morningPass() {
  const d = todayStr();
  if (store.ai.morningRan === d) return;
  if (nowHHMM() < '09:00') return;
  store.ai.morningRan = d; saveStore(store);
  try { if (store.integrations.oura) await syncOura(); } catch (e) { }
  try { await generateDailyNote(true); } catch (e) { }
  try { await generateAdjust(); } catch (e) { }
  try { if (store.ai.daily && store.ai.daily.date === d) await sendPush('Good morning ☀️', store.ai.daily.text.slice(0, 150), 'daily'); } catch (e) { }
}
setInterval(() => { morningPass().catch(() => { }); }, 60 * 1000);
// ---------- planning session: a focused, data-grounded conversation ----------
// The coach opens with a review of the last 4 weeks and proposes focus directions;
// they iterate; when converged the coach emits a <<WEEKPLAN>> block they can apply.
function planCtx() {
  const today = todayStr();
  const monday = addDays(today, -dowMon0(today));
  const lines = [];
  for (let w = 0; w < 4; w++) {
    const ws = addDays(monday, -7 * w), we = addDays(ws, 6);
    const sess = store.sessions.filter(s => s.date >= ws && s.date <= we);
    const days = new Set(sess.map(s => s.date)).size;
    const sets = sess.reduce((n, s) => n + (s.entries || []).length, 0);
    const mins = sess.reduce((n, s) => n + (s.durationMin || 0), 0);
    const pains = sess.filter(s => s.pain === 'yes').length;
    const titles = {}; sess.forEach(s => { titles[s.title] = (titles[s.title] || 0) + 1; });
    const dvals = []; const svals = []; const stepv = [];
    for (let i = 0; i < 7; i++) { const x = store.daily[addDays(ws, i)]; if (x) { if (x.readiness != null) dvals.push(x.readiness); if (x.sleepScore != null) svals.push(x.sleepScore); if (x.steps != null) stepv.push(x.steps); } }
    const avg = a => a.length ? Math.round(a.reduce((p, c) => p + c, 0) / a.length) : null;
    lines.push('Week of ' + ws + (w === 0 ? ' (current)' : '') + ': trained ' + days + ' day(s), ' + sets + ' sets, ~' + mins + ' min' +
      (pains ? ', ' + pains + ' session(s) where something hurt' : '') +
      '; avg readiness ' + (avg(dvals) ?? '?') + ', avg sleep score ' + (avg(svals) ?? '?') + (avg(stepv) != null ? ', avg ' + avg(stepv) + ' steps/day' : '') +
      (Object.keys(titles).length ? '. Did: ' + Object.entries(titles).map(([t, n]) => t + (n > 1 ? ' ×' + n : '')).join(', ') : '. No sessions logged'));
  }
  // strength movement over ~4 weeks: first vs latest top weight per exercise
  const since = addDays(today, -28);
  const prog = {};
  store.sessions.filter(s => s.date >= since).forEach(s => (s.entries || []).forEach(e => {
    if (e.weight == null) return;
    const k = (e.ex || '').toLowerCase().trim(); if (!k) return;
    prog[k] = prog[k] || { name: e.ex, first: null, last: null };
    const top = prog[k];
    if (top.first == null || s.date < top.firstDate) { top.first = e.weight; top.firstDate = s.date; }
    if (top.last == null || s.date >= (top.lastDate || '')) { top.last = Math.max(top.last == null ? 0 : top.last, e.weight); top.lastDate = s.date; }
  }));
  const progLines = Object.values(prog).filter(p => p.first != null && p.last != null && p.last !== p.first).slice(0, 8)
    .map(p => p.name + ': ' + p.first + '→' + p.last + ' lb');
  const tmpl = [];
  for (let d = 0; d < 7; d++) {
    const t = (store.plan[String(d)] || []).map(id => (findWorkout(id) || {}).title).filter(Boolean).join(' + ');
    tmpl.push(WEEKDAY[d] + ': ' + (t || 'open'));
  }
  return 'LAST 4 WEEKS:\n' + lines.join('\n') +
    (progLines.length ? '\n\nSTRENGTH MOVEMENT (top set, ~4 weeks): ' + progLines.join('; ') : '') +
    '\n\nCURRENT WEEK TEMPLATE:\n' + tmpl.join('\n') +
    (store.ai.weekFocus ? '\nLAST AGREED FOCUS (week of ' + store.ai.weekFocus.weekStart + '): ' + store.ai.weekFocus.focus : '') +
    (store.ai.weekly && store.ai.weekly.text ? '\n\nYOUR LATEST SUNDAY REFLECTION:\n' + store.ai.weekly.text : '');
}
const PLAN_SESSION_SYS = () => {
  // items on 5+ days of the current template are daily-care rituals — a new week must never drop them
  const counts = {};
  for (let d = 0; d < 7; d++) (store.plan[String(d)] || []).forEach(id => { counts[id] = (counts[id] || 0) + 1; });
  const dailyCare = Object.keys(counts).filter(id => counts[id] >= 5).map(id => (findWorkout(id) || {}).title).filter(Boolean);
  return SAFETY_SYS + '\n' + COACH_BG + (dailyCare.length ? '\nDAILY-CARE (non-negotiable): ' + dailyCare.join(', ') + ' stays on EVERY day in any week you propose — it is part of their recovery, not a workout slot.' : '') + '\n\nYou are running the athlete’s WEEKLY PLANNING SESSION — a focused conversation to shape their coming week. ' +
  'Open by briefly reflecting on their last few weeks with SPECIFIC numbers from the data (days trained, strength changes, recovery trends, anything that hurt), then propose 1-2 concrete focus directions for this week (e.g. recovery week, core strength, building lower body) and ask what they think. Plain text, warm, no markdown, 4-6 sentences max per message.\n' +
  'When you and they have converged on the week, end that reply with a line containing exactly <<WEEKPLAN>> followed by JSON: {"days":{"0":["id"],"1":[],"2":["id"],"3":[],"4":[],"5":["id"],"6":[]},"focus":"3-6 word focus","note":"one sentence on the shape"} (0=Monday..6=Sunday, only ids from THEIR WORKOUTS, usually 1/day max 2, keep daily-care items (like stretching) where they have them, 1-2 open days). ' +
  'Do NOT emit the block until they have reacted to a direction at least once. Never mention JSON or the block — the app renders it as a draft they can apply.\n' +
  'CRITICAL: the week ONLY becomes real if you output the <<WEEKPLAN>> block. Describing the days in prose does NOT create anything — if you lay out a final week (“here’s your week…”) without the block in the SAME reply, they are left with nothing and you have broken the plan. Final-week reply = short confirmation sentence + the block.\n' +
  'Example final reply when g1 is a core session and w1 is their strength day:\n' +
  'Love it — core through the week, Wednesday free, stretching untouched. Here it is.\n' +
  '<<WEEKPLAN>>{"days":{"0":["w1"],"1":["g1"],"2":[],"3":[],"4":["w1"],"5":[],"6":["g1"]},"focus":"core strength foundation","note":"Two strength days bookend deliberate core work with plenty of recovery room."}\n' +
  'THEIR WORKOUTS (id: title): ' + store.library.concat(BUILTIN_GENTLE).map(w => w.id + ': ' + w.title).join('; ') + '\n\n' + planCtx();
};
function parseWeekBlock(raw) {
  const idx = raw.indexOf('<<WEEKPLAN>>');
  if (idx < 0) return { text: raw, draft: null };
  const text = raw.slice(0, idx).trim();
  let p = null; try { p = JSON.parse(raw.slice(idx + 12).trim()); } catch (e) { }
  if (!p || !p.days) return { text, draft: null };
  const days = {};
  for (let d = 0; d < 7; d++) days[String(d)] = (Array.isArray(p.days[String(d)]) ? p.days[String(d)] : []).filter(id => !!findWorkout(id)).slice(0, 3);
  return { text, draft: { days, focus: redact(String(p.focus || '').slice(0, 80)), note: redact(String(p.note || '').slice(0, 200)) } };
}
async function planSessionTurn(userText) {
  const recent = store.planChat.slice(-12).map(m => (m.role === 'you' ? 'Athlete' : 'Coach') + ': ' + m.text).join('\n');
  const prompt = userText === null
    ? 'Open the planning session now: reflect on their recent weeks with specifics, propose focus directions, ask them.'
    : 'PLANNING CONVERSATION SO FAR:\n' + recent + '\n\nReply to the athlete’s latest message. If you two have converged, include the plan block.';
  const raw = await coachSafeGen(PLAN_SESSION_SYS(), prompt, 600, 'planSession');
  if (!raw) return null;
  if (raw === CANNED_REPLY) return { text: raw, draft: null };
  const done = parseWeekBlock(raw);
  if (done.draft) { store.ai.weekDraft = done.draft; done.text += (done.text ? '\n\n' : '') + '✓ I’ve laid the week out below — take a look.'; }
  return done;
}

// One AI call drafts the WHOLE week template from their library (planning-day ritual).
async function generateWeekPlan(focus) {
  if (!aiEnabled()) return { error: 'AI unavailable right now.' };
  if (!store.library.length) return { error: 'Library is empty — scan or create a workout first.' };
  if (!budgetOk('coach')) return { error: 'Daily AI budget reached — try tomorrow.' };
  const lib = store.library.concat(BUILTIN_GENTLE).map(w => ({ id: w.id, title: w.title + (w.gentle ? ' (gentle built-in)' : ''), exercises: (w.exercises || []).map(e => e.name).slice(0, 8) }));
  const sys = SAFETY_SYS + '\nCompose the athlete’s weekly plan template FROM THEIR OWN WORKOUT LIBRARY ONLY. Balance muscle groups across the week, include recovery space (1-2 open/rest days), keep daily-care items (like stretching) where they already have them, realistic volume (usually 1 workout/day, max 2). Respond with STRICT JSON only, no fences: {"days":{"0":["id"],"1":[],"2":["id"],"3":[],"4":["id"],"5":[],"6":[]},"note":"2 sentences on the week’s shape"} where 0=Monday..6=Sunday. Only ids from the library.\n\n' + ctx();
  const raw = await anthropicCall(sys, 'LIBRARY:\n' + JSON.stringify(lib) + '\nCURRENT TEMPLATE:\n' + JSON.stringify(store.plan) + (focus ? '\nTheir focus for this week: "' + focus + '"' : '') + '\nCompose the week now (JSON only).', 500, AI.coachModel, 45000);
  if (!raw) return { error: 'The planner is unavailable right now — try again in a bit.' };
  let p; try { p = JSON.parse(raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()); } catch (e) { return { error: 'Could not parse the plan — try again.' }; }
  const days = {};
  for (let d = 0; d < 7; d++) days[String(d)] = (Array.isArray(p.days && p.days[String(d)]) ? p.days[String(d)] : []).filter(id => !!findWorkout(id)).slice(0, 3);
  const hits = filterHits(String(p.note || '')); if (hits.length) logFilter('weekPlan', hits, p.note);
  return { days, note: redact(String(p.note || '').slice(0, 300)) };
}
// Sunday reflection (Opus — worth the deeper look-back; same safety pipeline)
async function generateWeekly() {
  if (!aiEnabled()) return null;
  const sys = 'Write the athlete’s weekly reflection (3-5 sentences, plain text, no markdown). Look back at the week: what they showed up for, strength or load progress (cite a number if there is one), how recovery trended, anything they told you that deserves acknowledgment. Then ONE gentle focus for the coming week. Celebrate what happened; never scold for what didn’t. Rest weeks are good weeks too.\n\n' + ctx();
  const txt = await safeGen(sys, 'Write this week’s reflection.', 350, 'weekly', AI.opusModel, 'opus');
  if (txt) {
    store.ai.weekly = { date: todayStr(), text: txt };
    saveStore(store);
    try { await sendPush('Your week, in review 🌱', 'Your coach looked back at your week — take a peek.', 'weekly'); } catch (e) { }
  }
  return txt;
}
function shouldWeekly() {
  if (!aiEnabled()) return false;
  const wk = store.ai.weekly;
  if (dowMon0(todayStr()) !== 6) return false;              // Sundays only
  return !wk || wk.date !== todayStr();
}

// ---------- web push (VAPID) — opt-in, gentle: morning note + Sunday reflection only ----------
function ensureVapid() {
  if (!webpush) return;
  if (!store.push.vapid) { store.push.vapid = webpush.generateVAPIDKeys(); saveStore(store); }
  webpush.setVapidDetails(process.env.SC_VAPID_CONTACT || 'mailto:admin@example.com', store.push.vapid.publicKey, store.push.vapid.privateKey);
}
async function sendPush(title, body, tag) {
  if (!webpush || !store.push.vapid || !(store.push.subs || []).length) return;
  const dead = [];
  for (const sub of store.push.subs) {
    try { await webpush.sendNotification(sub, JSON.stringify({ title, body, tag })); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) dead.push(sub.endpoint); }
  }
  if (dead.length) { store.push.subs = store.push.subs.filter(s => !dead.includes(s.endpoint)); saveStore(store); }
}
ensureVapid();
// ---------- coach actions: the chat coach can ACTUALLY do a small set of safe things ----------
// Single-call design (token-cost guard): the model appends one <<ACTIONS>> JSON block to its
// normal reply — no tool-use round trips, no agent loop. The server validates every action
// against this whitelist and executes deterministically; anything invalid fails safely.
function h12(t) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t || ''); if (!m) return t;
  const h = parseInt(m[1], 10); return ((h % 12) || 12) + ':' + m[2] + (h < 12 ? ' AM' : ' PM');
}
function applyCoachActions(raw) {
  const idx = raw.indexOf('<<ACTIONS>>');
  if (idx < 0) return { text: raw, acted: false };
  const text = raw.slice(0, idx).trim();
  const confs = [];
  let acts = [];
  try { acts = JSON.parse(raw.slice(idx + 11).trim()); } catch (e) { }
  if (!Array.isArray(acts)) acts = [];
  for (const a of acts.slice(0, 5)) {
    try {
      if (a.type === 'add_reminder' && a.label) {
        if (store.reminders.length >= 10) { confs.push('(You already have 10 reminders — remove one in Settings first.)'); continue; }
        const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(a.time || '') ? a.time : null;
        store.reminders.push({ id: newId('r'), label: String(a.label).slice(0, 80), time, push: a.push !== false, showToday: true, enabled: true });
        confs.push('✓ Daily reminder set: “' + String(a.label).slice(0, 80) + '”' + (time ? ' at ' + h12(time) : '') + ' — it’s on your Today list' + (time && (store.push.subs || []).length ? ' and will ping your phone' : '') + '.');
      } else if (a.type === 'remove_reminder' && a.label) {
        const k = String(a.label).toLowerCase();
        const r = store.reminders.find(x => x.label.toLowerCase().includes(k) || k.includes(x.label.toLowerCase()));
        if (r) { store.reminders = store.reminders.filter(x => x.id !== r.id); confs.push('✓ Removed the “' + r.label + '” reminder.'); }
        else confs.push('(I couldn’t find that reminder — check Settings.)');
      } else if (a.type === 'set_plan_day' && a.day != null) {
        const d = Math.max(0, Math.min(6, parseInt(a.day, 10)));
        const ids = (Array.isArray(a.ids) ? a.ids : []).filter(id => !!findWorkout(id)).slice(0, 3);
        store.plan[String(d)] = ids;
        confs.push('✓ ' + WEEKDAY[d] + ' is now: ' + (ids.map(id => findWorkout(id).title).join(' + ') || 'rest / open') + '.');
      } else if (a.type === 'add_to_plan_day' && a.day != null && a.id) {
        // day may be a number, an array of numbers, or "all" — daily-care items are the norm here
        const w = findWorkout(a.id);
        const dayList = a.day === 'all' ? [0, 1, 2, 3, 4, 5, 6] : (Array.isArray(a.day) ? a.day : [a.day]).map(x => Math.max(0, Math.min(6, parseInt(x, 10) || 0)));
        if (!w) { confs.push('(I couldn’t find that workout.)'); }
        else {
          const added = [];
          for (const d of [...new Set(dayList)]) {
            store.plan[String(d)] = store.plan[String(d)] || [];
            if (store.plan[String(d)].length < 3 && !store.plan[String(d)].includes(w.id)) { store.plan[String(d)].push(w.id); added.push(WEEKDAY[d]); }
          }
          if (added.length === 7) confs.push('✓ Added ' + w.title + ' to every day of your week.');
          else if (added.length) confs.push('✓ Added ' + w.title + ' to ' + added.join(', ') + '.');
          else confs.push('(That’s already on those days.)');
        }
      } else if (a.type === 'build_session' && Array.isArray(a.exercises) && a.exercises.length) {
        const cat = exerciseCatalog();
        const picked = [];
        for (const it of a.exercises.slice(0, 12)) {
          const c = cat.find(x => x.key === normEx(it && it.name));
          if (!c || picked.some(p => p.name === c.name)) continue;
          picked.push({
            name: c.name,
            sets: Math.max(1, Math.min(10, parseInt(it.sets, 10) || c.sets || 3)),
            reps: String(it.reps || c.reps || '10').slice(0, 20),
            weightNote: c.weightNote, restSec: c.restSec, formNotes: c.formNotes
          });
        }
        if (!picked.length) confs.push('(I couldn’t match those to the exercises you have — try naming them as they appear on your sheets.)');
        else {
          const title = String(a.title || 'Session from your coach').slice(0, 60);
          store.ai.sessionDraft = { title, exercises: picked, date: todayStr(), ts: new Date().toISOString() };
          confs.push('✓ Put together “' + title + '” (' + picked.length + ' exercise' + (picked.length > 1 ? 's' : '') + ') — it’s on your Today screen to look over and start.');
        }
      } else if (a.type === 'gentle_today') {
        store.gentle[todayStr()] = true;
        confs.push('✓ Today is now a gentle day. 🌿');
      } else if (a.type === 'log_activity' && a.title) {
        let date = todayStr();
        if (typeof a.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.date)) {
          const dd = daysBetween(a.date, todayStr());
          if (dd >= 0 && dd <= 14) date = a.date;
        }
        store.sessions.push({ id: newId('s'), date, ts: new Date().toISOString(), workoutId: null, title: String(a.title).slice(0, 80), entries: [], durationMin: a.minutes ? Math.max(1, Math.min(300, parseInt(a.minutes, 10))) : null, feel: null, note: '', source: 'manual' });
        store.sessions = store.sessions.slice(-400);
        confs.push('✓ Logged: ' + String(a.title).slice(0, 80) + ' on ' + date + '.');
      }
    } catch (e) { confs.push('(One change didn’t go through — you can do it from Settings or the Plan tab.)'); }
  }
  if (acts.length > 5) confs.push('(That was more than I can do in one go — I did the first 5. Ask me for the rest and I’ll get right to it.)');
  if (!confs.length && acts.length) confs.push('(I couldn’t set that up automatically — Settings and the Plan tab have you covered.)');
  if (confs.length) saveStore(store);
  return { text: text + (confs.length ? '\n\n' + confs.join('\n') : ''), acted: confs.some(c => c.startsWith('✓')) };
}

async function generateChatReply(extraRule) {
  const recent = (store.chat || []).slice(-10).map(m => (m.role === 'you' ? 'Athlete' : 'Coach') + ': ' + m.text).join('\n');
  const libList = store.library.concat(BUILTIN_GENTLE).map(w => w.id + ': ' + w.title).join('; ');
  const remList = store.reminders.map(r => '“' + r.label + '”' + (r.time ? ' at ' + r.time : '')).join('; ') || 'none';
  // NOTE: the ACTIONS contract sits at the END of the prompt (recency) — mid-prompt
  // placement demonstrably lost grip after multi-turn exchanges (observed failure).
  const sys = 'You are chatting with the athlete inside their app. Be concise (2-4 sentences), warm, practical. Answer form questions with specific cues. When they share a constraint or preference, acknowledge it and confirm you’ll factor it in going forward. Suggest, never dictate. Plain text only — no markdown.\n' +
    'THEIR WORKOUTS (id: title): ' + libList + '\nTHEIR CURRENT REMINDERS: ' + remList +
    '\nTHEIR EXERCISES (usable in build_session): ' + exerciseCatalog().map(c => c.name).join('; ') + '\n\n' + ctx() + '\n\n' +
    'TAKING ACTION — you can genuinely make these changes for them. When (and ONLY when) they clearly ask for a change, write your normal short reply, then on a new final line put exactly <<ACTIONS>> followed by a JSON array. Available actions:\n' +
    '{"type":"add_reminder","label":"...","time":"21:00"} — daily reminder, 24h time in the athlete’s time zone, time optional\n' +
    '{"type":"remove_reminder","label":"..."}\n' +
    '{"type":"set_plan_day","day":0,"ids":["id1"]} — replace a weekday’s plan (0=Mon..6=Sun); only ids from THEIR WORKOUTS above\n' +
    '{"type":"add_to_plan_day","day":0,"id":"id1"} — day can also be "all" or a list like [1,3,5] for daily/multi-day items\n' +
    '{"type":"gentle_today"}\n' +
    '{"type":"log_activity","title":"...","date":"YYYY-MM-DD","minutes":30} — record something they already did\n' +
    '{"type":"build_session","title":"...","exercises":[{"name":"Goblet squat","sets":3,"reps":"12"}]} — assemble a one-off session when they ask for something like "a short lower-body session today". Names MUST come from THEIR EXERCISES below; they review it on Today before starting.\n' +
    'Rules: at most 5 actions; never invent ids; never mention JSON or this mechanism — speak naturally (the app appends exact confirmations for you); if their request is ambiguous, ask instead of acting; questions and venting get NO action block. This applies even after a clarifying exchange: the moment they confirm, THAT reply carries the block.\n' +
    'CRITICAL: a change ONLY happens if you output the <<ACTIONS>> block. Saying "Done" or "I\'ve added it" WITHOUT the block is a lie to them — nothing happens. Every commitment sentence MUST be accompanied by the block in the same reply.\n' +
    'Example — they say "add my stretching every day and remind me at 9pm" and w9 is their stretching workout. You reply:\n' +
    'Done — stretching is on every day now, and I’ll nudge you each evening at 9.\n' +
    '<<ACTIONS>>[{"type":"add_to_plan_day","day":"all","id":"w9"},{"type":"add_reminder","label":"Evening stretch","time":"21:00"}]' +
    (extraRule ? '\n' + extraRule : '') +
    '\n\nRECENT CONVERSATION:\n' + recent;
  const latest = (store.chat || []).filter(m => m.role === 'you').slice(-1)[0];
  return await coachSafeGen(sys, 'The athlete’s latest message: "' + (latest ? latest.text : '') + '"\nReply to it as their coach now.', 400, 'chat');
}
// Deterministic backstop: a reply that CLAIMS an action but carries no action block
// must never reach them. Retry once with a stern rule; if it still lies, replace the
// claim with an honest reply. (Observed failure: "Done — I've added..." + nothing.)
const PROMISE_RE = /\b(i[’']?ve (added|set|logged|put|created|scheduled|removed)|i (added|created|scheduled|removed)|done\s*[—\-–!]|it[’']?s (added|set|on your))/i;
async function chatReplyWithIntegrity() {
  let raw = await generateChatReply();
  if (!raw) return null;
  let done = applyCoachActions(raw);
  if (done.acted || !PROMISE_RE.test(done.text)) return done;
  logFilter('chat/false-promise-retry', ['action-claim-without-block'], done.text);
  raw = await generateChatReply('YOUR LAST ATTEMPT claimed an action but contained NO <<ACTIONS>> block, so nothing happened. Regenerate the reply WITH the correct block this time.');
  if (raw) { done = applyCoachActions(raw); if (done.acted || !PROMISE_RE.test(done.text)) return done; }
  logFilter('chat/false-promise-fallback', ['still-no-block'], raw || '');
  return { text: 'I tried to set that up just now and it didn’t go through on my end — I’m sorry. You can do it in a few taps (Settings → Daily reminders, or the Plan tab), or ask me again in a moment and I’ll have another go.', acted: false };
}
async function generateSessionReaction(sess) {
  const lines = (sess.entries || []).map(e => e.ex + ' set ' + e.set + ': ' + (e.reps || '?') + ' reps' + (e.weight != null ? ' @ ' + e.weight + 'lb' : ''));
  const sys = 'The athlete just finished a workout. React in 1-2 sentences: celebrate something specific they did (a load increase, consistency, finishing), and give ONE gentle recovery or form pointer if useful. No generic praise. Plain text only — no markdown.\n\n' + ctx();
  return await coachSafeGen(sys, 'Session just completed — ' + sess.title + ' (' + (sess.durationMin || '?') + ' min):\n' + lines.join('\n') + (sess.feel ? '\nThey rated it ' + sess.feel + '/5.' : '') + (sess.note ? '\nTheir note: "' + sess.note + '"' : ''), 130, 'sessionReaction');
}
async function generatePlanSuggestion(dayIdx, focus, feedback, prevSugIds) {
  const lib = store.library.concat(BUILTIN_GENTLE).map(w => ({ id: w.id, title: w.title + (w.gentle ? ' (gentle built-in)' : ''), exercises: (w.exercises || []).map(e => e.name).slice(0, 10) }));
  if (!store.library.length) return { error: 'Library is empty — scan or create a workout first.' };
  const before = store.plan[String((dayIdx + 6) % 7)] || [], after = store.plan[String((dayIdx + 1) % 7)] || [];
  const nameOf = ids => ids.map(id => { const w = findWorkout(id); return w ? w.title : ''; }).filter(Boolean).join(' + ') || 'nothing';
  const current = store.plan[String(dayIdx)] || [];
  const sys = 'You help the athlete compose one day of their weekly plan FROM THEIR OWN WORKOUT LIBRARY ONLY. Balance muscle groups against adjacent days, respect recovery, keep realistic volume (1-2 workouts a day max, usually 1). They are asking for a FRESH idea: NEVER simply repeat what is already planned for that day — propose something different or a complementary addition. Respond with STRICT JSON only, no fences: {"ids":["..."],"note":"1-2 sentences on why this combination"}. Only use ids from the library list.\n\n' + ctx();
  const raw = await coachSafeGen(sys,
    'LIBRARY:\n' + JSON.stringify(lib) +
    '\nDay to plan: ' + WEEKDAY[dayIdx] + '. Already planned that day: ' + nameOf(current) + '. Day before has: ' + nameOf(before) + '. Day after has: ' + nameOf(after) + '.' +
    (focus ? '\nTheir focus request: "' + focus + '"' : '') +
    (feedback && (prevSugIds || []).length ? '\nYour previous suggestion was: ' + nameOf(prevSugIds) + '. Their feedback on it: "' + feedback + '". Honor the feedback in this new suggestion.' : '') +
    '\nCompose the day now (JSON only).', 300, 'planAI');
  if (!raw) return { error: 'The assistant is unavailable right now — try again in a bit.' };
  if (raw === CANNED_REPLY) return { error: 'Could not generate a suggestion right now — try again.' };
  let p; try { p = JSON.parse(raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()); } catch (e) { return { error: 'Could not parse the suggestion — try again.' }; }
  const ids = (p.ids || []).filter(id => !!findWorkout(id)).slice(0, 3);
  if (!ids.length) return { error: 'No valid combination came back — try again.' };
  return { ids, note: redact(p.note || '') };
}

// Trainer-sheet scan (Opus vision). Returns a DRAFT the client shows for review —
// nothing enters the library until they approve it. `pages` is 1..6 images that are
// ALL pages of the SAME workout (or a single multi-page PDF) → always ONE workout.
async function scanSheet(kind, pages) {
  if (!AI.claudeKey || !budgetOk('opus')) return { error: 'Scanning is unavailable right now (budget/key).' };
  const blocks = kind === 'pdf'
    ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pages[0].data } }]
    : pages.slice(0, 6).map(p => ({ type: 'image', source: { type: 'base64', media_type: p.media_type || 'image/jpeg', data: p.data } }));
  const sys = SAFETY_SYS + '\nYou transcribe printed/handwritten personal-training workout sheets into structured data. Respond with STRICT JSON only, no markdown fences: ' +
    '{"title":"short workout name from the sheet or a sensible one","trainerNotes":"any general notes on the sheet","exercises":[{"name":"...","sets":3,"reps":"12" ,"weightNote":"e.g. 15lb DB or empty","restSec":60,"formNotes":"cues written on the sheet"}]} ' +
    'Rules: transcribe faithfully; reps may be a count ("12") or time ("30s"); if a superset is marked, prefix names with "A1 "/"A2 " etc; restSec null if not stated; omit anything unreadable; no commentary. ' +
    'If given multiple photos or a multi-page document, they are ALL pages of the SAME single workout — output ONE workout with every exercise from every page, in page order. Never split pages into separate workouts.';
  const raw = await anthropicCall(sys, blocks.concat([{ type: 'text', text: blocks.length > 1 ? 'These ' + blocks.length + ' photos are pages of one workout sheet. Extract the single combined workout as JSON.' : 'Extract the workout from this training sheet as JSON.' }]), 3000, AI.opusModel, 120000);
  if (!raw) return { error: 'Could not read the sheet — try a clearer photo (good light, flat page).' };
  let p; try { p = JSON.parse(raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()); } catch (e) { return { error: 'Could not parse the sheet — try a clearer photo.' }; }
  const clean = s => redact(String(s || '').slice(0, 300));
  const draft = {
    title: clean(p.title) || 'Scanned workout',
    trainerNotes: clean(p.trainerNotes),
    exercises: (Array.isArray(p.exercises) ? p.exercises : []).slice(0, 40).map(e => ({
      name: clean(e.name), sets: Math.max(1, Math.min(10, parseInt(e.sets, 10) || 3)),
      reps: clean(e.reps) || '10', weightNote: clean(e.weightNote),
      restSec: e.restSec != null ? Math.max(10, Math.min(600, parseInt(e.restSec, 10) || 60)) : null,
      formNotes: clean(e.formNotes)
    })).filter(e => e.name)
  };
  if (!draft.exercises.length) return { error: 'No exercises found on the sheet — try a clearer photo.' };
  const allTxt = JSON.stringify(draft); const hits = filterHits(allTxt);
  if (hits.length) logFilter('scan/redacted', hits, allTxt); // clean() already redacted; log for audit
  return { draft };
}

// ---------- background sync ----------
let _syncing = false;
async function syncAll() {
  if (_syncing) return; _syncing = true;
  try {
    if (store.integrations.oura) await syncOura().catch(() => {});
    await generateDailyNote().catch(() => {});
    if (shouldWeekly()) await generateWeekly().catch(() => {});
    // housekeeping: date overrides older than yesterday are spent
    const cutO = addDays(todayStr(), -1);
    for (const k of Object.keys(store.planOverrides)) if (k < cutO) delete store.planOverrides[k];
  } finally { _syncing = false; }
}
setInterval(syncAll, 20 * 60 * 1000);
setTimeout(syncAll, 8000);

// reminder scheduler: fires daily-care pushes at the chosen wall-clock minute (SC_TZ)
function nowHHMM() {
  return new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
}
setInterval(async () => {
  const hhmm = nowHHMM(), d = todayStr();
  let dirty = false;
  for (const r of store.reminders) {
    if (!r.enabled || !r.push || !r.time || r.time !== hhmm || r.lastPush === d) continue;
    if (store.reminderDone[d] && store.reminderDone[d][r.id]) { r.lastPush = d; dirty = true; continue; } // already done today — stay quiet
    try { await sendPush('Gentle reminder 🔔', r.label, 'rem' + r.id); } catch (e) { }
    r.lastPush = d; dirty = true;
  }
  // light housekeeping: drop check-off records older than 30 days
  const cut = addDays(d, -30);
  for (const k of Object.keys(store.reminderDone)) if (k < cut) { delete store.reminderDone[k]; dirty = true; }
  if (dirty) saveStore(store);
}, 60 * 1000);

// ---------- http helpers ----------
function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }, SEC.SECURITY_HEADERS, headers || {}));
  res.end(body);
}
function json(res, code, obj, headers) { send(res, code, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {})); }
function readBody(req, cap) {
  const max = cap || 2e6;
  return new Promise((resolve) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > max) req.destroy(); });
    req.on('end', () => { try { const v = b ? SEC.parseBody(b) : {}; resolve(v && typeof v === 'object' ? v : {}); } catch (e) { resolve({}); } });
  });
}
function cookies(req) {
  const out = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  return out;
}
function authed(req) { return AUTH.authed(req); }
function newId(pre) { return pre + crypto.randomBytes(4).toString('hex'); }

// ---------- state payload ----------
function prettyActivity(a) {
  const s = String(a || 'workout').replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function ouraSuggestions() {
  const today = todayStr(), from = addDays(today, -2);
  return Object.values(store.ouraW)
    .filter(w => w.day >= from && (w.minutes == null || w.minutes >= 15) && !store.ouraDismissed[w.id] && !store.ouraAdded[w.id])
    // only a fully-logged session (real sets) suppresses — check-offs/manual logs on the same day shouldn't hide ring finds
    .filter(w => !store.sessions.some(s => s.date === w.day && (s.entries || []).length > 0))
    .sort((a, b) => a.day < b.day ? 1 : -1).slice(0, 3)
    .map(w => ({ id: w.id, day: w.day, activity: prettyActivity(w.activity), minutes: w.minutes }));
}
function statePayload() {
  const today = todayStr();
  const last7 = Object.keys(store.daily).sort().slice(-7).map(d => {
    const x = store.daily[d];
    return { d, readiness: x.readiness ?? null, hrv: x.hrv != null ? Math.round(x.hrv) : null, rhr: x.rhr ?? null, sleepH: x.sleepH ?? null, sleepScore: x.sleepScore ?? null, steps: x.steps ?? null };
  });
  return {
    today, weekdayIdx: dowMon0(today), name: ATHLETE_NAME,
    gentle: !!store.gentle[today],
    aiOn: aiEnabled(),
    oura: { connected: !!store.integrations.oura, last: store.sync.oura || null },
    daily7: last7,
    note: (store.ai.daily && store.ai.daily.date === today) ? store.ai.daily.text : null,
    weekly: store.ai.weekly || null,
    adjust: (store.ai.adjust && store.ai.adjust.date === today) ? store.ai.adjust : null,
    plan: store.plan,
    planOverrides: store.planOverrides,
    settings: store.settings,
    catalog: exerciseCatalog(),
    sessionDraft: (store.ai.sessionDraft && store.ai.sessionDraft.date === today) ? store.ai.sessionDraft : null,
    planChat: store.planChat.slice(-40),
    weekDraft: store.ai.weekDraft,
    weekFocus: store.ai.weekFocus,
    library: store.library,
    gentleLib: BUILTIN_GENTLE,
    exImg: exImgMap(),
    exHave: exHave(),
    sessions: store.sessions.slice(-60).reverse(),
    chat: store.chat.slice(-40),
    exLast: exerciseLastLoads(),
    journal: (store.journal || []).slice(-15).reverse(),
    photos: (store.photos || []).slice(-60).reverse(),
    ouraSuggest: ouraSuggestions(),
    reminders: store.reminders,
    reminderDone: store.reminderDone[today] || {},
    ringSeen: Object.keys(store.ouraW).length,
    checkinToday: store.checkins[today] || null,
    push: { available: !!webpush, on: !!(store.push.subs || []).length, vapidPub: (store.push.vapid && store.push.vapid.publicKey) || null }
  };
}

// ---------- server ----------
// A bug in one route must never take the app down: catch everything, answer 500.
const server = http.createServer((req, res) => {
  handleReq(req, res).catch(e => {
    console.error('[HTTP] ' + (e && e.stack || e));
    try { json(res, 500, { error: 'server error' }); } catch (x) { }
  });
});
async function handleReq(req, res) {
  let url = req.url.split('?')[0];
  const dec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  const q = {}; (req.url.split('?')[1] || '').split('&').forEach(p => { const i = p.indexOf('='); if (i > 0) q[dec(p.slice(0, i))] = dec(p.slice(i + 1)); });
  if (BASE && url.startsWith(BASE)) url = url.slice(BASE.length) || '/';

  // ---- public ----
  if (url === '/api/login' && req.method === 'POST') {
    const b = (await readBody(req, 4096)) || {};   // small cap: this route is reachable without a session
    const r = await AUTH.login(req, b.password);   // per-client lockout (5 fails / 15 min) + random server-side session
    return json(res, r.status, r.body, r.headers);
  }
  if (url === '/api/logout' && req.method === 'POST') return json(res, 200, { ok: true }, AUTH.logout(req));
  // revoke every signed-in device (use if a phone is lost or the cookie may have leaked)
  if (url === '/api/logout-all' && req.method === 'POST') {
    if (!authed(req)) return json(res, 401, { error: 'auth' });
    return json(res, 200, { ok: true }, AUTH.logoutAll());
  }
  if (url === '/api/oura/callback') {
    if (!q.code) return send(res, 400, 'missing code');
    if (!store.oauth.oura || q.state !== store.oauth.oura) return send(res, 400, 'bad state');
    store.oauth.oura = '';   // single use
    try { store.integrations.oura = await ouraExchange(q.code); saveStore(store); await syncOura(); }
    catch (e) { return send(res, 500, 'Oura connect failed: ' + e.message); }
    return send(res, 302, '', { Location: BASE + '/?connected=oura' });
  }
  if (url === '/' || url === '') return send(res, 200, PAGE, { 'Content-Type': 'text/html; charset=utf-8' });
  if (url === '/manifest.webmanifest') return send(res, 200, JSON.stringify(MANIFEST), { 'Content-Type': 'application/manifest+json' });
  if (url === '/sw.js') return send(res, 200, SW_JS, { 'Content-Type': 'application/javascript' });
  if (url === '/icon.svg') return send(res, 200, ICON_SVG, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public,max-age=86400' });
  if (url === '/privacy') return send(res, 200, LEGAL('Privacy', PRIVACY_BODY), { 'Content-Type': 'text/html; charset=utf-8' });
  if (url === '/terms') return send(res, 200, LEGAL('Terms', TERMS_BODY), { 'Content-Type': 'text/html; charset=utf-8' });

  // ---- everything below requires auth ----
  if (!authed(req)) return json(res, 401, { error: 'auth' });

  // the owner's own exercise form frames from the data folder: behind the login, they may be photos of people
  if (url.startsWith('/ex/')) {
    const mm = /^\/ex\/([A-Za-z0-9_-]{2,80})\/([01])\.jpg$/.exec(url);
    let buf = null; if (mm) { try { buf = fs.readFileSync(path.join(DATA_DIR, 'ex', mm[1], mm[2] + '.jpg')); } catch (e) { buf = null; } }
    return buf ? send(res, 200, buf, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' }) : send(res, 404, 'not found');
  }

  if (url === '/api/state') return json(res, 200, statePayload());

  if (url === '/api/oura/connect') {
    if (!OURA.id) return send(res, 500, 'Oura client not configured');
    const st = crypto.randomBytes(8).toString('hex'); store.oauth.oura = st; saveStore(store);
    const u = OURA.authUrl + '?response_type=code&client_id=' + encodeURIComponent(OURA.id) +
      '&redirect_uri=' + encodeURIComponent(OURA.cb) + '&scope=' + encodeURIComponent(OURA.scope) + '&state=' + st;
    return send(res, 302, '', { Location: u });
  }
  if (url === '/api/disconnect' && req.method === 'POST') {
    delete store.integrations.oura; saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/sync' && req.method === 'POST') {
    const o = await syncOura().catch(e => ({ ok: false, reason: e.message }));
    try { await generateDailyNote(); } catch (e) { }
    return json(res, 200, { oura: o });
  }

  if (url === '/api/scan' && req.method === 'POST') {
    const b = await readBody(req, 30e6);
    // multi-page: {kind:'images', pages:[{media_type,data}...]} — all pages of ONE workout.
    // legacy single: {kind:'image'|'pdf', media_type, data}
    let pages = Array.isArray(b.pages) ? b.pages.filter(p => p && p.data).slice(0, 6) : (b.data ? [{ media_type: b.media_type, data: b.data }] : []);
    if (!pages.length) return json(res, 400, { error: 'no file data' });
    const out = await scanSheet(b.kind === 'pdf' ? 'pdf' : 'images', pages);
    saveStore(store);
    return json(res, out.error ? 422 : 200, out);
  }
  if (url === '/api/library/save' && req.method === 'POST') {
    const b = await readBody(req, 1e6);
    const w = b.workout || {};
    const clean = s => redact(String(s || '').slice(0, 300)); // user-entered text is theirs; redact only enforces AI-side hygiene on merged drafts
    const wk = {
      id: w.id && store.library.some(x => x.id === w.id) ? w.id : newId('w'),
      title: String(w.title || 'Workout').slice(0, 80),
      source: SEC.text(w.source, 20) || 'manual',
      createdAt: (typeof w.createdAt === 'string' && w.createdAt.slice(0, 30)) || new Date().toISOString(),
      trainerNotes: String(w.trainerNotes || '').slice(0, 500),
      exercises: (Array.isArray(w.exercises) ? w.exercises : []).filter(e => e && typeof e === 'object').slice(0, 40).map(e => ({ // 40 = scan-draft cap (multi-page programs)
        name: String(e.name || '').slice(0, 100), sets: Math.max(1, Math.min(10, parseInt(e.sets, 10) || 3)),
        reps: String(e.reps || '10').slice(0, 20), weightNote: String(e.weightNote || '').slice(0, 60),
        restSec: e.restSec != null && e.restSec !== '' ? Math.max(10, Math.min(600, parseInt(e.restSec, 10) || 60)) : null,
        formNotes: String(e.formNotes || '').slice(0, 300),
        img: typeof e.img === 'string' && /^[A-Za-z0-9_-]{2,80}$/.test(e.img) ? e.img : undefined
      })).filter(e => e.name)
    };
    if (!wk.exercises.length) return json(res, 400, { error: 'workout needs at least one exercise' });
    const i = store.library.findIndex(x => x.id === wk.id);
    if (i >= 0) store.library[i] = wk; else store.library.push(wk);
    saveStore(store); return json(res, 200, { ok: true, id: wk.id });
  }
  if (url === '/api/library/delete' && req.method === 'POST') {
    const b = await readBody(req);
    store.library = store.library.filter(w => w.id !== b.id);
    for (const k of Object.keys(store.plan)) store.plan[k] = (store.plan[k] || []).filter(id => id !== b.id);
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/plan/set' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.plan || typeof b.plan !== 'object') return json(res, 400, { error: 'no plan' }); // malformed body must NEVER wipe the week
    const p = {};
    for (let d = 0; d < 7; d++) {
      const ids = (b.plan && b.plan[String(d)]) || [];
      p[String(d)] = (Array.isArray(ids) ? ids : []).filter(id => !!findWorkout(id)).slice(0, 3);
    }
    store.plan = p; saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/adjust/apply' && req.method === 'POST') {
    const a = store.ai.adjust;
    if (!a || a.date !== todayStr() || a.applied) return json(res, 400, { error: 'nothing to apply' });
    if (a.action === 'gentle') { store.gentle[todayStr()] = true; store.ai.daily = null; try { await generateDailyNote(true); } catch (e) { } }
    if (a.action === 'swap') store.planOverrides[todayStr()] = a.ids;
    a.applied = true; saveStore(store);
    return json(res, 200, { ok: true });
  }
  if (url === '/api/adjust/dismiss' && req.method === 'POST') {
    if (store.ai.adjust) { store.ai.adjust.dismissed = true; saveStore(store); }
    return json(res, 200, { ok: true });
  }
  if (url === '/api/plan/session/start' && req.method === 'POST') {
    store.planChat = []; store.ai.weekDraft = null;
    const turn = await planSessionTurn(null);
    if (!turn) return json(res, 422, { error: 'The coach is unavailable right now — try again in a bit.' });
    store.planChat.push({ role: 'coach', text: turn.text, ts: new Date().toISOString() });
    saveStore(store);
    return json(res, 200, { ok: true, chat: store.planChat, draft: store.ai.weekDraft });
  }
  if (url === '/api/plan/session/chat' && req.method === 'POST') {
    const b = await readBody(req);
    const text = String(b.text || '').slice(0, 600).trim();
    if (!text) return json(res, 400, { error: 'empty' });
    store.planChat.push({ role: 'you', text, ts: new Date().toISOString() });
    const turn = await planSessionTurn(text);
    const reply = turn ? turn.text : 'I’m having trouble replying right now — give me a moment and try again.';
    store.planChat.push({ role: 'coach', text: reply, ts: new Date().toISOString() });
    store.planChat = store.planChat.slice(-40);
    saveStore(store);
    return json(res, 200, { ok: true, reply, draft: store.ai.weekDraft });
  }
  if (url === '/api/plan/session/apply' && req.method === 'POST') {
    const d = store.ai.weekDraft;
    if (!d) return json(res, 400, { error: 'no draft' });
    store.plan = d.days;
    const monday = addDays(todayStr(), -dowMon0(todayStr()));
    store.ai.weekFocus = { weekStart: monday, focus: d.focus || 'a steady week' };
    store.ai.weekDraft = null;
    saveStore(store);
    return json(res, 200, { ok: true, focus: store.ai.weekFocus });
  }
  if (url === '/api/plan/session/discard' && req.method === 'POST') {
    store.ai.weekDraft = null; saveStore(store);
    return json(res, 200, { ok: true });
  }
  if (url === '/api/plan/week' && req.method === 'POST') {
    const b = await readBody(req);
    const out = await generateWeekPlan(String(b.focus || '').slice(0, 120));
    saveStore(store);
    return json(res, out.error ? 422 : 200, out);
  }
  if (url === '/api/plan/week/apply' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.days || typeof b.days !== 'object') return json(res, 400, { error: 'no days' });
    const p = {};
    for (let d = 0; d < 7; d++) p[String(d)] = (Array.isArray(b.days[String(d)]) ? b.days[String(d)] : []).filter(id => !!findWorkout(id)).slice(0, 3);
    store.plan = p; saveStore(store);
    return json(res, 200, { ok: true });
  }
  if (url === '/api/settings' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.planDay != null) store.settings.planDay = Math.max(0, Math.min(6, parseInt(b.planDay, 10) || 0));
    saveStore(store);
    return json(res, 200, { ok: true, settings: store.settings });
  }
  if (url === '/api/plan/ai' && req.method === 'POST') {
    const b = await readBody(req);
    const d = Math.max(0, Math.min(6, parseInt(b.day, 10) || 0));
    const out = await generatePlanSuggestion(d, String(b.focus || '').slice(0, 120), String(b.feedback || '').slice(0, 200), Array.isArray(b.prev) ? b.prev.slice(0, 3) : []);
    saveStore(store);
    return json(res, out.error ? 422 : 200, out);
  }
  if (url === '/api/session/save' && req.method === 'POST') {
    const b = await readBody(req, 1e6);
    if (!b.title && !b.workoutId) return json(res, 400, { error: 'needs a title or workout' });
    // optional back-dating (manual "I already did this" logs), max 14 days
    let date = todayStr();
    if (typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date)) {
      const dd = daysBetween(b.date, todayStr());
      if (dd >= 0 && dd <= 14) date = b.date;
    }
    const sess = {
      id: newId('s'), date, ts: new Date().toISOString(),
      source: ['manual', 'checkoff'].includes(b.source) ? b.source : null,
      workoutId: SEC.text(b.workoutId, 40) || null, title: String(b.title || 'Workout').slice(0, 80),
      entries: (Array.isArray(b.entries) ? b.entries : []).filter(e => e && typeof e === 'object').slice(0, 200).map(e => ({
        ex: String(e.ex || '').slice(0, 100), set: parseInt(e.set, 10) || 1,
        reps: String(e.reps || '').slice(0, 20), weight: e.weight != null && e.weight !== '' ? Math.round(parseFloat(e.weight) * 10) / 10 : null
      })).filter(e => e.ex),
      durationMin: b.durationMin != null ? Math.max(1, Math.min(300, parseInt(b.durationMin, 10) || 1)) : null,
      feel: b.feel != null ? Math.max(1, Math.min(5, parseInt(b.feel, 10))) : null,
      pain: b.pain === 'yes' ? 'yes' : (b.pain === 'little' ? 'little' : null),
      note: String(b.note || '').slice(0, 400)
    };
    store.sessions.push(sess); store.sessions = store.sessions.slice(-400);
    let reaction = null;
    // a bare check-off has nothing to react to — keep it instant and quiet
    const worthReacting = (sess.entries.length > 0 || sess.feel != null || sess.note) && sess.source !== 'checkoff';
    if (worthReacting) { try { reaction = await generateSessionReaction(sess); } catch (e) { } }
    if (reaction) sess.reaction = reaction;
    saveStore(store);
    // deterministic (not AI) guidance when something hurt — never coached away
    const providerNote = sess.pain === 'yes'
      ? 'Since something hurt today: please don’t push through it. If it’s sharp, gets worse, or is still there after a couple of days, it’s worth checking with a clinician — that’s sensible, not a setback. I’ll keep things gentler around it meanwhile.'
      : null;
    return json(res, 200, { ok: true, reaction, providerNote });
  }
  if (url === '/api/chat' && req.method === 'POST') {
    const b = await readBody(req);
    const text = String(b.text || '').slice(0, 600).trim();
    if (!text) return json(res, 400, { error: 'empty' });
    store.chat.push({ role: 'you', text, ts: new Date().toISOString() });
    store.chat = store.chat.slice(-100);
    const done = (await chatReplyWithIntegrity().catch(() => null)) ||
      { text: 'I’ve saved that and it’ll shape my guidance going forward. (My live reply is unavailable this moment — ask me again in a bit.)', acted: false };
    store.chat.push({ role: 'coach', text: done.text, ts: new Date().toISOString() });
    store.chat = store.chat.slice(-100);
    saveStore(store);
    return json(res, 200, { ok: true, reply: done.text, acted: done.acted });
  }
  // milestones album — photos live on disk, entries in the store; NEVER passed to AI
  if (url.startsWith('/photo/') && req.method === 'GET') {
    const id = url.slice(7);
    if (!/^p[a-f0-9]{8}$/.test(id) || !store.photos.some(p => p.id === id)) return send(res, 404, 'not found');
    try { return send(res, 200, SEC.unsealBuf(fs.readFileSync(path.join(DATA_DIR, 'photos', id + '.jpg')), STORE_KEY), { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private,max-age=86400' }); }
    catch (e) { return send(res, 404, 'not found'); }
  }
  if (url === '/api/photo/add' && req.method === 'POST') {
    const b = await readBody(req, 20e6);
    if (typeof b.data !== 'string' || !b.data) return json(res, 400, { error: 'no photo' });
    const id = newId('p');
    const dir = path.join(DATA_DIR, 'photos');
    fs.mkdirSync(dir, { recursive: true });
    try { const jpg = Buffer.from(b.data, 'base64'); fs.writeFileSync(path.join(dir, id + '.jpg'), STORE_KEY ? SEC.sealBuf(jpg, STORE_KEY) : jpg, { mode: 0o600 }); }
    catch (e) { return json(res, 500, { error: 'could not save' }); }
    store.photos.push({ id, date: todayStr(), ts: new Date().toISOString(), note: String(b.note || '').slice(0, 200) });
    store.photos = store.photos.slice(-500);
    saveStore(store); return json(res, 200, { ok: true, id });
  }
  if (url === '/api/photo/delete' && req.method === 'POST') {
    const b = await readBody(req);
    store.photos = store.photos.filter(p => p.id !== b.id);
    try { fs.unlinkSync(path.join(DATA_DIR, 'photos', String(b.id).replace(/[^a-z0-9]/gi, '') + '.jpg')); } catch (e) { }
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/reminder/save' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.label || !String(b.label).trim()) return json(res, 400, { error: 'needs a label' });
    const label = String(b.label || '').slice(0, 100).trim();
    if (!label) return json(res, 400, { error: 'label required' });
    const time = (typeof b.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) ? b.time : null;
    const r = {
      id: b.id && store.reminders.some(x => x.id === b.id) ? b.id : newId('r'),
      label, time, push: b.push !== false, showToday: b.showToday !== false, enabled: b.enabled !== false
    };
    const i = store.reminders.findIndex(x => x.id === r.id);
    if (i >= 0) store.reminders[i] = Object.assign(store.reminders[i], r); else store.reminders.push(r);
    store.reminders = store.reminders.slice(0, 10);
    saveStore(store); return json(res, 200, { ok: true, id: r.id });
  }
  if (url === '/api/reminder/delete' && req.method === 'POST') {
    const b = await readBody(req);
    store.reminders = store.reminders.filter(r => r.id !== b.id);
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/reminder/done' && req.method === 'POST') {
    const b = await readBody(req);
    const d = todayStr();
    if (!store.reminders.some(r => r.id === b.id)) return json(res, 404, { error: 'no such reminder' });
    store.reminderDone[d] = store.reminderDone[d] || {};
    if (store.reminderDone[d][b.id]) delete store.reminderDone[d][b.id]; else store.reminderDone[d][b.id] = true;
    saveStore(store); return json(res, 200, { ok: true, done: !!store.reminderDone[d][b.id] });
  }
  if (url === '/api/ouraw/add' && req.method === 'POST') {
    const b = await readBody(req);
    const w = typeof b.id === 'string' && Object.prototype.hasOwnProperty.call(store.ouraW || {}, b.id) ? store.ouraW[b.id] : null;
    if (!w) return json(res, 404, { error: 'not found' });
    store.sessions.push({
      id: newId('s'), date: w.day, ts: new Date().toISOString(), workoutId: null,
      title: prettyActivity(w.activity), entries: [], durationMin: w.minutes || null,
      feel: null, note: '', source: 'oura'
    });
    store.sessions = store.sessions.slice(-400);
    store.ouraAdded[b.id] = true;
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/ouraw/dismiss' && req.method === 'POST') {
    const b = await readBody(req);
    if (typeof b.id === 'string' && Object.prototype.hasOwnProperty.call(store.ouraW || {}, b.id)) store.ouraDismissed[b.id] = true;
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/session/draft/dismiss' && req.method === 'POST') {
    store.ai.sessionDraft = null; saveStore(store);
    return json(res, 200, { ok: true });
  }
  if (url === '/api/journal/add' && req.method === 'POST') {
    const b = await readBody(req);
    const text = String(b.text || '').slice(0, 800).trim();
    if (!text) return json(res, 400, { error: 'empty' });
    store.journal.push({ ts: new Date().toISOString(), date: todayStr(), text });
    store.journal = store.journal.slice(-200);
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/checkin' && req.method === 'POST') {
    const b = await readBody(req);
    const d = todayStr();
    if (b.skip) { store.checkins[d] = { skipped: true }; }
    else store.checkins[d] = { energy: Math.max(1, Math.min(5, parseInt(b.energy, 10) || 3)) };
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/ai/weekly' && req.method === 'POST') {
    const t = await generateWeekly().catch(() => null);
    return json(res, 200, { ok: !!t, weekly: store.ai.weekly || null });
  }
  if (url === '/api/push/subscribe' && req.method === 'POST') {
    const b = await readBody(req);
    const ps = SEC.pushSub(b.subscription);
    if (!ps) return json(res, 400, { error: 'bad subscription' });
    store.push.subs = (store.push.subs || []).filter(s => s.endpoint !== ps.endpoint);
    store.push.subs.push(ps);
    store.push.subs = store.push.subs.slice(-5);
    saveStore(store); return json(res, 200, { ok: true });
  }
  if (url === '/api/push/test' && req.method === 'POST') {
    try { await sendPush('Hello 👋', 'Notifications are on. You’ll get one short note each morning — that’s all.', 'test'); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 500, { error: e.message }); }
  }
  if (url === '/api/gentle' && req.method === 'POST') {
    const d = todayStr();
    if (store.gentle[d]) delete store.gentle[d]; else store.gentle[d] = true;
    store.ai.daily = null; // regenerate the morning note with the new tone
    try { await generateDailyNote(); } catch (e) { }
    saveStore(store);
    return json(res, 200, { ok: true, gentle: !!store.gentle[d], note: (store.ai.daily && store.ai.daily.date === d) ? store.ai.daily.text : null });
  }

  return send(res, 404, 'not found');
}

// ---------- PWA assets ----------
const MANIFEST = {
  name: APP_NAME, short_name: APP_SHORT, start_url: BASE + '/', scope: BASE + '/',
  display: 'standalone', background_color: '#faf7f2', theme_color: '#b95f82',
  icons: [{ src: BASE + '/icon.svg', sizes: 'any', type: 'image/svg+xml' }]
};
// Offline-capable SW: shell + last /api/state cached so the gym's dead zone can't
// break a workout. Bump APP_VER when changing cached-asset behavior.
const APP_VER = 'sc-v5';
const SW_JS = "var C='" + APP_VER + "';var B='" + BASE + "';" +
  "self.addEventListener('install',function(e){self.skipWaiting();e.waitUntil(caches.open(C).then(function(c){return c.addAll([B+'/',B+'/icon.svg',B+'/manifest.webmanifest']);}));});" +
  "self.addEventListener('activate',function(e){e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.filter(function(k){return k!==C;}).map(function(k){return caches.delete(k);}));}).then(function(){return self.clients.claim();}));});" +
  "self.addEventListener('fetch',function(e){var req=e.request;if(req.method!=='GET')return;var u=new URL(req.url);if(u.origin!==self.location.origin)return;" +
  "if(req.mode==='navigate'||u.pathname===B+'/'){e.respondWith(fetch(req).then(function(r){var cp=r.clone();caches.open(C).then(function(c){c.put(B+'/',cp);});return r;}).catch(function(){return caches.match(B+'/');}));return;}" +
  "if(u.pathname===B+'/api/state'){e.respondWith(fetch(req).then(function(r){var cp=r.clone();caches.open(C).then(function(c){c.put(req,cp);});return r;}).catch(function(){return caches.match(req);}));return;}" +
  "if(u.pathname.indexOf(B+'/ex/')===0){e.respondWith(caches.match(req).then(function(r){return r||fetch(req).then(function(res){var cp=res.clone();if(res.ok)caches.open(C).then(function(c){c.put(req,cp);});return res;});}));return;}" +
  "if(u.pathname===B+'/icon.svg'||u.pathname===B+'/manifest.webmanifest'){e.respondWith(caches.match(req).then(function(r){return r||fetch(req);}));return;}});" +
  "self.addEventListener('push',function(e){var d={};try{d=e.data.json();}catch(x){}e.waitUntil(self.registration.showNotification(d.title||" + JSON.stringify(APP_SHORT) + ",{body:d.body||'',tag:d.tag||'sc'}));});" +
  "self.addEventListener('notificationclick',function(e){e.notification.close();e.waitUntil(clients.matchAll({type:'window'}).then(function(cl){for(var i=0;i<cl.length;i++){if('focus' in cl[i])return cl[i].focus();}if(clients.openWindow)return clients.openWindow(B+'/');}));});";
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  '<rect width="100" height="100" rx="22" fill="#faf7f2"/>' +
  '<g stroke="#b95f82" stroke-width="7" stroke-linecap="round">' +
  '<line x1="30" y1="50" x2="70" y2="50"/>' +
  '<line x1="26" y1="36" x2="26" y2="64"/><line x1="18" y1="41" x2="18" y2="59"/>' +
  '<line x1="74" y1="36" x2="74" y2="64"/><line x1="82" y1="41" x2="82" y2="59"/></g>' +
  '<path d="M50 26c-3.5-5-12-4-12 2.5 0 4.5 6 8.5 12 12 6-3.5 12-7.5 12-12 0-6.5-8.5-7.5-12-2.5z" fill="#d98ba8"/></svg>';

function LEGAL(title, body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + '</title><style>body{margin:0;background:#faf7f2;color:#3d2f33;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '.w{max-width:680px;margin:0 auto;padding:40px 20px}h1{font-size:24px}h2{font-size:17px;margin-top:28px;color:#a4718a}a{color:#b95f82}.mut{color:#9b8791;font-size:14px}li{margin:6px 0}</style>' +
    '</head><body><div class="w"><h1>' + title + '</h1>' + body +
    '<p class="mut" style="margin-top:40px">A private, single-user personal training app. <a href="' + BASE + '/">Back to app</a></p></div></body></html>';
}
const PRIVACY_BODY =
  '<p>A self-hosted, single-user training app, run by its owner for their own use.</p>' +
  '<h2>What it holds</h2><ul>' +
  '<li><b>Oura</b> (only if you connect it): readiness, heart-rate variability, resting heart rate, sleep and activity summaries.</li>' +
  '<li>What you enter: workouts and trainer sheets, session logs and notes, chat, energy check-ins, journal, reminders and progress photos.</li></ul>' +
  '<h2>What leaves the server</h2><ul>' +
  '<li><b>Anthropic</b> (only if an Anthropic API key is set): your plan and session logs (including notes and where something hurt), recovery data, energy check-ins, your chat with the coach, your reminder names, the athlete and app names you configured, and workout sheets you ask it to scan. Journal entries are ' + (process.env.SC_AI_READS_JOURNAL === '1' ? '<b>also sent</b> (the owner turned this on).' : '<b>not</b> sent.') + ' Progress photos are never sent.</li>' +
  '<li><b>Oura</b>: only to fetch your own data. <b>YouTube</b>: only if you tap a form-video link (it carries the exercise name).</li>' +
  '<li><b>Notifications</b>, if you turn them on, pass through your browser vendor’s push service (message contents are encrypted).</li></ul>' +
  '<p>Data is never sold or used for advertising.</p>' +
  '<h2>Storage</h2><p>On the owner’s own server. ' + (process.env.SC_STORE_KEY ? 'The data store and photos are encrypted at rest (anything saved before the key was set is not rewritten at once).' : 'The data store is not encrypted at rest.') + '</p>' +
  '<h2>Revoking access</h2><p>Revoke Oura access at any time from your Oura account (My Applications). To have stored data deleted, ask the owner.</p>';
const TERMS_BODY =
  '<p>This application is provided as-is for personal, non-commercial use by its owner. It offers general fitness information, not medical advice — consult a qualified professional for medical questions. No warranty of any kind is provided.</p>';

// ---------- client page ----------
const PAGE = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#faf7f2">
<link rel="manifest" href="${BASE}/manifest.webmanifest">
<link rel="icon" href="${BASE}/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="${BASE}/icon.svg">
<title>${APP_NAME}</title>
<style>
:root{
  --bg:#faf7f2; --card:#ffffff; --card2:#f6efe9; --ink:#3d2f33; --mut:#9b8791;
  --acc:#b95f82; --acc2:#d98ba8; --sage:#7fa389; --amber:#d9a441; --line:#eee3da;
  --shadow:0 2px 14px rgba(120,80,95,.08);
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding-bottom:calc(84px + env(safe-area-inset-bottom))}
.wrap{max-width:560px;margin:0 auto;padding:14px 14px 0}
h1{font-size:21px;margin:10px 2px 14px;font-weight:700}
h2{font-size:15px;margin:20px 2px 8px;color:var(--acc);font-weight:600;letter-spacing:.2px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:16px;margin-bottom:12px;box-shadow:var(--shadow)}
.mut{color:var(--mut);font-size:13.5px}
.big{font-size:30px;font-weight:800;font-variant-numeric:tabular-nums}
.row{display:flex;gap:10px;align-items:center}
.grow{flex:1}
button{font:inherit;border:0;border-radius:14px;padding:12px 16px;background:var(--acc);color:#fff;font-weight:600;cursor:pointer}
button.sec{background:var(--card2);color:var(--ink)}
button.soft{background:#eef5f0;color:#40604c}
button.ghost{background:transparent;color:var(--acc);padding:8px 10px}
button.sm{padding:8px 12px;border-radius:11px;font-size:14px}
button:disabled{opacity:.5}
input,textarea,select{font:inherit;width:100%;border:1px solid var(--line);border-radius:12px;padding:11px 12px;background:#fff;color:var(--ink);outline:none}
input:focus,textarea:focus{border-color:var(--acc2)}
.nav{position:fixed;left:0;right:0;bottom:0;background:rgba(255,255,255,.96);backdrop-filter:blur(10px);border-top:1px solid var(--line);display:flex;justify-content:space-around;padding:8px 6px calc(8px + env(safe-area-inset-bottom))}
.nav button{background:none;color:var(--mut);font-size:12.5px;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:3px;padding:6px 14px;border-radius:12px}
.nav button.on{color:var(--acc);background:#f9edf2}
.nav .ico{font-size:20px;line-height:1}
.chip{display:inline-flex;align-items:center;gap:6px;background:var(--card2);border-radius:999px;padding:7px 12px;font-size:13.5px;margin:3px 4px 3px 0}
.chip b{font-weight:600}
.chip .x{color:var(--mut);cursor:pointer;font-weight:700;padding:0 2px}
.pill{display:inline-block;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700}
.pill.g{background:#e7f2ea;color:#40714f}.pill.a{background:#f9efdb;color:#8f6c1d}.pill.r{background:#f9e3e3;color:#a04848}.pill.n{background:var(--card2);color:var(--mut)}
.bubble{max-width:85%;border-radius:16px;padding:10px 13px;margin:6px 0;white-space:pre-wrap}
.bubble.you{background:var(--acc);color:#fff;margin-left:auto;border-bottom-right-radius:5px}
.bubble.coach{background:var(--card);border:1px solid var(--line);border-bottom-left-radius:5px}
.exrow{display:grid;grid-template-columns:1fr 52px 64px 64px;gap:6px;margin-bottom:6px}
.exrow input{padding:9px 8px;font-size:14px}
.exrow .full{grid-column:1/-1}
.overlay{position:fixed;inset:0;background:var(--bg);z-index:40;overflow-y:auto;padding-bottom:40px}
.timer{font-size:72px;font-weight:800;font-variant-numeric:tabular-nums;text-align:center;line-height:1.05;letter-spacing:-1px}
.elapsed{font-size:22px;font-weight:800;font-variant-numeric:tabular-nums;color:var(--ink)}
.exfig{position:relative;width:100%;aspect-ratio:3/2;background:#fff;border-radius:14px;overflow:hidden;margin:4px 0 10px;border:1px solid var(--line)}.exfig img{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:contain}.exfig .f2{animation:exflip 1.8s ease-in-out infinite}@keyframes exflip{0%,40%{opacity:0}50%,90%{opacity:1}100%{opacity:0}}
.resty{background:#eef5f0;border-radius:18px;padding:18px;text-align:center;margin:12px 0}
.setline{display:flex;gap:8px;align-items:center;padding:7px 0;border-bottom:1px dashed var(--line);font-size:14.5px}
.dayhead{display:flex;justify-content:space-between;align-items:center;margin-bottom:6px}
.feelbtn{font-size:26px;background:var(--card2);border-radius:14px;padding:10px 12px}
.feelbtn.on{background:var(--acc);}
.note{background:linear-gradient(135deg,#fdf3f7,#f9ede2);border:1px solid #f3dbe6;border-radius:18px;padding:16px;margin-bottom:12px}
.hidden{display:none}
a{color:var(--acc)}
.topbar{display:flex;justify-content:space-between;align-items:center;margin:8px 2px 4px}
.gear{font-size:20px;background:none;padding:6px;color:var(--mut)}
.login{max-width:340px;margin:16vh auto 0;text-align:center;padding:0 20px}
.login .logo{font-size:52px;margin-bottom:8px}
.stat{flex:1;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:12px;text-align:center}
.stat .v{font-size:20px;font-weight:800;font-variant-numeric:tabular-nums}
.stat .l{font-size:11.5px;color:var(--mut);margin-top:2px}
</style></head><body>
<div id="login" class="login hidden">
  <div class="logo">🏋️</div>
  <h1 style="font-size:24px">${APP_NAME}</h1>
  <p class="mut" style="margin-bottom:18px">Your training log.</p>
  <input id="pw" type="password" placeholder="Password" style="text-align:center;margin-bottom:10px">
  <button style="width:100%" data-act="dologin">Come on in</button>
  <p id="loginerr" class="mut" style="color:#a04848"></p>
</div>
<div id="app" class="hidden">
  <div class="wrap" id="main"></div>
  <div class="nav" id="nav"></div>
</div>
<div id="player" class="overlay hidden"><div class="wrap" id="playerin"></div></div>
<div id="tour" class="overlay hidden"><div class="wrap" id="tourin"></div></div>

<script>
var B='${BASE}';
var S=null, cur='today', P=null, _draft=null, _pick=null, _sug=null, _busy=false, _wl=null;
var _bld=null, _bldPick=false, _bldBack='today';

function api(p,o){return fetch(B+p,Object.assign({headers:{'Content-Type':'application/json'}},o));}
// offline write queue: failed POSTs wait in localStorage and sync when signal returns
function qpush(p,bodyObj){
  var q=[];try{q=JSON.parse(localStorage.sc_q||'[]');}catch(e){}
  q.push({p:p,b:bodyObj,ts:Date.now()});
  localStorage.sc_q=JSON.stringify(q.slice(-50));
}
function qcount(){try{return JSON.parse(localStorage.sc_q||'[]').length;}catch(e){return 0;}}
var _flushing=false;
function flushQueue(){
  if(_flushing)return;
  var q=[];try{q=JSON.parse(localStorage.sc_q||'[]');}catch(e){}
  if(!q.length)return;
  _flushing=true;
  var item=q[0];
  api(item.p,{method:'POST',body:JSON.stringify(item.b)}).then(function(r){
    _flushing=false;
    if(r.ok||r.status===400){q.shift();localStorage.sc_q=JSON.stringify(q);if(q.length)flushQueue();else boot();}
  }).catch(function(){_flushing=false;});
}
window.addEventListener('online',function(){flushQueue();});
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function el(id){return document.getElementById(id);}
function show(which){el('login').classList.toggle('hidden',which!=='login');el('app').classList.toggle('hidden',which!=='app');}

function boot(){
  flushQueue();
  api('/api/state').then(function(r){if(r.status===401){show('login');return null;}return r.json();}).then(function(d){
    if(!d)return; S=d; show('app'); render();
  }).catch(function(){if(S){render();}else{show('login');}});
}

// ---------- rendering ----------
function render(){
  renderNav();
  if(cur==='today')renderToday();
  else if(cur==='plan')renderPlan();
  else if(cur==='lib')renderLib();
  else if(cur==='prog')renderProg();
  else if(cur==='coach')renderCoach();
  else if(cur==='edit')renderEditor();
  else if(cur==='wdetail')renderWDetail();
  else if(cur==='exhist')renderExHist();
  else if(cur==='loglog')renderLogPast();
  else if(cur==='plansesh')renderPlanSesh();
  else if(cur==='builder')renderBuilder();
  else if(cur==='settings')renderSettings();
}
function renderNav(){
  var tabs=[['today','🌤️','Today'],['plan','📅','Plan'],['lib','📓','Workouts'],['prog','🌱','Progress'],['coach','💬','Coach']];
  el('nav').innerHTML=tabs.map(function(t){
    var on=(cur===t[0]||(t[0]==='lib'&&(cur==='edit'||cur==='wdetail')));
    return '<button data-act="tab:'+t[0]+'" class="'+(on?'on':'')+'"><span class="ico">'+t[1]+'</span>'+t[2]+'</button>';
  }).join('');
}
function greet(){var h=new Date().getHours();return h<12?'Good morning':(h<17?'Good afternoon':'Good evening');}
function rpill(v){if(v==null)return '<span class="pill n">—</span>';var c=v>=75?'g':(v>=60?'a':'r');return '<span class="pill '+c+'">'+v+'</span>';}

function todaysWorkouts(){
  var ids=(S.planOverrides&&S.planOverrides[S.today])||(S.plan&&S.plan[String(S.weekdayIdx)])||[];
  return ids.map(function(id){return findW(id);}).filter(Boolean); // findW: library AND built-in gentle sessions
}
function weekKey(){ // Monday of this week, for once-a-week nudge dismissal
  var d=new Date(S.today+'T12:00:00');d.setDate(d.getDate()-S.weekdayIdx);
  return d.toISOString().slice(0,10);
}
function weekStats(){
  var n=0,sets=0;
  var now=new Date(); var day=(now.getDay()+6)%7;
  var mon=new Date(now); mon.setDate(now.getDate()-day); mon.setHours(0,0,0,0);
  (S.sessions||[]).forEach(function(s){var d=new Date(s.ts||s.date);if(d>=mon){n++;sets+=(s.entries||[]).length;}});
  return {n:n,sets:sets};
}

function renderToday(){
  var t=S.daily7.length?S.daily7[S.daily7.length-1]:null;
  var isToday=t&&t.d===S.today;
  var ws=weekStats();
  var wos=todaysWorkouts();
  var h='<div class="topbar"><h1 style="margin:0">'+greet()+(S.name?', '+esc(S.name):'')+' 👋</h1><button class="gear" data-act="tab:settings">⚙️</button></div>';
  if(!navigator.onLine||qcount())h+='<div class="card" style="background:#f4f0e8;border-color:#e5dcc9">💾 '+(navigator.onLine?'Syncing '+qcount()+' saved item'+(qcount()>1?'s':'')+'…':'Offline — everything you log is saved on your phone and will sync by itself.')+'</div>';
  if(!localStorage.sc_tour)h+='<div class="note"><div class="row"><div class="grow">💪 Want a one-minute tour of everything in here?</div></div><div class="row" style="margin-top:8px"><button class="sm" data-act="tourstart">Take the tour</button><button class="sm ghost" data-act="tourlater">Maybe later</button></div></div>';
  var _act=activeSession();
  if(_act&&!P)h+='<div class="card" style="background:#f4f0e8;border-color:#e5dcc9"><b>⏱️ '+esc(_act.w.title)+' — in progress</b><div class="mut" style="margin:4px 0 8px">You started this earlier. Pick up where you left off?</div><div class="row"><button class="sm" data-act="resume">Resume</button><button class="sm ghost" data-act="dropactive">Discard</button></div></div>';
  if(S.sessionDraft)h+='<div class="card"><b>🧩 '+esc(S.sessionDraft.title)+'</b><div class="mut" style="margin:4px 0 8px">Your coach put this together — '+S.sessionDraft.exercises.length+' exercise'+(S.sessionDraft.exercises.length>1?'s':'')+'. Look it over and tweak before you start.</div><div class="row"><button class="sm" data-act="opendraft">Look it over</button><button class="sm ghost" data-act="dropdraft">Not today</button></div></div>';
  if(S.note)h+='<div class="note"><div class="mut" style="margin-bottom:4px">From your coach this morning'+(S.weekFocus&&S.weekFocus.weekStart===weekKey()?' · this week: '+esc(S.weekFocus.focus):'')+'</div>'+esc(S.note)+'</div>';
  // 9AM morning check: one-tap plan suggestion for TODAY (suggest-and-approve)
  if(S.adjust&&!S.adjust.applied&&!S.adjust.dismissed&&S.adjust.action!=='keep'){
    h+='<div class="card" style="border-color:#e9cfdb"><b>🌤️ Morning check</b><div style="margin:6px 0">'+esc(S.adjust.note)+'</div>';
    if(S.adjust.action==='swap')h+='<div class="mut" style="margin-bottom:8px">Suggested for today: '+S.adjust.ids.map(function(id){var w=findW(id);return w?esc(w.title):'';}).filter(Boolean).join(' + ')+'</div>';
    if(S.adjust.action==='gentle')h+='<div class="mut" style="margin-bottom:8px">Suggestion: make today a gentle day 🌿</div>';
    h+='<div class="row"><button class="sm" data-act="adjapply">Sounds good</button><button class="sm ghost" data-act="adjdismiss">Keep my plan</button></div></div>';
  }
  // planning-day nudge, once a week, dismissible
  if(S.weekdayIdx===((S.settings&&S.settings.planDay)!=null?S.settings.planDay:6)&&localStorage.sc_pw!==weekKey()&&(S.library||[]).length){
    h+='<div class="card"><b>💪 It’s planning day</b><div class="mut" style="margin:6px 0">Sit down with your coach for a few minutes: look back at your month, pick this week’s focus, and shape the days together.</div>';
    h+='<div class="row"><button class="sm" data-act="pwnudge">Start planning session</button><button class="sm ghost" data-act="pwskip">Skip this week</button></div></div>';
  }
  // ONE status card: readiness + this week's count + (until answered) the energy row.
  // Falls back to the most recent day (with a label) instead of a wall of dashes when
  // today's ring data hasn't synced yet.
  var showT=isToday?t:(t||null);
  var dayLabel=isToday?'today':(t?'latest ('+t.d.slice(5)+')':'today');
  h+='<div class="card"><div class="row"><div class="grow"><div class="mut">Readiness '+dayLabel+'</div><div class="big">'+(showT&&showT.readiness!=null?showT.readiness:'—')+'</div></div>';
  h+='<div style="text-align:right"><div class="mut">HRV '+(showT&&showT.hrv!=null?showT.hrv:'—')+' · RHR '+(showT&&showT.rhr!=null?showT.rhr:'—')+'</div><div class="mut">Sleep '+(showT&&showT.sleepH!=null?showT.sleepH+'h':'—')+(showT&&showT.sleepScore!=null?' · score '+showT.sleepScore:'')+'</div><div class="mut">'+(showT&&showT.steps!=null?showT.steps.toLocaleString()+' steps · ':'')+ws.n+' session'+(ws.n===1?'':'s')+' this week</div></div></div>';
  if(!S.oura.connected)h+='<div style="margin-top:10px"><button class="sm sec" data-act="oura">Connect Oura</button></div>';
  if(!S.checkinToday){
    h+='<div class="row" style="margin-top:12px;border-top:1px dashed var(--line);padding-top:10px"><span class="mut grow" style="font-size:12.5px">Energy? (optional)</span>';
    for(var ei=1;ei<=5;ei++)h+='<button class="feelbtn" style="font-size:17px;padding:6px 8px" data-act="energy:'+ei+'">'+['😴','🥱','🙂','😊','⚡'][ei-1]+'</button>';
    h+='<button class="ghost sm" data-act="energyskip">skip</button></div>';
  }
  h+='</div>';
  h+='<button class="'+(S.gentle?'soft':'sec')+'" style="width:100%;margin-bottom:12px" data-act="gentle">'+(S.gentle?'🌿 Gentle day is on — take it easy today':'🌿 Make today a gentle day')+'</button>';
  // gentle sessions appear only when they're the right answer: gentle day, low readiness, or an open day
  var lowR=isToday&&t.readiness!=null&&t.readiness<60;
  var wosEarly=todaysWorkouts();
  if(S.gentle||lowR||!wosEarly.length){
    h+='<h2>Gentle options for today</h2><div style="margin-bottom:12px">';
    (S.gentleLib||[]).forEach(function(g){h+='<button class="sm soft" style="margin:0 6px 6px 0" data-act="start:'+g.id+'">'+esc(g.title)+'</button>';});
    h+='</div>';
  }
  (S.ouraSuggest||[]).slice(0,1).forEach(function(o){
    var when=o.day===S.today?'today':o.day;
    h+='<div class="card"><b>⌚ Your ring noticed:</b> '+esc(o.activity)+(o.minutes?' · '+o.minutes+' min':'')+' · '+esc(when)+'<div class="mut" style="margin:4px 0 8px">Want it in your history? Totally optional.</div>';
    h+='<div class="row"><button class="sm sec" data-act="ourawadd:'+esc(o.id)+'">Add it</button><button class="sm ghost" data-act="ourawdis:'+esc(o.id)+'">Not this one</button></div></div>';
  });
  h+='<h2>Today’s plan</h2>';
  if(wos.length){wos.forEach(function(w){
    var done=(S.sessions||[]).some(function(s){return s.date===S.today&&s.workoutId===w.id;});
    if(done)h+='<div class="card" style="opacity:.75"><div class="row"><div class="grow"><b style="color:var(--sage)">✓ '+esc(w.title)+'</b><div class="mut">done today</div></div><button class="sm ghost" data-act="start:'+w.id+'">Again</button></div></div>';
    else h+='<div class="card"><div class="row"><div class="grow"><b>'+esc(w.title)+'</b><div class="mut">'+w.exercises.length+' exercises</div></div><button class="sm soft" data-act="checkoff:'+w.id+'" title="Mark done without logging">✓</button><button data-act="start:'+w.id+'">Start</button></div></div>';
  });}
  else h+='<div class="card mut">Nothing planned for today — and that’s perfectly fine. Start any workout from your library, or just rest.</div>';
  var rems=(S.reminders||[]).filter(function(r){return r.enabled&&r.showToday;});
  if(rems.length){
    h+='<h2>Daily care</h2><div class="card">';
    rems.forEach(function(r){
      var don=!!(S.reminderDone&&S.reminderDone[r.id]);
      h+='<div class="row" style="padding:7px 0" data-act="remdone:'+r.id+'"><span style="font-size:20px;cursor:pointer">'+(don?'✅':'⬜')+'</span><span class="grow" style="cursor:pointer'+(don?';text-decoration:line-through;color:var(--mut)':'')+'">'+esc(r.label)+'</span>'+(r.time?'<span class="mut" style="font-size:12.5px">'+esc(r.time)+'</span>':'')+'</div>';
    });
    h+='</div>';
  }
  var recent=(S.sessions||[]).slice(0,1);
  if(recent.length){h+='<h2>Latest session</h2>';recent.forEach(function(s){
    h+='<div class="card"><b>'+esc(s.title)+'</b> <span class="mut">'+esc(s.date)+' · '+(s.entries||[]).length+' sets'+(s.durationMin?' · '+s.durationMin+' min':'')+(s.feel?' · felt '+s.feel+'/5':'')+'</span>';
    if(s.reaction)h+='<div class="mut" style="margin-top:6px">🧠 '+esc(s.reaction)+'</div>';
    h+='</div>';});}
  h+='<button class="ghost sm" data-act="loglog" style="margin-bottom:8px">+ Log something you already did</button>';
  el('main').innerHTML=h;
}

// ---------- guided tour ----------
var TOUR=[
  ['💪','Welcome','Your plan, your pace. Everything is stored on your own server. This little tour takes about a minute.'],
  ['🌤️','Today','Your morning starts here: a note from your coach, your readiness from your ring, and today’s plan. The optional energy tap helps your coach pace you — and the 🌿 gentle day button softens everything, no questions asked.'],
  ['📷','Scan your trainer’s sheets','In Workouts, snap photos of a printed sheet — select all the pages at once and they become ONE workout. Check what it read, fix anything, then save. Every exercise keeps your trainer’s own form cues.'],
  ['⏱️','The workout player','Tap Start and you get today’s session first — change the reps, drop a move, add another, in any order you like. Your trainer’s sheet never changes; today just fits today. Then Begin: big rest countdowns, weights, and “last time” so you always know what you lifted before.'],
  ['📅','Your weekly plan','Lay out your week, or tap ✨ Suggest and your coach proposes a day from your own workouts. Not quite right? Tell it why and hit Refine. Check things off with ✓ as you go.'],
  ['💬','Your coach','Ask anything: form checks, should-I-push-today, how to combine workouts. It knows your training, your recovery and your trainer’s cues — and it can actually DO things. “Remind me to stretch at 9pm” or “add mobility to Thursdays” really happen.'],
  ['✨','Daily care & reminders','Little daily things — like an evening stretch — live in Settings → Daily reminders. They show up as a checklist on Today and can ping your phone at the time you choose.'],
  ['🌱','Progress','Strength curves for every exercise, your week in review each Sunday, a private journal 🔒 that never gets quoted back, and Progress photos 📸 — an optional photo timeline. Your coach never sees your photos.'],
  ['⌚','Your wearable does the boring work','Readiness, sleep and HRV flow in on their own (when an Oura ring is connected). If it noticed a workout you didn’t log, Today offers to add it — one tap, or wave it away. That’s the tour.']
];
var _tourStep=0;
function renderTour(){
  var t=TOUR[_tourStep];
  var h='<div style="min-height:80vh;display:flex;flex-direction:column;justify-content:center;text-align:center;padding:10px">';
  h+='<div style="font-size:56px;margin-bottom:14px">'+t[0]+'</div>';
  h+='<h1 style="font-size:23px;margin:0 0 10px">'+esc(t[1])+'</h1>';
  h+='<p style="font-size:16.5px;line-height:1.65;color:var(--ink);margin:0 auto;max-width:340px">'+esc(t[2])+'</p>';
  h+='<div style="margin:26px 0 18px">';
  for(var i=0;i<TOUR.length;i++)h+='<span style="display:inline-block;width:8px;height:8px;border-radius:50%;margin:0 3px;background:'+(i===_tourStep?'var(--acc)':'var(--line)')+'"></span>';
  h+='</div><div class="row" style="justify-content:center;gap:10px">';
  if(_tourStep>0)h+='<button class="sec" data-act="tback">Back</button>';
  h+=(_tourStep<TOUR.length-1)?'<button data-act="tnext">Next</button>':'<button data-act="tourend">Let’s go 💪</button>';
  h+='</div>';
  if(_tourStep<TOUR.length-1)h+='<button class="ghost sm" style="margin-top:14px" data-act="tourend">Skip for now</button>';
  h+='</div>';
  el('tourin').innerHTML=h;
}
function renderLogPast(){
  var opts='<option value="">Something else…</option>';
  S.library.concat(S.gentleLib||[]).forEach(function(w){opts+='<option value="'+w.id+'">'+esc(w.title)+'</option>';});
  var h='<button class="ghost" data-act="tab:today">← Back</button><h1>Log a past workout</h1>';
  h+='<div class="card">';
  h+='<div class="mut">What was it?</div><select id="lp-w" style="margin:4px 0 10px">'+opts+'</select>';
  h+='<input id="lp-title" placeholder="…or type it: yoga class, long walk, anything" style="margin-bottom:10px">';
  h+='<div class="mut">When?</div><input id="lp-date" type="date" style="margin:4px 0 10px">';
  h+='<div class="mut">Roughly how long? (minutes, optional)</div><input id="lp-min" type="number" inputmode="numeric" style="margin:4px 0 10px">';
  h+='<div class="mut">How did it feel? (optional)</div><div class="row" style="margin:6px 0 10px">';
  for(var i=1;i<=5;i++)h+='<button class="feelbtn'+(window._lpFeel===i?' on':'')+'" style="font-size:20px" data-act="lpfeel:'+i+'">'+['😩','😕','🙂','😄','🔥'][i-1]+'</button>';
  h+='</div><textarea id="lp-note" rows="2" placeholder="Anything to remember? (optional)"></textarea>';
  h+='<button style="width:100%;margin-top:12px" data-act="logsave">Save it</button></div>';
  el('main').innerHTML=h;
  el('lp-date').value=S.today;el('lp-date').max=S.today;
}
function renderSettings(){
  var h='<h1>Settings</h1>';
  h+='<div class="card"><b>Oura</b><div class="mut" style="margin:6px 0">'+(S.oura.connected?'Connected · last sync '+(S.oura.last?new Date(S.oura.last).toLocaleString():'never')+' · ring activity seen: '+(S.ringSeen||0):'Not connected')+'</div>';
  if(S.oura.connected)h+='<div class="row"><button class="sm sec" data-act="ourasync">Sync now</button><button class="sm ghost" data-act="oura">Re-connect</button><button class="sm ghost" data-act="ouradisc">Disconnect</button></div>';
  else h+='<button class="sm" data-act="oura">Connect Oura</button>';
  h+='</div>';
  h+='<div class="card"><b>Daily reminders</b><div class="mut" style="margin:6px 0">Little nudges for daily care — like an evening stretch. They appear as a checklist on Today, and can ping your phone at a set time if notifications are on.</div>';
  (S.reminders||[]).forEach(function(r){
    h+='<div class="row" style="padding:6px 0;border-top:1px dashed var(--line)"><span class="grow">'+esc(r.label)+'</span><span class="mut">'+(r.time?esc(r.time):'')+(r.push&&r.time?' 🔔':'')+'</span><button class="sm ghost" data-act="remdel:'+r.id+'">remove</button></div>';
  });
  h+='<div style="margin-top:10px"><input id="rem-label" placeholder="e.g. Evening stretch" style="margin-bottom:8px">';
  h+='<div class="row"><input id="rem-time" type="time" value="21:00" style="max-width:130px"><label class="mut" style="font-size:13px"><input id="rem-push" type="checkbox" checked> notify me</label><div class="grow"></div><button class="sm sec" data-act="remsave">Add</button></div></div>';
  h+='</div>';
  h+='<div class="card"><b>Notifications</b><div class="mut" style="margin:6px 0">One short good-morning note, and a Sunday reflection. Nothing else, ever.</div>';
  if(!S.push.available)h+='<div class="mut">Not available yet on the server.</div>';
  else if(S.push.on)h+='<div class="row"><span class="pill g">On</span><button class="sm sec" data-act="pushtest">Send a test</button></div>';
  else h+='<button class="sm" data-act="pushon">Turn on notifications</button>';
  h+='</div>';
  // narrator: speed + voice, with a listen-now button so they can tune it by ear
  h+='<div class="card"><b>Workout narrator</b><div class="mut" style="margin:6px 0">Reads your trainer’s cues aloud during a workout.</div>';
  h+='<div class="row" style="margin-bottom:8px"><span class="grow">Narration</span><button class="sm '+(voiceOn()?'sec':'ghost')+'" data-act="voicetoggle2">'+(voiceOn()?'🔊 On':'🔇 Off')+'</button></div>';
  var rates=[['0.65','Slowest'],['0.75','Slower'],['0.85','Calm'],['0.95','Normal'],['1.1','Brisk']];
  h+='<div class="mut" style="margin-bottom:5px">Speed</div><div style="margin-bottom:10px">';
  rates.forEach(function(r){
    var on=Math.abs(nrRate()-parseFloat(r[0]))<0.01;
    h+='<button class="sm '+(on?'sec':'ghost')+'" style="margin:0 5px 5px 0" data-act="nrrate:'+r[0]+'">'+r[1]+'</button>';
  });
  h+='</div>';
  var voices=[];try{voices=speechSynthesis.getVoices().filter(function(v){return (v.lang||'').slice(0,2)==='en';});}catch(x){}
  if(voices.length){
    var curV=pickVoice();
    h+='<div class="mut" style="margin-bottom:5px">Voice</div><select id="nr-voice" style="margin-bottom:10px">';
    voices.forEach(function(v){h+='<option value="'+esc(v.name)+'"'+(curV&&v.name===curV.name?' selected':'')+'>'+esc(v.name)+'</option>';});
    h+='</select>';
  } else h+='<div class="mut" style="margin-bottom:10px">Voices load a moment after the app opens — reopen Settings if the list is empty.</div>';
  h+='<button class="sm" data-act="nrtest">▶ Listen</button></div>';
  h+='<div class="card"><b>Tour</b><div class="mut" style="margin:6px 0">A one-minute walkthrough of everything the app can do.</div><button class="sm sec" data-act="tourstart">Take the tour</button></div>';
  h+='<div class="card"><b>About</b><div class="mut" style="margin-top:6px">Your private training space. Your data is stored on your own server; the Privacy page lists what is sent to outside services. <a href="'+B+'/privacy">Privacy</a> · <a href="'+B+'/terms">Terms</a></div></div>';
  h+='<button class="ghost" data-act="tab:today">← Back</button>';
  el('main').innerHTML=h;
  var vsel=el('nr-voice');
  if(vsel)vsel.addEventListener('change',function(){
    localStorage.sc_voiceName=vsel.value;
    speakText('Hi'+(S.name?' '+S.name:'')+'. This is how I’ll sound. Take your time out there.');
  });
}

// ---------- Plan ----------
function renderPlan(){
  var names=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  var pd=(S.settings&&S.settings.planDay)!=null?S.settings.planDay:6;
  var h='<h1>Weekly plan</h1>';
  // weekly planning ritual — a sit-down with the coach, not a button
  h+='<div class="card"><b>💪 Weekly planning</b><div class="mut" style="margin:6px 0">A short sit-down with your coach: look back at your month together, pick a focus, and shape the week. Planning day:</div>';
  h+='<div class="row"><select id="planday" style="max-width:150px">'+names.map(function(n,i){return '<option value="'+i+'"'+(i===pd?' selected':'')+'>'+n+'</option>';}).join('')+'</select><div class="grow"></div><button class="sm" data-act="psstart">Start session</button></div>';
  if(S.weekFocus&&S.weekFocus.weekStart===weekKey())h+='<div class="mut" style="margin-top:8px">This week’s focus: <b>'+esc(S.weekFocus.focus)+'</b></div>';
  h+='</div>';
  h+='<div class="card"><div class="mut" style="margin-bottom:8px">✨ Want help composing a single day? Set an optional focus, then tap Suggest on any day.</div><input id="focus" placeholder="Focus (optional) — e.g. upper body, low energy"></div>';
  if(S.weekdayIdx>0)h+='<div class="mut" style="margin:0 4px 8px">Earlier days are done and dusted — showing the rest of this week.</div>';
  for(var d=S.weekdayIdx;d<7;d++){
    var ids=(S.plan&&S.plan[String(d)])||[];
    h+='<div class="card"><div class="dayhead"><b>'+names[d]+(d===S.weekdayIdx?' · today':'')+'</b><span><button class="sm ghost" data-act="aisug:'+d+'">✨ Suggest</button><button class="sm sec" data-act="plusday:'+d+'">+ Add</button></span></div>';
    if(ids.length){ids.forEach(function(id,i){var w=findW(id);if(w)h+='<span class="chip"><b>'+esc(w.title)+'</b><span class="x" data-act="rmday:'+d+':'+i+'">×</span></span>';});}
    else h+='<span class="mut">Rest / open</span>';
    if(d===S.weekdayIdx&&S.planOverrides&&S.planOverrides[S.today]){
      h+='<div class="mut" style="margin-top:6px;font-size:12.5px">🌤️ Adjusted for today: '+S.planOverrides[S.today].map(function(id){var w=findW(id);return w?esc(w.title):'';}).filter(Boolean).join(' + ')+' <span style="opacity:.7">(your weekly template is unchanged)</span></div>';
    }
    if(_pick===d){
      h+='<div style="margin-top:10px">'+(S.library.length?S.library.map(function(w){return '<button class="sm sec" style="margin:3px 4px 0 0" data-act="pickw:'+d+':'+w.id+'">'+esc(w.title)+'</button>';}).join(''):'<span class="mut">Library is empty — scan a workout first.</span>');
      h+=(S.gentleLib||[]).map(function(w){return '<button class="sm soft" style="margin:3px 4px 0 0" data-act="pickw:'+d+':'+w.id+'">'+esc(w.title)+'</button>';}).join('')+'</div>';
    }
    if(_sug&&_sug.day===d){
      h+='<div class="resty" style="text-align:left"><b>✨ Suggestion:</b> '+_sug.ids.map(function(id){var w=findW(id);return w?esc(w.title):'';}).join(' + ')+'<div class="mut" style="margin:6px 0">'+esc(_sug.note)+'</div>';
      h+='<div class="row" style="margin-bottom:8px"><input id="sug-fb" class="grow" placeholder="Not quite? Say why — e.g. no legs today"><button class="sm sec" data-act="sugrefine:'+d+'">Refine</button></div>';
      h+='<button class="sm" data-act="applysug:'+d+'">Apply</button> <button class="sm ghost" data-act="dropsug">Dismiss</button></div>';
    }
    h+='</div>';
  }
  el('main').innerHTML=h;
  var pdSel=el('planday');
  if(pdSel)pdSel.addEventListener('change',function(){
    api('/api/settings',{method:'POST',body:JSON.stringify({planDay:parseInt(pdSel.value,10)})}).then(function(){S.settings=S.settings||{};S.settings.planDay=parseInt(pdSel.value,10);});
  });
}

// ---------- planning session ----------
function renderPlanSesh(){
  var names=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  var h='<button class="ghost" data-act="tab:plan">← Plan</button><h1>💪 Planning session</h1>';
  h+='<div id="ps-thread">';
  (S.planChat||[]).forEach(function(m){h+='<div class="bubble '+(m.role==='you'?'you':'coach')+'">'+esc(m.text)+'</div>';});
  h+='</div>';
  if(S.weekDraft){
    var wd=S.weekDraft;
    h+='<div class="resty" style="text-align:left"><b>🗓️ The week we shaped'+(wd.focus?' — '+esc(wd.focus):'')+'</b>';
    if(wd.note)h+='<div class="mut" style="margin:4px 0 8px">'+esc(wd.note)+'</div>';
    for(var dd=0;dd<7;dd++){
      var ts=(wd.days[String(dd)]||[]).map(function(id){var w=findW(id);return w?esc(w.title):'';}).filter(Boolean).join(' + ');
      h+='<div style="padding:2px 0"><b>'+names[dd]+'</b> <span class="mut">'+(ts||'rest / open')+'</span></div>';
    }
    h+='<div class="row" style="margin-top:10px"><button class="sm" data-act="psapply">Make it my week</button><button class="sm ghost" data-act="psdiscard">Keep talking</button></div></div>';
  }
  h+='<div class="row" style="position:sticky;bottom:calc(92px + env(safe-area-inset-bottom));background:var(--bg);padding:8px 0"><input id="ps-in" class="grow" placeholder="Talk it through with your coach…"><button data-act="pssend">Send</button></div>';
  el('main').innerHTML=h;
  var inp=el('ps-in');
  if(inp)inp.addEventListener('keydown',function(e){if(e.key==='Enter')document.querySelector('[data-act=pssend]').click();});
  window.scrollTo(0,document.body.scrollHeight);
}
function startPlanSession(btn){
  if(_busy)return;_busy=true;
  if(btn){btn.disabled=true;btn.textContent='gathering your month…';}
  api('/api/plan/session/start',{method:'POST'}).then(function(r){return r.json();}).then(function(j){
    _busy=false;
    if(j.error){alert(j.error);render();return;}
    S.planChat=j.chat;S.weekDraft=j.draft;cur='plansesh';render();
  }).catch(function(){_busy=false;alert('Could not start the session — try again.');render();});
}

// ---------- Library ----------
// ---------- session builder: tune today's run, or compose a new workout ----------
function normExC(n){return String(n||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();}
function openBuilderFor(w){
  _bld={mode:'tune',id:w.id||null,title:w.title||'Session',exercises:JSON.parse(JSON.stringify(w.exercises||[]))};
  _bldPick=false;cur='builder';render();
}
function openBuilderNew(){
  _bld={mode:'new',id:null,title:'',exercises:[]};
  _bldPick=true;cur='builder';render();
}
function bldBtn(c){return '<button class="sm '+(c.builtin?'soft':'sec')+'" style="margin:0 5px 5px 0" data-act="bldpick:'+esc(c.key)+'">'+esc(c.name)+'</button>';}
function bldListHtml(q){
  q=String(q||'').toLowerCase();
  var list=(S.catalog||[]).filter(function(c){return !q||c.name.toLowerCase().indexOf(q)>=0;});
  if(!list.length)return '<div class="mut">Nothing matches — add it as something new below.</div>';
  var h='',news=list.filter(function(c){return c.isNew;});
  if(news.length&&!q){
    h+='<div class="mut" style="margin:2px 0 5px">✨ New from your latest sheet</div>';
    news.forEach(function(c){h+=bldBtn(c);});
    h+='<div class="mut" style="margin:10px 0 5px">All your exercises</div>';
  }
  list.forEach(function(c){h+=bldBtn(c);});
  return h;
}
function readBuilder(){
  if(!_bld)return;
  document.querySelectorAll('[data-b]').forEach(function(inp){
    var i=parseInt(inp.getAttribute('data-i'),10),f=inp.getAttribute('data-b');
    if(_bld.exercises[i])_bld.exercises[i][f]=inp.value;
  });
  var t=el('bld-title');if(t)_bld.title=t.value;
}
function renderBuilder(){
  var b=_bld;if(!b){cur='today';render();return;}
  var isNew=b.mode==='new';
  var h='<button class="ghost" data-act="bldcancel">← Cancel</button>';
  h+='<h1 style="margin-bottom:6px">'+(isNew?'Build a workout':'Today’s session')+'</h1>';
  h+='<div class="mut" style="margin:0 4px 12px">'+(isNew?'Mix and match anything your trainer has given you.':'Adjust anything for today — your trainer’s sheet stays exactly as it is.')+'</div>';
  if(isNew)h+='<input id="bld-title" placeholder="Name it — e.g. Quick lower body" value="'+esc(b.title||'')+'" style="margin-bottom:12px">';
  else h+='<div class="card" style="padding:12px;margin-bottom:12px"><b>'+esc(b.title)+'</b></div>';
  if(b.exercises.length)h+='<button style="width:100%;margin-bottom:12px" data-act="bldbegin">Begin session →</button>';
  b.exercises.forEach(function(e,i){
    var last=S.exLast[(e.name||'').toLowerCase().trim()];
    h+='<div class="card" style="padding:12px">';
    h+='<div class="row"><b class="grow">'+esc(e.name)+'</b>';
    h+='<button class="sm ghost" data-act="bldmv:'+i+':-1" '+(i===0?'disabled':'')+'>↑</button>';
    h+='<button class="sm ghost" data-act="bldmv:'+i+':1" '+(i===b.exercises.length-1?'disabled':'')+'>↓</button>';
    h+='<button class="sm ghost" data-act="bldrm:'+i+'">✕</button></div>';
    h+='<div class="row" style="margin-top:6px;align-items:center;gap:6px">';
    h+='<span class="mut" style="font-size:12.5px">sets</span>';
    h+='<button class="sm sec" data-act="bldset:'+i+':-1">−</button><b style="min-width:16px;text-align:center">'+e.sets+'</b><button class="sm sec" data-act="bldset:'+i+':1">+</button>';
    h+='<span class="mut" style="font-size:12.5px;margin-left:6px">reps</span><input data-b="reps" data-i="'+i+'" value="'+esc(e.reps)+'" style="max-width:66px;padding:7px 8px">';
    h+='<input data-b="weightNote" data-i="'+i+'" placeholder="wt" value="'+esc(e.weightNote||'')+'" style="max-width:74px;padding:7px 8px">';
    h+='</div>';
    if(last&&last.weight!=null)h+='<div class="mut" style="margin-top:5px">last time: '+last.weight+' lb × '+esc(last.reps||'?')+'</div>';
    h+='</div>';
  });
  if(!b.exercises.length)h+='<div class="card mut">Nothing here yet — add exercises below.</div>';
  h+='<button class="sec" style="width:100%;margin:10px 0" data-act="bldaddtoggle">'+(_bldPick?'Close list':'+ Add exercise')+'</button>';
  if(_bldPick){
    h+='<div class="card"><input id="bld-search" placeholder="Search your exercises…" style="margin-bottom:10px">';
    h+='<div id="bld-list">'+bldListHtml('')+'</div>';
    h+='<div class="row" style="margin-top:10px"><input id="bld-custom" class="grow" placeholder="Or something new…"><button class="sm sec" data-act="bldcustom">Add</button></div></div>';
  }
  if(b.exercises.length){
    h+='<button style="width:100%;margin-top:6px" data-act="bldbegin">Begin session →</button>';
    if(isNew)h+='<button class="sec" style="width:100%;margin-top:8px" data-act="bldsavenew">Save to my workouts</button>';
    else h+='<button class="ghost sm" style="width:100%;margin-top:8px" data-act="bldsaveas">Save this as a new workout</button>';
  }
  el('main').innerHTML=h;
  var srch=el('bld-search');
  if(srch)srch.addEventListener('input',function(){var l=el('bld-list');if(l)l.innerHTML=bldListHtml(srch.value);});
}

function renderLib(){
  var h='<h1>Workouts</h1>';
  h+='<div class="row" style="margin-bottom:12px"><button class="grow" data-act="scan">📷 Scan a sheet</button><button class="grow sec" data-act="bldnew">+ Build one</button></div>';
  h+='<input id="file" type="file" accept="image/*,application/pdf" multiple class="hidden">';
  h+='<div class="mut" style="margin:-6px 4px 10px">Multi-page sheet? Select all the pages at once — they become one workout.</div>';
  if(!(S.library||[]).length)h+='<div class="card mut">No workouts yet. Snap a photo of a trainer sheet (or a PDF) and it becomes a structured workout you can run with timers and weight tracking.</div>';
  (S.library||[]).forEach(function(w){
    h+='<div class="card"><div class="row"><div class="grow" data-act="vieww:'+w.id+'" style="cursor:pointer"><b>'+esc(w.title)+'</b><div class="mut">'+w.exercises.length+' exercises · '+(w.source==='scan'?'scanned':w.source==='home'?'home program session':'manual')+'</div></div><button class="sm" data-act="start:'+w.id+'">Start</button></div></div>';
  });
  h+='<h2>Gentle anytime</h2>';
  (S.gentleLib||[]).forEach(function(w){
    h+='<div class="card"><div class="row"><div class="grow" data-act="vieww:'+w.id+'" style="cursor:pointer"><b>'+esc(w.title)+'</b><div class="mut">'+w.exercises.length+' exercises · built-in</div></div><button class="sm soft" data-act="start:'+w.id+'">Start</button></div></div>';
  });
  el('main').innerHTML=h;
  var f=el('file');
  if(f)f.onchange=function(){if(f.files&&f.files.length)uploadSheet(Array.prototype.slice.call(f.files));};
}
// form loop: two frames (start/finish) crossfading — exercise's own image id, else looked up by name
function exImgId(e){if(!e)return null;if(e.img)return e.img;var k=String(e.name||'').toLowerCase().replace(new RegExp('^[a-z][0-9]+[ ).-] *'),'').replace(new RegExp('[^a-z0-9]+','g'),' ').trim();return (S.exImg||{})[k]||null;}
function exFig(e){var id=exImgId(e);if(!id||(S.exHave||[]).indexOf(id)<0)return '';var u=B+'/ex/'+encodeURIComponent(id)+'/';return '<div class="exfig"><img loading="lazy" alt="" src="'+u+'0.jpg"><img class="f2" loading="lazy" alt="" src="'+u+'1.jpg"></div>';}
function renderWDetail(){
  var w=findW(_draft);
  if(!w){cur='lib';render();return;}
  var h='<button class="ghost" data-act="tab:lib">← Workouts</button><h1>'+esc(w.title)+'</h1>';
  if(w.trainerNotes)h+='<div class="note"><div class="mut" style="margin-bottom:4px">Trainer notes</div>'+esc(w.trainerNotes)+'</div>';
  w.exercises.forEach(function(e){
    var last=S.exLast[(e.name||'').toLowerCase().trim()];
    h+='<div class="card">'+exFig(e)+'<b data-act="exhist:'+encodeURIComponent(e.name)+'" style="cursor:pointer;border-bottom:1px dotted var(--acc2)">'+esc(e.name)+'</b><div class="mut">'+e.sets+' × '+esc(e.reps)+(e.weightNote?' · '+esc(e.weightNote):'')+(e.restSec?' · rest '+e.restSec+'s':'')+'</div>';
    if(e.formNotes)h+='<div class="mut" style="margin-top:4px">📝 '+esc(e.formNotes)+'</div>';
    if(last&&last.weight!=null)h+='<div class="mut" style="margin-top:4px">Last time: <b>'+last.weight+' lb</b> × '+esc(last.reps||'?')+' ('+esc(last.date)+')</div>';
    h+='<div style="margin-top:6px"><a href="'+ytLink(e.name)+'" target="_blank" rel="noopener" style="font-size:13px;text-decoration:none">▶ Watch form videos</a></div>';
    h+='</div>';
  });
  h+='<div class="row"><button class="grow" data-act="start:'+w.id+'">Start workout</button>'+(w.source==='builtin'?'':'<button class="sm sec" data-act="editw:'+w.id+'">Edit</button><button class="sm ghost" data-act="delw:'+w.id+'">Delete</button>')+'</div>';
  el('main').innerHTML=h;
}
function renderEditor(){
  var d=_draft||{title:'',trainerNotes:'',exercises:[{name:'',sets:3,reps:'10',weightNote:'',restSec:60,formNotes:''}]};
  var h='<button class="ghost" data-act="canceledit">← Cancel</button><h1>'+(d.id?'Edit workout':'New workout')+'</h1>';
  if(d.source==='scan'&&!d.id)h+='<div class="note">📷 Here’s what I read from the sheet — check it over, fix anything, then save.</div>';
  h+='<div class="card"><div class="mut">Title</div><input id="w-title" value="'+esc(d.title)+'" style="margin:4px 0 10px">';
  h+='<div class="mut">Trainer notes (optional)</div><textarea id="w-notes" rows="2" style="margin-top:4px">'+esc(d.trainerNotes||'')+'</textarea></div>';
  h+='<div class="mut" style="margin:0 4px 6px">Exercise · sets · reps · weight note — then rest (sec) + form notes</div>';
  d.exercises.forEach(function(e,i){
    h+='<div class="card" style="padding:12px">';
    h+='<div class="exrow"><input data-f="name" data-i="'+i+'" placeholder="Exercise" value="'+esc(e.name)+'">';
    h+='<input data-f="sets" data-i="'+i+'" type="number" min="1" max="10" value="'+esc(e.sets)+'">';
    h+='<input data-f="reps" data-i="'+i+'" placeholder="reps" value="'+esc(e.reps)+'">';
    h+='<input data-f="weightNote" data-i="'+i+'" placeholder="wt" value="'+esc(e.weightNote||'')+'"></div>';
    h+='<div class="exrow"><input class="full" data-f="formNotes" data-i="'+i+'" placeholder="Form notes" value="'+esc(e.formNotes||'')+'"></div>';
    h+='<div class="row"><input data-f="restSec" data-i="'+i+'" type="number" placeholder="rest sec" value="'+(e.restSec!=null?esc(e.restSec):'')+'" style="max-width:110px"><div class="grow"></div><button class="sm ghost" data-act="delrow:'+i+'">remove</button></div>';
    h+='</div>';
  });
  h+='<button class="sec" style="width:100%;margin-bottom:10px" data-act="addrow">+ Add exercise</button>';
  h+='<button style="width:100%" data-act="savew">Save workout</button>';
  el('main').innerHTML=h;
}
function readEditor(){
  var d=_draft||{};
  d.title=el('w-title').value; d.trainerNotes=el('w-notes').value;
  var rows={};
  document.querySelectorAll('[data-f]').forEach(function(inp){
    var i=inp.getAttribute('data-i'),f=inp.getAttribute('data-f');
    rows[i]=rows[i]||{}; rows[i][f]=inp.value;
  });
  d.exercises=Object.keys(rows).sort(function(a,b){return a-b;}).map(function(i){return rows[i];});
  return d;
}
function shrinkImage(file,mx){
  return new Promise(function(resolve,reject){
    var img=new Image();var fr=new FileReader();
    fr.onerror=function(){reject(new Error('read failed'));};
    fr.onload=function(){img.onload=function(){
      var w=img.width,hh=img.height;
      if(w>mx||hh>mx){var k=Math.min(mx/w,mx/hh);w=Math.round(w*k);hh=Math.round(hh*k);}
      var c=document.createElement('canvas');c.width=w;c.height=hh;
      c.getContext('2d').drawImage(img,0,0,w,hh);
      resolve(c.toDataURL('image/jpeg',0.85).split(',')[1]);
    };img.onerror=function(){reject(new Error('image failed'));};img.src=fr.result;};
    fr.readAsDataURL(file);
  });
}
function uploadSheet(files){
  if(_busy)return;
  var pdfs=files.filter(function(f){return f.type==='application/pdf';});
  var imgs=files.filter(function(f){return f.type!=='application/pdf';});
  if(pdfs.length&&imgs.length){alert('Choose photos OR one PDF, not both.');return;}
  if(pdfs.length>1){alert('One PDF at a time, please.');return;}
  if(imgs.length>6){alert('Up to 6 page photos per workout — take the clearest 6.');return;}
  _busy=true;
  var n=pdfs.length?1:imgs.length;
  el('main').innerHTML='<div class="card" style="text-align:center;padding:40px 16px"><div class="big">📖</div>Reading '+(n>1?n+' pages':'the sheet')+'…<div class="mut" style="margin-top:6px">'+(n>1?'They’ll come back as one workout. ':'')+'This usually takes 10–40 seconds</div></div>';
  var send=function(body){
    api('/api/scan',{method:'POST',body:JSON.stringify(body)}).then(function(r){return r.json();}).then(function(j){
      _busy=false;
      if(j.error){alert(j.error);cur='lib';render();return;}
      _draft=j.draft;_draft.source='scan';cur='edit';render();
    }).catch(function(){_busy=false;alert('Upload failed — try again.');cur='lib';render();});
  };
  if(pdfs.length){
    var file=pdfs[0];
    if(file.size>8*1024*1024){_busy=false;alert('PDF is too large (max 8 MB) — try photos of the pages instead.');cur='lib';render();return;}
    var fr=new FileReader();fr.onload=function(){send({kind:'pdf',media_type:'application/pdf',data:fr.result.split(',')[1]});};fr.readAsDataURL(file);
  }else{
    var jobs=imgs.map(function(f){return shrinkImage(f,1600);});
    Promise.all(jobs).then(function(datas){
      send({kind:'images',pages:datas.map(function(d){return {media_type:'image/jpeg',data:d};})});
    }).catch(function(){_busy=false;alert('Could not read one of the photos — try again.');cur='lib';render();});
  }
}

// ---------- Progress ----------
function exNames(){
  var names={};
  (S.sessions||[]).forEach(function(s){(s.entries||[]).forEach(function(e){if(e.ex)names[e.ex]=1;});});
  return Object.keys(names).sort();
}
function exSeries(name){
  var key=String(name||'').toLowerCase().trim();
  var pts=[];
  (S.sessions||[]).slice().reverse().forEach(function(s){
    var top=null;
    (s.entries||[]).forEach(function(e){if((e.ex||'').toLowerCase().trim()===key&&e.weight!=null&&(top==null||e.weight>top))top=e.weight;});
    if(top!=null)pts.push({d:s.date,v:top});
  });
  return pts;
}
function renderExHist(){
  var name=window._exName||'';
  var key=name.toLowerCase().trim();
  var h='<button class="ghost" data-act="exback">← Back</button><h1>'+esc(name)+'</h1>';
  h+='<div class="card"><h2 style="margin:0 0 6px">Strength over time</h2>'+chartLine(exSeries(name))+'</div>';
  var cues=[];
  (S.library.concat(S.gentleLib||[])).forEach(function(w){(w.exercises||[]).forEach(function(e){if((e.name||'').toLowerCase().trim()===key&&e.formNotes&&cues.indexOf(e.formNotes)<0)cues.push(e.formNotes);});});
  if(cues.length)h+='<div class="card"><h2 style="margin:0 0 6px">Trainer cues</h2>'+cues.map(function(c){return '📝 '+esc(c);}).join('<br>')+'</div>';
  h+='<div class="card"><a href="'+ytLink(name)+'" target="_blank" rel="noopener" style="text-decoration:none">▶ Watch form videos</a></div>';
  h+='<h2>Every set you’ve logged</h2>';
  var any=false;
  (S.sessions||[]).forEach(function(s){
    var sets=(s.entries||[]).filter(function(e){return (e.ex||'').toLowerCase().trim()===key;});
    if(!sets.length)return;any=true;
    h+='<div class="card"><b>'+esc(s.date)+'</b> <span class="mut">'+esc(s.title)+'</span><div style="margin-top:4px">'+sets.map(function(e){return esc(e.reps)+' reps'+(e.weight!=null?' @ '+e.weight+' lb':'');}).join(' · ')+'</div></div>';
  });
  if(!any)h+='<div class="card mut">No sets logged yet — they’ll collect here as you train.</div>';
  el('main').innerHTML=h;
}
function chartLine(pts){
  if(pts.length<2)return '<div class="mut" style="padding:14px 0">Log this exercise a couple more times and a progress line will grow here. 🌱</div>';
  var W=320,H=130,pad=26;
  var vs=pts.map(function(p){return p.v;});
  var mn=Math.min.apply(null,vs),mx=Math.max.apply(null,vs);
  if(mn===mx){mn=mn-2;mx=mx+2;}
  var xs=function(i){return pad+(W-pad-10)*(i/(pts.length-1));};
  var ys=function(v){return H-22-(H-40)*((v-mn)/(mx-mn));};
  var line='';
  pts.forEach(function(p,i){line+=(i?' ':'')+xs(i).toFixed(1)+','+ys(p.v).toFixed(1);});
  var svg='<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;height:auto">';
  svg+='<line x1="'+pad+'" y1="'+(H-22)+'" x2="'+(W-8)+'" y2="'+(H-22)+'" stroke="#eee3da" stroke-width="1"/>';
  svg+='<text x="2" y="'+(ys(mx)+4)+'" font-size="10" fill="#9b8791">'+mx+'</text>';
  svg+='<text x="2" y="'+(ys(mn)+4)+'" font-size="10" fill="#9b8791">'+mn+'</text>';
  svg+='<polyline points="'+line+'" fill="none" stroke="#b95f82" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>';
  pts.forEach(function(p,i){svg+='<circle cx="'+xs(i).toFixed(1)+'" cy="'+ys(p.v).toFixed(1)+'" r="3.5" fill="#b95f82"/>';});
  svg+='<text x="'+pad+'" y="'+(H-8)+'" font-size="10" fill="#9b8791">'+pts[0].d.slice(5)+'</text>';
  svg+='<text x="'+(W-10)+'" y="'+(H-8)+'" font-size="10" fill="#9b8791" text-anchor="end">'+pts[pts.length-1].d.slice(5)+' · '+pts[pts.length-1].v+' lb</text>';
  return svg+'</svg>';
}
function chartWeeks(){
  var W=320,H=110,n=8,bw=26;
  var now=new Date();var day=(now.getDay()+6)%7;
  var mon=new Date(now);mon.setDate(now.getDate()-day);mon.setHours(0,0,0,0);
  var wks=[];
  for(var i=n-1;i>=0;i--){
    var st=new Date(mon);st.setDate(mon.getDate()-7*i);
    var en=new Date(st);en.setDate(st.getDate()+7);
    var c=0;(S.sessions||[]).forEach(function(s){var d=new Date(s.ts||s.date);if(d>=st&&d<en)c++;});
    wks.push({label:(st.getMonth()+1)+'/'+st.getDate(),v:c,cur:i===0});
  }
  var mx=Math.max(3,Math.max.apply(null,wks.map(function(w){return w.v;})));
  var svg='<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;height:auto">';
  wks.forEach(function(w,i){
    var x=14+i*(bw+12),bh=Math.round((H-38)*(w.v/mx)),y=H-24-bh;
    svg+='<rect x="'+x+'" y="'+y+'" width="'+bw+'" height="'+Math.max(bh,2)+'" rx="5" fill="'+(w.cur?'#b95f82':'#e9cfdb')+'"/>';
    if(w.v)svg+='<text x="'+(x+bw/2)+'" y="'+(y-4)+'" font-size="10" fill="#9b8791" text-anchor="middle">'+w.v+'</text>';
    svg+='<text x="'+(x+bw/2)+'" y="'+(H-8)+'" font-size="9" fill="#9b8791" text-anchor="middle">'+w.label+'</text>';
  });
  return svg+'</svg>';
}
// collapsible card — keeps Progress calm as features accumulate
function sect(id,title,inner){
  window._open=window._open||{};
  var open=!!window._open[id];
  var h='<div class="card"><div class="row" data-act="sect:'+id+'" style="cursor:pointer"><b class="grow">'+title+'</b><span class="mut" style="font-size:17px">'+(open?'▾':'▸')+'</span></div>';
  if(open)h+='<div style="margin-top:10px">'+inner+'</div>';
  return h+'</div>';
}
function renderProg(){
  var names=exNames();
  if(!window._exPick||names.indexOf(window._exPick)<0)window._exPick=names[0]||null;
  var h='<h1>Progress</h1>';
  h+='<div class="card"><h2 style="margin:0 0 6px">Sessions per week</h2>'+chartWeeks()+'</div>';
  h+='<div class="card"><h2 style="margin:0 0 6px">Strength over time</h2>';
  if(names.length){
    h+='<select id="ex-pick" style="margin-bottom:8px">'+names.map(function(n){return '<option'+(n===window._exPick?' selected':'')+'>'+esc(n)+'</option>';}).join('')+'</select>';
    h+='<div id="ex-chart">'+chartLine(exSeries(window._exPick))+'</div>';
    h+='<button class="sm ghost" style="margin-top:4px" data-act="exhist:'+encodeURIComponent(window._exPick)+'">Full history →</button>';
  } else h+='<div class="mut">Once you log sets with weights, your strength curves appear here.</div>';
  h+='</div>';
  h+=sect('tshare','Trainer check-in','<div class="mut" style="margin-bottom:8px">A clean summary of your last 7 days — sessions, sets and weights, and anything that hurt — ready to send your trainer. Nothing else is included.</div><button class="sm sec" data-act="trainershare">Share with my trainer</button>');
  h+='<div class="card"><h2 style="margin:0 0 6px">Your week, in review</h2>';
  if(S.weekly)h+='<div style="white-space:pre-wrap">'+esc(S.weekly.text)+'</div><div class="mut" style="margin-top:6px">'+esc(S.weekly.date)+'</div>';
  else h+='<div class="mut">Every Sunday your coach writes a short look-back at your week.</div>';
  h+='<button class="sm sec" style="margin-top:8px" data-act="weeklygen">'+(S.weekly?'Refresh':'Write it now')+'</button></div>';
  var jInner='<div class="mut" style="margin-bottom:8px">${JOURNAL_AI ? 'Your AI coach reads recent entries (they are sent to the Anthropic API) and paces you accordingly — it never quotes them back.' : 'Just for you. It is stored on your server and is not sent to the AI.'}</div>';
  jInner+='<textarea id="j-in" rows="2" placeholder="How are you, really? (optional)"></textarea><button class="sm sec" style="margin-top:8px" data-act="jadd">Save entry</button>';
  (S.journal||[]).forEach(function(j){jInner+='<div style="border-top:1px dashed var(--line);margin-top:10px;padding-top:8px"><span class="mut">'+esc(j.date)+'</span><div style="white-space:pre-wrap">'+esc(j.text)+'</div></div>';});
  h+=sect('journal','Journal 🔒'+((S.journal||[]).length?' <span class="mut">('+(S.journal||[]).length+')</span>':''),jInner);
  if(window._pdraft){window._open=window._open||{};window._open.photos=true;} // keep the album open mid-add
  h+='<input id="photo-file" type="file" accept="image/*" class="hidden">';
  var pInner='<div class="mut" style="margin-bottom:8px">An optional private photo timeline: progress shots, gym selfies, anything you like. Stored on your server and never shown to the AI.</div>';
  if(window._pdraft){
    pInner+='<img src="data:image/jpeg;base64,'+window._pdraft.data+'" style="max-width:100%;border-radius:14px;margin-bottom:8px">';
    pInner+='<input id="p-cap" placeholder="A caption, if you like (optional)" style="margin-bottom:8px">';
    pInner+='<div class="row"><button class="sm" data-act="photosave">Add to timeline</button><button class="sm ghost" data-act="photocancel">Cancel</button></div>';
  } else {
    pInner+='<button class="sm sec" data-act="photoadd">+ Add a photo</button>';
  }
  if((S.photos||[]).length){
    var lastMonth='';
    S.photos.forEach(function(p){
      var mo=new Date(p.date+'T12:00:00').toLocaleDateString(undefined,{month:'long',year:'numeric'});
      if(mo!==lastMonth){pInner+='<div class="mut" style="margin:12px 0 6px;font-weight:600">'+esc(mo)+'</div>';lastMonth=mo;}
      pInner+='<div class="row" style="margin-bottom:8px;align-items:flex-start">';
      pInner+='<img src="'+B+'/photo/'+p.id+'" data-act="photoview:'+p.id+'" style="width:86px;height:86px;object-fit:cover;border-radius:12px;cursor:pointer;flex-shrink:0">';
      pInner+='<div class="grow" style="padding-top:4px"><div class="mut">'+esc(p.date)+'</div>'+(p.note?'<div>'+esc(p.note)+'</div>':'')+'</div></div>';
    });
  }
  h+=sect('photos','Progress photos 📸'+((S.photos||[]).length?' <span class="mut">('+(S.photos||[]).length+')</span>':''),pInner);
  var hist=(S.sessions||[]).slice(0,5);
  if(hist.length){h+='<h2>History</h2>';hist.forEach(function(s){
    h+='<div class="card"><b>'+esc(s.title)+'</b> <span class="mut">'+esc(s.date)+' · '+(s.entries||[]).length+' sets'+(s.durationMin?' · '+s.durationMin+' min':'')+(s.feel?' · '+['😩','😕','🙂','😄','🔥'][s.feel-1]:'')+'</span>';
    if(s.reaction)h+='<div class="mut" style="margin-top:6px">🧠 '+esc(s.reaction)+'</div>';
    h+='</div>';});}
  if(window._photoView){
    var pv=(S.photos||[]).find(function(x){return x.id===window._photoView;});
    if(pv){
      h+='<div style="position:fixed;inset:0;background:rgba(30,20,25,.92);z-index:60;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:18px" data-act="photoclose">';
      h+='<img src="'+B+'/photo/'+pv.id+'" style="max-width:100%;max-height:70vh;border-radius:16px">';
      h+='<div style="color:#fff;margin:10px 0 4px">'+esc(pv.date)+(pv.note?' — '+esc(pv.note):'')+'</div>';
      h+='<div class="row" style="margin-top:8px"><button class="sm sec" data-act="photoclose">Close</button><button class="sm ghost" style="color:#f2b8c6" data-act="photodel:'+pv.id+'">Delete</button></div></div>';
    }
  }
  el('main').innerHTML=h;
  var pf=el('photo-file');
  if(pf)pf.onchange=function(){
    if(!(pf.files&&pf.files[0]))return;
    shrinkImage(pf.files[0],1200).then(function(d){window._pdraft={data:d};render();}).catch(function(){alert('Could not read that photo — try another.');});
  };
  var pk=el('ex-pick');
  if(pk)pk.addEventListener('change',function(){window._exPick=pk.value;el('ex-chart').innerHTML=chartLine(exSeries(pk.value));});
}

// ---------- Coach chat ----------
function renderCoach(){
  var h='<h1>Coach</h1><div id="thread">';
  (S.chat||[]).forEach(function(m){h+='<div class="bubble '+(m.role==='you'?'you':'coach')+'">'+esc(m.text)+'</div>';});
  if(!(S.chat||[]).length)h+='<div class="card mut">Ask anything — form checks, how to combine your workouts, whether to push or rest today. Your coach knows your training and recovery.</div>';
  h+='</div><div class="row" style="position:sticky;bottom:calc(92px + env(safe-area-inset-bottom));background:var(--bg);padding:8px 0"><input id="chat-in" class="grow" placeholder="Message your coach…"><button data-act="send">Send</button></div>';
  el('main').innerHTML=h;
  var inp=el('chat-in');
  if(inp)inp.addEventListener('keydown',function(e){if(e.key==='Enter')doSend();});
  window.scrollTo(0,document.body.scrollHeight);
}
function doSend(){
  var inp=el('chat-in');var t=(inp.value||'').trim();if(!t||_busy)return;_busy=true;
  S.chat.push({role:'you',text:t});inp.value='';renderCoach();
  S.chat.push({role:'coach',text:'…'});renderCoach();
  api('/api/chat',{method:'POST',body:JSON.stringify({text:t})}).then(function(r){return r.json();}).then(function(j){
    _busy=false;S.chat.pop();S.chat.push({role:'coach',text:j.reply||'(no reply)'});renderCoach();
    // the coach may have changed reminders/plan/etc — quietly refresh state so other tabs are current
    if(j.acted)api('/api/state').then(function(r2){return r2.json();}).then(function(d){if(d&&!d.error){var ch=S.chat;S=d;S.chat=ch;if(cur==='coach')renderCoach();else render();}}).catch(function(){});
  }).catch(function(){_busy=false;S.chat.pop();renderCoach();});
}

// ---------- Player ----------
function findW(id){return S.library.find(function(x){return x.id===id;})||(S.gentleLib||[]).find(function(x){return x.id===id;});}
// narrator: reads the trainer's cues aloud when an exercise comes up (client-side TTS, free/offline)
function voiceOn(){return localStorage.sc_voice!=='off';}
function nrRate(){var r=parseFloat(localStorage.sc_rate);return (r>=0.5&&r<=1.2)?r:0.85;}
// their saved pick, else an enhanced/premium English voice, else the device default
function pickVoice(){
  try{
    var vs=speechSynthesis.getVoices().filter(function(v){return (v.lang||'').slice(0,2)==='en';});
    if(!vs.length)return null;
    var saved=localStorage.sc_voiceName;
    if(saved){var m=vs.find(function(v){return v.name===saved;});if(m)return m;}
    var isEnh=function(v){return /enhanced|premium|natural/i.test(v.name);};
    return vs.find(isEnh) || vs.find(function(v){return v.default;}) || vs[0];
  }catch(x){return null;}
}
function speakText(t){
  try{
    speechSynthesis.cancel();
    var u=new SpeechSynthesisUtterance(t);
    u.rate=nrRate();u.pitch=1;
    var v=pickVoice();if(v)u.voice=v;
    speechSynthesis.speak(u);
  }catch(x){}
}
// Warm, unhurried script. Extra commas/periods are deliberate — they become pauses,
// which is most of what makes a synthetic voice sound calm rather than clipped.
var NR_OPEN=['Next up,','Now,','When you’re ready,','Coming up,'];
function speakEx(e,force){
  if(!e||!('speechSynthesis' in window))return;
  if(!force&&(!voiceOn()||!e.formNotes))return;
  var reps=String(e.reps||'').replace('/side',' per side');
  if(/[0-9]s$/.test(reps))reps=reps.slice(0,-1)+' seconds';
  var open=(P&&P.ex===0&&!force)?'Let’s begin.':NR_OPEN[(P?P.ex:0)%NR_OPEN.length];
  var t=open+' '+e.name+'. '+e.sets+(e.sets>1?' sets':' set')+' of '+reps+'. ';
  if(e.weightNote)t+=e.weightNote+'. ';
  if(e.formNotes)t+='. '+e.formNotes+' ';
  t+='. Take your time.';
  speakText(t);
}
if('speechSynthesis' in window){try{speechSynthesis.onvoiceschanged=function(){if(cur==='settings')render();};}catch(x){}}
function ytLink(name){
  var n=String(name||'').replace(new RegExp('^[A-Za-z][0-9]+[ ).-] *'),''); // drop superset prefix (A1 etc.)
  return 'https://www.youtube.com/results?search_query='+encodeURIComponent(n+' exercise proper form');
}
// Start always goes through the session builder so they can tune today's run first.
function startWorkout(id){var w=findW(id);if(!w)return;_bldBack=cur;openBuilderFor(w);}
function beginSession(sess){
  P={w:sess,ex:0,log:{},startTs:Date.now(),restEnd:null,done:false,feel:null,spokeEx:-1};
  saveActive();
  try{navigator.wakeLock&&navigator.wakeLock.request('screen').then(function(l){_wl=l;});}catch(e){}
  el('player').classList.remove('hidden');renderPlayer();
}
// survive a locked phone / evicted tab mid-workout
function saveActive(){try{if(P&&!P.done)localStorage.sc_active=JSON.stringify({w:P.w,ex:P.ex,log:P.log,startTs:P.startTs});}catch(e){}}
function clearActive(){try{localStorage.removeItem('sc_active');}catch(e){}}
function activeSession(){
  try{var a=JSON.parse(localStorage.sc_active||'null');
    if(!a||!a.w||!a.startTs||Date.now()-a.startTs>4*3600000){clearActive();return null;}
    return a;}catch(e){return null;}
}
function resumeActive(){
  var a=activeSession();if(!a)return;
  P={w:a.w,ex:a.ex||0,log:a.log||{},startTs:a.startTs,restEnd:null,done:false,feel:null,spokeEx:a.ex||0};
  try{navigator.wakeLock&&navigator.wakeLock.request('screen').then(function(l){_wl=l;});}catch(e){}
  el('player').classList.remove('hidden');renderPlayer();
}
function closePlayer(){P=null;clearActive();el('player').classList.add('hidden');try{_wl&&_wl.release();_wl=null;}catch(e){}try{speechSynthesis.cancel();}catch(e){}}
function fmtMS(ms){var s=Math.max(0,Math.floor(ms/1000));return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');}
function renderPlayer(){
  if(!P)return;
  var w=P.w;
  if(P.done){
    var h='<h1 style="margin-top:20px">Nice work 🎉</h1><div class="card"><b>'+esc(w.title)+'</b><div class="mut">'+Object.keys(P.log).reduce(function(n,k){return n+P.log[k].length;},0)+' sets · '+fmtMS(Date.now()-P.startTs)+'</div></div>';
    h+='<div class="card"><div class="mut" style="margin-bottom:8px">How did it feel?</div><div class="row">';
    for(var i=1;i<=5;i++)h+='<button class="feelbtn '+(P.feel===i?'on':'')+'" data-act="feel:'+i+'">'+['😩','😕','🙂','😄','🔥'][i-1]+'</button>';
    h+='</div><div class="mut" style="margin:12px 0 6px">Did anything hurt?</div><div class="row">';
    h+='<button class="sm '+(P.pain==null||P.pain==='no'?'sec':'ghost')+'" data-act="pain:no">All good</button>';
    h+='<button class="sm '+(P.pain==='little'?'sec':'ghost')+'" data-act="pain:little">A little</button>';
    h+='<button class="sm '+(P.pain==='yes'?'sec':'ghost')+'" data-act="pain:yes">Yes, something hurt</button>';
    h+='</div><textarea id="sess-note" rows="2" placeholder="Anything to remember? (optional)" style="margin-top:10px">'+esc(P.note||'')+'</textarea></div>';
    if(P.providerNote)h+='<div class="card" style="border-color:#e8c9b8;background:#fdf6ef">ℹ️ '+esc(P.providerNote)+'</div>';
    if(P.reaction)h+='<div class="note">🧠 '+esc(P.reaction)+'</div>';
    if(P.offline)h+='<div class="note">💾 Saved on your phone — it will sync by itself when you’re back online.</div>';
    h+=P.saved?'<button style="width:100%" data-act="donedone">Done</button>':'<button style="width:100%" data-act="savesession">Save session</button>';
    el('playerin').innerHTML=h;return;
  }
  var e=w.exercises[P.ex];
  var logged=P.log[P.ex]||[];
  var last=S.exLast[(e.name||'').toLowerCase().trim()];
  var h='<div class="row" style="margin-top:10px"><button class="ghost" data-act="quitw">✕</button><div class="grow" style="text-align:center"><b>'+esc(w.title)+'</b><div><span id="p-elapsed" class="elapsed">'+fmtMS(Date.now()-P.startTs)+'</span></div><div class="mut">exercise '+(P.ex+1)+'/'+w.exercises.length+'</div></div><button class="ghost" data-act="voicetoggle" title="Narrator on/off" style="width:38px;font-size:17px">'+(voiceOn()?'🔊':'🔇')+'</button></div>';
  if(P.restEnd){
    var left=P.restEnd-Date.now();
    if(left<=0){P.restEnd=null;try{navigator.vibrate&&navigator.vibrate([200,100,200]);}catch(x){}}
    else h+='<div class="resty"><div class="mut">Rest</div><div class="timer" id="p-rest">'+fmtMS(left)+'</div><button class="sm sec" data-act="restskip">Skip rest</button></div>';
  }
  h+='<div class="card">'+exFig(e)+'<div class="row"><div class="big grow" style="font-size:22px">'+esc(e.name)+'</div><button class="sm sec" data-act="speak" title="Read it to me" style="flex-shrink:0">🔊</button></div><div class="mut">'+e.sets+' × '+esc(e.reps)+(e.weightNote?' · '+esc(e.weightNote):'')+'</div>';
  if(e.formNotes)h+='<div class="mut" style="margin-top:6px">📝 '+esc(e.formNotes)+'</div>';
  if(last&&last.weight!=null)h+='<div class="mut" style="margin-top:6px">Last time: <b>'+last.weight+' lb</b> × '+esc(last.reps||'?')+'</div>';
  h+='<div style="margin-top:8px"><a href="'+ytLink(e.name)+'" target="_blank" rel="noopener" style="font-size:13.5px;text-decoration:none">▶ Watch form videos</a></div>';
  h+='</div>';
  logged.forEach(function(s,i){h+='<div class="setline"><b>Set '+(i+1)+'</b><div class="grow"></div>'+esc(s.reps)+' reps'+(s.weight!=null&&s.weight!==''?' · '+s.weight+' lb':'')+'</div>';});
  h+='<div class="row" style="margin-top:12px"><input id="inp-reps" type="number" inputmode="numeric" placeholder="reps" style="max-width:100px"><input id="inp-weight" type="number" inputmode="decimal" step="0.5" placeholder="weight lb" style="max-width:130px"><button class="grow" data-act="logset">Log set '+(logged.length+1)+'</button></div>';
  h+='<div class="row" style="margin-top:14px"><button class="sec grow" data-act="prevex" '+(P.ex===0?'disabled':'')+'>← Prev</button><button class="sec grow" data-act="nextex" '+(P.ex>=w.exercises.length-1?'disabled':'')+'>Next →</button></div>';
  h+='<button class="soft" style="width:100%;margin-top:14px" data-act="finishw">Finish workout</button>';
  el('playerin').innerHTML=h;
  // narrate the trainer's cues ONCE per arrival at an exercise (repeat via 🔊)
  if(P.spokeEx!==P.ex){P.spokeEx=P.ex;speakEx(e,false);}
}
// Tick: update timer text IN PLACE — a full re-render every second would wipe
// whatever is being typed into the reps/weight inputs.
setInterval(function(){
  if(!P||P.done)return;
  var t=el('p-elapsed');if(t)t.textContent=fmtMS(Date.now()-P.startTs);
  if(P.restEnd){
    var left=P.restEnd-Date.now();
    if(left<=0){P.restEnd=null;try{navigator.vibrate&&navigator.vibrate([200,100,200]);}catch(x){}renderPlayer();}
    else{var r=el('p-rest');if(r)r.textContent=fmtMS(left);}
  }
},1000);

// ---------- actions ----------
document.addEventListener('click',function(ev){
  var t=ev.target.closest('[data-act]');if(!t)return;
  var a=t.getAttribute('data-act').split(':');
  var act=a[0];
  if(act==='dologin'){
    api('/api/login',{method:'POST',body:JSON.stringify({password:el('pw').value})}).then(function(r){
      if(r.ok){boot();}else{el('loginerr').textContent='That’s not it — try again.';}
    });
  }
  else if(act==='tab'){cur=a[1];_pick=null;_sug=null;if(cur!=='edit')_draft=null;render();}
  else if(act==='gentle'){api('/api/gentle',{method:'POST'}).then(function(r){return r.json();}).then(function(j){S.gentle=j.gentle;if(j.note)S.note=j.note;render();});}
  else if(act==='oura'){location.href=B+'/api/oura/connect';}
  else if(act==='ourasync'){t.disabled=true;api('/api/sync',{method:'POST'}).then(function(){boot();});}
  else if(act==='ouradisc'){if(confirm('Disconnect Oura?'))api('/api/disconnect',{method:'POST'}).then(function(){boot();});}
  else if(act==='scan'){el('file').click();}
  else if(act==='manual'){_draft={title:'',trainerNotes:'',source:'manual',exercises:[{name:'',sets:3,reps:'10',weightNote:'',restSec:60,formNotes:''}]};cur='edit';render();}
  else if(act==='vieww'){_draft=a[1];cur='wdetail';render();}
  else if(act==='editw'){var w=S.library.find(function(x){return x.id===a[1];});_draft=JSON.parse(JSON.stringify(w));cur='edit';render();}
  else if(act==='delw'){if(confirm('Delete this workout?'))api('/api/library/delete',{method:'POST',body:JSON.stringify({id:a[1]})}).then(function(){cur='lib';boot();});}
  else if(act==='canceledit'){_draft=null;cur='lib';render();}
  else if(act==='addrow'){_draft=readEditor();_draft.exercises.push({name:'',sets:3,reps:'10',weightNote:'',restSec:60,formNotes:''});render();}
  else if(act==='delrow'){_draft=readEditor();_draft.exercises.splice(parseInt(a[1],10),1);if(!_draft.exercises.length)_draft.exercises.push({name:'',sets:3,reps:'10'});render();}
  else if(act==='savew'){
    var d=readEditor();
    api('/api/library/save',{method:'POST',body:JSON.stringify({workout:d})}).then(function(r){return r.json();}).then(function(j){
      if(j.error){alert(j.error);return;}
      _draft=null;cur='lib';boot();
    });
  }
  else if(act==='plusday'){_pick=(_pick===parseInt(a[1],10))?null:parseInt(a[1],10);_sug=null;render();}
  else if(act==='pickw'){var d2=String(a[1]);S.plan[d2]=(S.plan[d2]||[]);if(S.plan[d2].length<3)S.plan[d2].push(a[2]);_pick=null;savePlan();}
  else if(act==='rmday'){var d3=String(a[1]);S.plan[d3].splice(parseInt(a[2],10),1);savePlan();}
  else if(act==='aisug'){
    var day=parseInt(a[1],10);var focus=el('focus')?el('focus').value:'';
    t.disabled=true;t.textContent='thinking…';
    api('/api/plan/ai',{method:'POST',body:JSON.stringify({day:day,focus:focus})}).then(function(r){return r.json();}).then(function(j){
      if(j.error){alert(j.error);render();return;}
      _sug={day:day,ids:j.ids,note:j.note};_pick=null;render();
    }).catch(function(){render();});
  }
  else if(act==='sugrefine'){
    var fb=el('sug-fb')?el('sug-fb').value.trim():'';
    if(!fb){el('sug-fb')&&el('sug-fb').focus();return;}
    var day2=parseInt(a[1],10);var focus2=el('focus')?el('focus').value:'';
    t.disabled=true;t.textContent='thinking…';
    api('/api/plan/ai',{method:'POST',body:JSON.stringify({day:day2,focus:focus2,feedback:fb,prev:_sug?_sug.ids:[]})}).then(function(r){return r.json();}).then(function(j){
      if(j.error){alert(j.error);render();return;}
      _sug={day:day2,ids:j.ids,note:j.note};render();
    }).catch(function(){render();});
  }
  else if(act==='applysug'){var d4=String(_sug.day);S.plan[d4]=_sug.ids.slice(0,3);_sug=null;savePlan();}
  else if(act==='dropsug'){_sug=null;render();}
  else if(act==='start'){startWorkout(a[1]);}
  else if(act==='bldnew'){_bldBack=cur;openBuilderNew();}
  else if(act==='bldcancel'){_bld=null;cur=(_bldBack==='builder'?'today':_bldBack);render();}
  else if(act==='bldaddtoggle'){readBuilder();_bldPick=!_bldPick;render();}
  else if(act==='bldrm'){readBuilder();_bld.exercises.splice(parseInt(a[1],10),1);render();}
  else if(act==='bldmv'){
    readBuilder();var i=parseInt(a[1],10),d=parseInt(a[2],10),j=i+d;
    if(j>=0&&j<_bld.exercises.length){var t2=_bld.exercises[i];_bld.exercises[i]=_bld.exercises[j];_bld.exercises[j]=t2;}
    render();
  }
  else if(act==='bldset'){
    readBuilder();var bi=parseInt(a[1],10),dd=parseInt(a[2],10);
    var ex=_bld.exercises[bi];if(ex)ex.sets=Math.max(1,Math.min(10,(parseInt(ex.sets,10)||1)+dd));
    render();
  }
  else if(act==='bldpick'){
    readBuilder();
    var key=a.slice(1).join(':');
    var c=(S.catalog||[]).find(function(x){return x.key===key;});
    if(c&&_bld.exercises.length<25)_bld.exercises.push({name:c.name,sets:c.sets||3,reps:c.reps||'10',weightNote:c.weightNote||'',restSec:c.restSec,formNotes:c.formNotes||''});
    render();
  }
  else if(act==='bldcustom'){
    readBuilder();
    var nm=el('bld-custom')?el('bld-custom').value.trim():'';
    if(nm&&_bld.exercises.length<25)_bld.exercises.push({name:nm.slice(0,100),sets:3,reps:'10',weightNote:'',restSec:60,formNotes:''});
    render();
  }
  else if(act==='bldbegin'){
    readBuilder();
    if(!_bld.exercises.length){alert('Add at least one exercise first.');return;}
    var sess={id:_bld.id||null,title:(_bld.title||'Session').slice(0,80),exercises:_bld.exercises.map(function(e){
      return {name:String(e.name||'').slice(0,100),sets:Math.max(1,Math.min(10,parseInt(e.sets,10)||3)),reps:String(e.reps||'10').slice(0,20),weightNote:String(e.weightNote||'').slice(0,60),restSec:e.restSec!=null&&e.restSec!==''?parseInt(e.restSec,10):60,formNotes:e.formNotes||''};
    })};
    _bld=null;beginSession(sess);
  }
  else if(act==='bldsaveas'){readBuilder();_bld.mode='new';_bld.id=null;_bld.title=(_bld.title||'Session')+' (my version)';render();}
  else if(act==='bldsavenew'){
    readBuilder();
    if(!(_bld.title||'').trim()){alert('Give it a name first.');return;}
    t.disabled=true;
    api('/api/library/save',{method:'POST',body:JSON.stringify({workout:{title:_bld.title,source:'custom',exercises:_bld.exercises}})}).then(function(r){return r.json();}).then(function(j){
      if(j.error){alert(j.error);render();return;}
      _bld=null;cur='lib';boot();
    }).catch(function(){alert('Could not save — try again.');render();});
  }
  else if(act==='resume'){resumeActive();}
  else if(act==='dropactive'){clearActive();render();}
  else if(act==='opendraft'){_bldBack='today';openBuilderFor({id:null,title:S.sessionDraft.title,exercises:S.sessionDraft.exercises});}
  else if(act==='dropdraft'){api('/api/session/draft/dismiss',{method:'POST'}).then(function(){S.sessionDraft=null;render();});}
  else if(act==='quitw'){if(confirm('Leave this workout? Logged sets will be discarded.'))closePlayer();}
  else if(act==='logset'){
    var reps=el('inp-reps').value,wt=el('inp-weight').value;
    if(!reps){el('inp-reps').focus();return;}
    P.log[P.ex]=P.log[P.ex]||[];
    P.log[P.ex].push({reps:reps,weight:wt!==''?parseFloat(wt):null});
    var e2=P.w.exercises[P.ex];
    // superset flow: "A1 ..."/"A2 ..." pairs — go straight to the partner move, rest after the last one.
    // NOTE: no backslash classes here — this source passes through TWO string-literal
    // cookings (server template literal, then the browser parsing the inline script),
    // which silently eats \d -> d. [0-9] and a literal space survive both.
    var ssRe=new RegExp('^([A-Za-z])([0-9]+)[ ).-]');
    var m=ssRe.exec(e2.name||'');
    var nx=P.w.exercises[P.ex+1];
    var m2=nx?ssRe.exec(nx.name||''):null;
    if(m&&m2&&m2[1].toUpperCase()===m[1].toUpperCase()){P.ex++;P.restEnd=null;}
    else{
      if(m&&parseInt(m[2],10)>1){var back=P.ex;while(back>0){var pm=ssRe.exec(P.w.exercises[back-1].name||'');if(pm&&pm[1].toUpperCase()===m[1].toUpperCase())back--;else break;}
        var need=P.w.exercises[back].sets;if(((P.log[back]||[]).length)<need)P.ex=back;}
      P.restEnd=Date.now()+((e2.restSec||60)*1000);
    }
    saveActive();renderPlayer();
  }
  else if(act==='pain'){P.pain=a[1];renderPlayer();}
  else if(act==='energy'){var en=parseInt(a[1],10);api('/api/checkin',{method:'POST',body:JSON.stringify({energy:en})}).then(function(){S.checkinToday={energy:en};render();}).catch(function(){qpush('/api/checkin',{energy:en});S.checkinToday={energy:en};render();});}
  else if(act==='energyskip'){api('/api/checkin',{method:'POST',body:JSON.stringify({skip:true})}).then(function(){S.checkinToday={skipped:true};render();}).catch(function(){qpush('/api/checkin',{skip:true});S.checkinToday={skipped:true};render();});}
  else if(act==='jadd'){
    var jt=(el('j-in').value||'').trim();if(!jt)return;
    t.disabled=true;
    api('/api/journal/add',{method:'POST',body:JSON.stringify({text:jt})}).then(function(){boot();setTimeout(function(){cur='prog';render();},400);})
      .catch(function(){qpush('/api/journal/add',{text:jt});S.journal.unshift({date:new Date().toISOString().slice(0,10),text:jt});cur='prog';render();});
  }
  else if(act==='weeklygen'){
    t.disabled=true;t.textContent='writing…';
    api('/api/ai/weekly',{method:'POST'}).then(function(r){return r.json();}).then(function(j){S.weekly=j.weekly;render();}).catch(function(){render();});
  }
  else if(act==='pushon'){subscribePush(t);}
  else if(act==='pushtest'){t.disabled=true;api('/api/push/test',{method:'POST'}).then(function(){t.disabled=false;t.textContent='Sent ✓';});}
  else if(act==='photoadd'){el('photo-file').click();}
  else if(act==='photocancel'){window._pdraft=null;render();}
  else if(act==='photosave'){
    t.disabled=true;
    api('/api/photo/add',{method:'POST',body:JSON.stringify({data:window._pdraft.data,note:el('p-cap')?el('p-cap').value:''})}).then(function(){
      window._pdraft=null;boot();setTimeout(function(){cur='prog';render();},400);
    });
  }
  else if(act==='sect'){window._open=window._open||{};window._open[a[1]]=!window._open[a[1]];render();}
  else if(act==='adjapply'){t.disabled=true;api('/api/adjust/apply',{method:'POST'}).then(function(){boot();});}
  else if(act==='adjdismiss'){t.disabled=true;api('/api/adjust/dismiss',{method:'POST'}).then(function(){S.adjust.dismissed=true;render();});}
  else if(act==='pwskip'){localStorage.sc_pw=weekKey();render();}
  else if(act==='pwnudge'){localStorage.sc_pw=weekKey();startPlanSession(t);}
  else if(act==='psstart'){startPlanSession(t);}
  else if(act==='pssend'){
    var pin=el('ps-in');var pt=(pin.value||'').trim();if(!pt||_busy)return;_busy=true;
    S.planChat.push({role:'you',text:pt});pin.value='';renderPlanSesh();
    S.planChat.push({role:'coach',text:'…'});renderPlanSesh();
    api('/api/plan/session/chat',{method:'POST',body:JSON.stringify({text:pt})}).then(function(r){return r.json();}).then(function(j){
      _busy=false;S.planChat.pop();S.planChat.push({role:'coach',text:j.reply||'(no reply)'});S.weekDraft=j.draft;renderPlanSesh();
    }).catch(function(){_busy=false;S.planChat.pop();S.planChat.push({role:'coach',text:'(I lost connection — try that again.)'});renderPlanSesh();});
  }
  else if(act==='psapply'){
    t.disabled=true;
    api('/api/plan/session/apply',{method:'POST'}).then(function(r){return r.json();}).then(function(j){
      S.weekFocus=j.focus;S.weekDraft=null;boot();setTimeout(function(){cur='plan';render();},400);
    });
  }
  else if(act==='psdiscard'){api('/api/plan/session/discard',{method:'POST'}).then(function(){S.weekDraft=null;renderPlanSesh();});}
  else if(act==='tourstart'){_tourStep=0;el('tour').classList.remove('hidden');renderTour();}
  else if(act==='tourlater'){localStorage.sc_tour='later';render();}
  else if(act==='tnext'){_tourStep=Math.min(TOUR.length-1,_tourStep+1);renderTour();}
  else if(act==='tback'){_tourStep=Math.max(0,_tourStep-1);renderTour();}
  else if(act==='tourend'){localStorage.sc_tour='done';el('tour').classList.add('hidden');render();}
  else if(act==='trainershare'){
    var sum=trainerSummary();
    if(navigator.share){navigator.share({text:sum}).catch(function(){});}
    else if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(sum).then(function(){alert('Copied to clipboard — paste it anywhere.');});}
    else alert(sum);
  }
  else if(act==='exhist'){window._exName=decodeURIComponent(a.slice(1).join(':'));window._exBack=cur;cur='exhist';render();}
  else if(act==='exback'){cur=(window._exBack==='wdetail'&&_draft)?'wdetail':(window._exBack==='lib'?'lib':'prog');render();}
  else if(act==='loglog'){window._lpFeel=null;cur='loglog';render();}
  else if(act==='lpfeel'){
    window._lpFeel=parseInt(a[1],10);
    document.querySelectorAll('[data-act^="lpfeel:"]').forEach(function(b){b.classList.remove('on');});
    t.classList.add('on');
  }
  else if(act==='logsave'){
    var wid=el('lp-w').value;
    var ttl=wid?(findW(wid)||{}).title:(el('lp-title').value||'').trim();
    if(!ttl){el('lp-title').focus();return;}
    var lbody={workoutId:wid||null,title:ttl,entries:[],date:el('lp-date').value||S.today,
      durationMin:el('lp-min').value?parseInt(el('lp-min').value,10):null,
      feel:window._lpFeel,note:el('lp-note').value||'',source:'manual'};
    t.disabled=true;t.textContent='Saving…';
    api('/api/session/save',{method:'POST',body:JSON.stringify(lbody)}).then(function(){window._lpFeel=null;cur='today';boot();})
      .catch(function(){qpush('/api/session/save',lbody);window._lpFeel=null;cur='today';render();});
  }
  else if(act==='checkoff'){
    var cw=findW(a[1]);if(!cw)return;
    t.disabled=true;
    var cbody={workoutId:cw.id,title:cw.title,entries:[],source:'checkoff'};
    api('/api/session/save',{method:'POST',body:JSON.stringify(cbody)}).then(function(){boot();})
      .catch(function(){qpush('/api/session/save',cbody);S.sessions.unshift({date:S.today,workoutId:cw.id,title:cw.title,entries:[],source:'checkoff'});render();});
  }
  else if(act==='remdone'){
    var rid=a[1];
    S.reminderDone=S.reminderDone||{};
    if(S.reminderDone[rid])delete S.reminderDone[rid];else S.reminderDone[rid]=true;
    render();
    api('/api/reminder/done',{method:'POST',body:JSON.stringify({id:rid})}).catch(function(){qpush('/api/reminder/done',{id:rid});});
  }
  else if(act==='remsave'){
    var rl=(el('rem-label').value||'').trim();if(!rl){el('rem-label').focus();return;}
    t.disabled=true;
    api('/api/reminder/save',{method:'POST',body:JSON.stringify({label:rl,time:el('rem-time').value||null,push:el('rem-push').checked,showToday:true})}).then(function(){boot();setTimeout(function(){cur='settings';render();},400);});
  }
  else if(act==='remdel'){
    if(confirm('Remove this reminder?'))api('/api/reminder/delete',{method:'POST',body:JSON.stringify({id:a[1]})}).then(function(){boot();setTimeout(function(){cur='settings';render();},400);});
  }
  else if(act==='ourawadd'){t.disabled=true;api('/api/ouraw/add',{method:'POST',body:JSON.stringify({id:a.slice(1).join(':')})}).then(function(){boot();});}
  else if(act==='ourawdis'){t.disabled=true;api('/api/ouraw/dismiss',{method:'POST',body:JSON.stringify({id:a.slice(1).join(':')})}).then(function(){boot();});}
  else if(act==='photoview'){window._photoView=a[1];render();}
  else if(act==='photoclose'){if(ev.target===t||t.tagName==='BUTTON'){window._photoView=null;render();}}
  else if(act==='photodel'){
    if(confirm('Delete this photo? This can’t be undone.'))
      api('/api/photo/delete',{method:'POST',body:JSON.stringify({id:a[1]})}).then(function(){window._photoView=null;boot();setTimeout(function(){cur='prog';render();},400);});
  }
  else if(act==='restskip'){P.restEnd=null;renderPlayer();}
  else if(act==='speak'){speakEx(P&&P.w.exercises[P.ex],true);}
  else if(act==='nrrate'){localStorage.sc_rate=a[1];render();speakText('This is how fast I’ll speak. Nice and steady.');}
  else if(act==='nrtest'){speakText('Hi'+(S.name?' '+S.name:'')+'. Next up, bird-dog. 2 sets of 6 per side. . Move slowly, no wobble. . Take your time.');}
  else if(act==='voicetoggle2'){localStorage.sc_voice=voiceOn()?'off':'on';if(!voiceOn()){try{speechSynthesis.cancel();}catch(e){}}render();}
  else if(act==='voicetoggle'){
    localStorage.sc_voice=voiceOn()?'off':'on';
    if(!voiceOn()){try{speechSynthesis.cancel();}catch(e){}}
    renderPlayer();
  }
  else if(act==='nextex'){if(P.ex<P.w.exercises.length-1)P.ex++;P.restEnd=null;saveActive();renderPlayer();}
  else if(act==='prevex'){if(P.ex>0)P.ex--;P.restEnd=null;saveActive();renderPlayer();}
  else if(act==='finishw'){P.done=true;renderPlayer();}
  else if(act==='feel'){P.feel=parseInt(a[1],10);renderPlayer();}
  else if(act==='savesession'){
    if(P.saved)return;
    var entries=[];
    Object.keys(P.log).forEach(function(k){
      var ex=P.w.exercises[parseInt(k,10)];if(!ex)return;
      P.log[k].forEach(function(s,i){entries.push({ex:ex.name,set:i+1,reps:s.reps,weight:s.weight});});
    });
    var body={workoutId:P.w.id,title:P.w.title,entries:entries,durationMin:Math.max(1,Math.round((Date.now()-P.startTs)/60000)),feel:P.feel,pain:P.pain||null,note:el('sess-note')?el('sess-note').value:''};
    P.note=body.note;
    t.disabled=true;t.textContent='Saving…';
    api('/api/session/save',{method:'POST',body:JSON.stringify(body)}).then(function(r){return r.json();}).then(function(j){
      P.saved=true;P.reaction=j.reaction;P.providerNote=j.providerNote;clearActive();renderPlayer();
    }).catch(function(){qpush('/api/session/save',body);P.saved=true;P.offline=true;clearActive();renderPlayer();});
  }
  else if(act==='donedone'){closePlayer();boot();}
  else if(act==='send'){doSend();}
});
function savePlan(){api('/api/plan/set',{method:'POST',body:JSON.stringify({plan:S.plan})}).then(function(){render();});}
// last-7-days summary for their trainer. Deliberately EXCLUDES journal, photos and
// energy check-ins — those are theirs. NL built via charCode (no escapes in client code).
function trainerSummary(){
  var NL=String.fromCharCode(10);
  var cutoff=Date.now()-7*86400000;
  var rows=(S.sessions||[]).filter(function(s){return new Date(s.ts||s.date).getTime()>=cutoff;}).slice().reverse();
  var out=['Training summary — last 7 days',''];
  if(!rows.length)out.push('No sessions logged this week (recovery week).');
  rows.forEach(function(s){
    var head=s.date+' — '+s.title;
    if(s.durationMin)head+=' ('+s.durationMin+' min)';
    if(s.feel)head+=' — felt '+s.feel+'/5';
    if(s.pain==='yes')head+=' — SOMETHING HURT';
    else if(s.pain==='little')head+=' — slight discomfort';
    out.push(head);
    var by={},order=[];
    (s.entries||[]).forEach(function(e){if(!by[e.ex]){by[e.ex]=[];order.push(e.ex);}by[e.ex].push(e.reps+(e.weight!=null?'@'+e.weight+'lb':''));});
    order.forEach(function(k){out.push('  - '+k+': '+by[k].join(', '));});
    if(s.note)out.push('  note: '+s.note);
    out.push('');
  });
  return out.join(NL);
}
function urlB64(s){var p='='.repeat((4-s.length%4)%4);var b=(s+p).replace(/-/g,'+').replace(/_/g,'/');var r=atob(b);var a=new Uint8Array(r.length);for(var i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a;}
function subscribePush(btn){
  if(!('serviceWorker' in navigator)||!('PushManager' in window)){alert('Notifications aren’t supported in this browser.');return;}
  btn.disabled=true;btn.textContent='setting up…';
  Notification.requestPermission().then(function(perm){
    if(perm!=='granted'){btn.disabled=false;btn.textContent='Turn on notifications';return;}
    navigator.serviceWorker.ready.then(function(reg){
      return reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:urlB64(S.push.vapidPub)});
    }).then(function(sub){
      return api('/api/push/subscribe',{method:'POST',body:JSON.stringify({subscription:sub})});
    }).then(function(){boot();setTimeout(function(){cur='settings';render();},400);})
    .catch(function(e){alert('Could not turn on notifications: '+e.message);btn.disabled=false;btn.textContent='Turn on notifications';});
  });
}

el('pw')&&el('pw').addEventListener('keydown',function(e){if(e.key==='Enter')document.querySelector('[data-act=dologin]').click();});
document.addEventListener('visibilitychange',function(){if(!document.hidden&&S&&!P)boot();});
if('serviceWorker' in navigator){try{navigator.serviceWorker.register(B+'/sw.js');}catch(e){}}
boot();
</script></body></html>`;

server.listen(PORT, HOST, () => {
  console.log('strength-coach on ' + HOST + ':' + PORT + ' base=' + BASE + ' oura=' + (OURA.id ? 'cfg' : 'MISSING') + ' claude=' + (AI.claudeKey ? 'cfg' : 'MISSING'));
});
