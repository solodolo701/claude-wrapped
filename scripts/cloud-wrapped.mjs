#!/usr/bin/env node
// Claude Wrapped from Claude Code on the web (cloud) sessions.
//
// Cloud sessions leave no transcripts on your computer, so wrapped.mjs can't see them.
// This builds the same story page from a hand-collected summary of those sessions
// (titles, repos, timestamps and per-model token usage, as the session API reports them).
//
//   node cloud-wrapped.mjs --data <sessions.json> [--out <dir>] [--tz Europe/Amsterdam] [--name Alex]
//
// Slides that need data a session summary doesn't carry (hours, prompt counts, words,
// receipts, tools) are skipped rather than filled with made-up numbers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { categorize } from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i === -1 ? d : argv[i + 1]; };
const IN = JSON.parse(fs.readFileSync(arg('data'), 'utf8'));
const OUT = path.resolve(arg('out', path.dirname(arg('data'))));
const TZ = arg('tz', IN.timezone || 'UTC');
const YEAR = IN.year;

// ---- local time helpers ----
const parts = iso => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
  .formatToParts(new Date(iso)).map(p => [p.type, p.value]));
const dayOf = iso => { const p = parts(iso); return `${p.year}-${p.month}-${p.day}`; };
const hourOf = iso => Number(parts(iso).hour);
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---- pricing (same table as wrapped.mjs) ----
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function prettyModel(id) {
  const m = id.replace(/^claude-/, '').replace(/-\d{8}$/, '').match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  return m ? { family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}` } : { family: 'other', ver: 0, name: id };
}
function price(f, v) {
  switch (f) {
    case 'fable': case 'mythos': return v >= 5.2 ? [8, 40, 0.2] : v >= 5.1 ? [10, 50, 0.25] : [10, 50, 1];
    case 'opus': return v >= 5.5 ? [4, 20, 0.2] : v >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return v >= 5.5 ? [2, 10, 0.1] : v >= 5 ? [2, 10, 0.2] : [3, 15, 0.3];
    case 'haiku': return v >= 5.5 ? [0.1, 0.5, 0.01] : v >= 4.5 ? [1, 5, 0.1] : v >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03];
    default: return [3, 15, 0.3];
  }
}

// ---- aggregate ----
const modelRows = {}, projMap = {}, caseMap = {}, heat = {}, hours = Array(24).fill(0), weekdays = Array(7).fill(0), tokenDays = new Set();
let usd = 0, tIn = 0, tOut = 0, tCR = 0, tCW = 0;
for (const s of IN.sessions) {
  let sUsd = 0, sOut = 0;
  for (const [id, u] of Object.entries(s.usage)) {
    const pm = prettyModel(id); const [pi, po, pr] = price(pm.family, pm.ver);
    const cost = (u.input * pi + u.output * po + u.cacheRead * pr + u.cacheWrite * pi * 1.25) / 1e6;
    usd += cost; sUsd += cost; sOut += u.output;
    tIn += u.input; tOut += u.output; tCR += u.cacheRead; tCW += u.cacheWrite;
    const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
    r.msgs += u.output; r.tokens += u.input + u.output + u.cacheRead + u.cacheWrite; r.output += u.output; r.usd += cost;
  }
  const seenHour = new Set(); // a burst of events in one hour counts once
  for (const ts of s.activity) { const k = dayOf(ts); heat[k] = (heat[k] || 0) + 1; tokenDays.add(k);
    if (seenHour.has(k + hourOf(ts))) continue; seenHour.add(k + hourOf(ts)); hours[hourOf(ts)]++; weekdays[WD.indexOf(parts(ts).weekday)]++; }
  for (const k of s.scheduledDays || []) tokenDays.add(k);
  const p = (projMap[s.repo] ||= { name: s.repo, sessions: 0, usd: 0, output: 0, first: null, last: null });
  p.sessions++; p.usd += sUsd; p.output += sOut;
  const days = [...s.activity.map(dayOf), ...(s.scheduledDays || [])].sort(); p.first = [p.first, days[0]].filter(Boolean).sort()[0]; p.last = [p.last, days.at(-1)].filter(Boolean).sort().at(-1);
  const cat = categorize(s.title + ' ' + (s.summary || '')); (caseMap[cat] ||= { name: cat, sessions: 0, prompts: 0 }).sessions++; caseMap[cat].prompts++;
}
const outTotal = Object.values(modelRows).reduce((a, r) => a + r.output, 0) || 1;
const models = Object.values(modelRows).sort((a, b) => b.output - a.output).map(r => ({ ...r, share: r.output / outTotal, usd: Math.round(r.usd) }));
const activeDays = Object.keys(heat).sort();
let longest = 0, run = 0, prev = null, streakEnd = null;
for (const k of activeDays) { const d = new Date(k + 'T12:00:00'); run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1; if (run > longest) { longest = run; streakEnd = k; } prev = d; }
const mon = k => new Date(k + 'T12:00:00').toLocaleString('en-US', { month: 'short' });
const projects = Object.values(projMap).sort((a, b) => b.usd - a.usd)
  .map(p => ({ name: p.name, hours: 0, sessions: p.sessions, prompts: 0, sub: `${p.sessions} ${p.sessions === 1 ? 'session' : 'sessions'} · ${mon(p.first)}${mon(p.first) !== mon(p.last) ? '–' + mon(p.last) : ''}` }));
const nCases = Object.values(caseMap).reduce((a, c) => a + c.sessions, 0) || 1;
const useCases = Object.values(caseMap).sort((a, b) => b.sessions - a.sessions).map(c => ({ ...c, share: c.sessions / nCases }));

// percentile, same benchmark and fit as wrapped.mjs
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const perDay = usd / Math.max(1, tokenDays.size);
const topRaw = perDay > 0 ? (1 - phi((Math.log(perDay) - Math.log(8.33)) / 1.0)) * 100 : 100;
const topPct = [0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50].find(b => topRaw <= b) ?? null;

// clock
const peakHour = hours.indexOf(Math.max(...hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const total = hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += hours[h]; return n / total; };

const tokens = tIn + tOut + tCR + tCW;
const short = n => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
const data = {
  version: 1, year: YEAR, name: arg('name', IN.name || null) || 'You', generatedAt: new Date().toISOString(),
  sourceNote: IN.sourceNote, daysPrefix: IN.daysPrefix, skip: ['quiz', 'hours', 'words', 'receipts', 'biggest', ...(IN.skip || [])],
  coverage: { firstDay: activeDays[0], lastDay: activeDays.at(-1), codeFirstDay: activeDays[0], partial: false, files: IN.sessions.length, chat: false },
  totals: { sessions: IN.sessions.length, prompts: 0, activeHours: 0, minutes: 0, claudeHours: 0, activeDays: activeDays.length, longestStreak: longest, streakEnd,
    tokens, input: tIn, output: tOut, cacheRead: tCR, cacheWrite: tCW, projects: projects.length, codeSessions: IN.sessions.length, chats: 0 },
  chat: null,
  value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6), projects: projects.slice(0, 5), skills: [], slash: [], tools: [], mcp: [], agentTypes: [], langs: [],
  useCases: useCases.slice(0, 8),
  clock: { hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays, heat,
  biggestDay: null, longestSession: null, receipts: null, firstPrompt: IN.firstPrompt || null, entrypoints: { remote: IN.sessions.length },
  personality: IN.personality,
  cardStats: [[String(IN.sessions.length), 'cloud sessions'], [String(activeDays.length), 'days active'],
    [short(tokens), 'tokens'], topPct != null ? [`Top ${topPct}%`, 'of Claude Code users'] : [String(projects.length), 'projects']],
};
data.personality.traits = [{ label: 'Night owl', value: share(21, 4) }, { label: 'Explorer', value: Math.min(1, projects.length / 25) }, ...(data.personality.traits || [])];

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `claude-wrapped-cloud-${YEAR}.json`), JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const b64 = f => fs.readFileSync(path.join(SKILL, 'assets', f)).toString('base64');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'))
  .replaceAll('__AIS_LOGO_DARK__', 'data:image/png;base64,' + b64('ais-logo-on-dark.png'))
  .replaceAll('__AIS_LOGO_LIGHT__', 'data:image/png;base64,' + b64('ais-logo-on-light.png'));
const htmlPath = path.join(OUT, `claude-wrapped-cloud-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);
process.stderr.write(`${IN.sessions.length} sessions, ${activeDays.length} active days, ${short(tokens)} tokens, $${Math.round(usd)} at list prices ($${perDay.toFixed(2)}/day over ${tokenDays.size} days), top ${topPct}%, top model ${models[0]?.name}, peak ${fmtHour(peakHour)} (night share ${share(21, 4).toFixed(2)}, early ${share(5, 10).toFixed(2)})\n`);
console.log(htmlPath);
