#!/usr/bin/env node
// Claude Wrapped from Claude Code on the web (cloud) sessions, plus an optional claude.ai chat export.
//
// Cloud sessions leave no transcripts on your computer, so wrapped.mjs can't see them.
// This builds the same story page from a summary of those sessions (titles, repos, activity
// timestamps and per-model token usage, as the session API reports them), merged with your
// claude.ai chats when you pass the export.
//
//   node cloud-wrapped.mjs --data <sessions.json> [--chat <conversations.json|zip>] [--runs <routine_runs.json>]
//                          [--out <dir>] [--tz Europe/Amsterdam] [--name Alex]
//
// Slides that need data neither source carries are skipped rather than filled with made-up numbers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { categorize, dayKey } from './common.mjs';
import { scanChatExport } from './chat-export.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i === -1 ? d : argv[i + 1]; };
const IN = JSON.parse(fs.readFileSync(arg('data'), 'utf8'));
const OUT = path.resolve(arg('out', path.dirname(arg('data'))));
process.env.TZ = arg('tz', IN.timezone || 'UTC'); // every Date below, and the chat reader, use local time
const YEAR = IN.year;
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const short = n => n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);

// ---------- chats (the repo's own reader) ----------
let A = { hours: Array(24).fill(0), weekdays: Array(7).fill(0), days: {}, sessions: [], prompts: 0 }, chat = null, chatWall = 0;
if (arg('chat')) {
  const r = scanChatExport(arg('chat'), YEAR);
  if (!r.chat.conversations) throw new Error('No chats from ' + YEAR + ' could be read from the export.');
  A = r.agg; chat = r.chat; for (const v of r.minuteMap) chatWall += v;
}
const chatSessions = A.sessions.length;

// ---------- pricing (same table as wrapped.mjs) ----------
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

// ---------- cloud sessions ----------
const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
const modelRows = {}, projMap = {}, tokenDays = new Set();
let usd = 0, tIn = 0, tOut = 0, tCR = 0, tCW = 0;
for (const s of IN.sessions) {
  let sUsd = 0;
  for (const [id, u] of Object.entries(s.usage)) {
    const pm = prettyModel(id); const [pi, po, pr] = price(pm.family, pm.ver);
    const cost = (u.input * pi + u.output * po + u.cacheRead * pr + u.cacheWrite * pi * 1.25) / 1e6;
    usd += cost; sUsd += cost; tIn += u.input; tOut += u.output; tCR += u.cacheRead; tCW += u.cacheWrite;
    const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
    r.msgs += u.output; r.tokens += u.input + u.output + u.cacheRead + u.cacheWrite; r.output += u.output; r.usd += cost;
  }
  const seenHour = new Set(); // a burst of events in one hour counts once
  for (const ts of s.activity) {
    const d = new Date(ts), k = dayKey(d); day(k).msgs++; tokenDays.add(k);
    if (seenHour.has(k + d.getHours())) continue; seenHour.add(k + d.getHours()); A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
  }
  day(dayKey(new Date(s.activity[0]))).sessions++;
  for (const k of s.scheduledDays || []) tokenDays.add(k);
  const days = [...s.activity.map(t => dayKey(new Date(t))), ...(s.scheduledDays || [])].sort();
  const p = (projMap[s.repo] ||= { name: s.repo, sessions: 0, usd: 0, first: days[0], last: days.at(-1) });
  p.sessions++; p.usd += sUsd; if (days[0] < p.first) p.first = days[0]; if (days.at(-1) > p.last) p.last = days.at(-1);
  A.sessions.push({ project: s.repo, activeMin: null, prompts: 1, cat: categorize(s.title + ' ' + (s.summary || '')), cloud: true });
}

// scheduled runs: Claude working on its own
let claudeRunMin = 0, runs = 0;
if (arg('runs')) {
  let rr = JSON.parse(fs.readFileSync(arg('runs'), 'utf8')); rr = rr.claude_code_cloud || rr;
  for (const r of rr) { if (!r.started_at || !String(r.started_at).startsWith(String(YEAR))) continue; runs++; tokenDays.add(dayKey(new Date(r.started_at)));
    if (r.finished_at) claudeRunMin += (new Date(r.finished_at) - new Date(r.started_at)) / 60000; }
}

// ---------- stats ----------
const outTotal = Object.values(modelRows).reduce((a, r) => a + r.output, 0) || 1;
const models = Object.values(modelRows).sort((a, b) => b.output - a.output).map(r => ({ ...r, share: r.output / outTotal, usd: Math.round(r.usd) }));
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, run = 0, prev = null, streakEnd = null;
for (const k of activeDayKeys) { const d = new Date(k + 'T12:00:00'); run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1; if (run > longest) { longest = run; streakEnd = k; } prev = d; }
const mon = k => new Date(k + 'T12:00:00').toLocaleString('en-US', { month: 'short' });
const projects = Object.values(projMap).sort((a, b) => b.usd - a.usd)
  .map(p => ({ name: p.name, hours: 0, sessions: p.sessions, prompts: 0, sub: `${p.sessions} ${p.sessions === 1 ? 'session' : 'sessions'} · ${mon(p.first)}${mon(p.first) !== mon(p.last) ? '–' + mon(p.last) : ''}` }));
const caseMap = {};
for (const s of A.sessions) { const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts || 0; }
const caseTotal = A.sessions.reduce((a, s) => a + (s.prompts || 0), 0) || 1;
const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));

// percentile, same benchmark and fit as wrapped.mjs (cloud token usage only; chats carry no token counts)
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const perDay = usd / Math.max(1, tokenDays.size);
const topRaw = perDay > 0 ? (1 - phi((Math.log(perDay) - Math.log(8.33)) / 1.0)) * 100 : 100;
const topPct = [0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50].find(b => topRaw <= b) ?? null;

// ---------- personality: wrapped.mjs formula, on the data that exists ----------
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
const timed = sessionsMain.filter(s => s.activeMin != null).map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = timed.length ? timed[Math.floor(timed.length / 2)] : 0;
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length), activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = n => (caseMap[n]?.prompts || 0) / caseTotal;
const traits = {
  night: share(21, 4), early: share(5, 10), marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  variety: clamp(projects.length / 25), speed: clamp(sessionsN / activeDaysN / 8),
};
// The archetypes from wrapped.mjs whose traits these sources can measure (tool-based ones need transcripts).
const ARCH = [
  { key: 'owl', name: 'The Night Owl', colors: ['#5B2EFF', '#00E5FF'], tagline: 'Your best ideas show up after dark.', desc: 'A big share of your prompts landed after 9 PM. While everyone else slept, you and Claude were shipping.' },
  { key: 'lark', name: 'The Early Bird', colors: ['#FFB703', '#FF5D8F'], tagline: 'Coffee, then Claude.', desc: 'You get your best work done before most people open their laptops. Your mornings are where the magic happens.' },
  { key: 'marathoner', name: 'The Marathoner', colors: ['#0EAD69', '#3BCEAC'], tagline: 'You do not start a session. You move in.', desc: 'Your sessions run long and deep. Once you pick up a problem, you stay with it until it is done.' },
  { key: 'speedrunner', name: 'The Speedrunner', colors: ['#FF006E', '#3A86FF'], tagline: 'In, done, next.', desc: 'Lots of short, sharp sessions. You know exactly what you want, you ask for it, and you move on.' },
  { key: 'wordsmith', name: 'The Wordsmith', colors: ['#E63946', '#F1FAEE'], tagline: 'Your keyboard has a voice.', desc: 'Scripts, posts, emails, and outlines. Claude was your writing partner more than your coding partner.' },
  { key: 'detective', name: 'The Detective', colors: ['#2EC4B6', '#CBF3F0'], tagline: 'No bug survives you.', desc: 'You spent the year hunting down what was broken and why. Error messages do not scare you. They tell you where to look.' },
  { key: 'explorer', name: 'The Explorer', colors: ['#FB8500', '#8ECAE6'], tagline: 'A new project every time you blink.', desc: 'You bounced across more projects than most people touch in a career. Curiosity is your operating system.' },
  { key: 'diplomat', name: 'The Diplomat', colors: ['#FF8FAB', '#FFE5EC'], tagline: 'Manners, even with machines.', desc: 'You said please and thank you more than almost anyone. When the AI takes over, you are on the safe list.' },
];
const score = {
  owl: traits.night * 1.6, lark: traits.early * 1.4, marathoner: traits.marathon * 0.85,
  speedrunner: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, wordsmith: caseShare('Writing & content') * 1.8,
  detective: caseShare('Fixing bugs') * 1.8, explorer: traits.variety * 0.6, diplomat: traits.polite * 0.8,
};
const ranked = ARCH.map(a => ({ ...a, score: score[a.key] ?? 0 })).sort((a, b) => b.score - a.score);
const [persona, runnerUp] = ranked;
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [IN.builderLetter || 'B', 'S', traits.night > traits.early || meanHour >= 15 ? 'O' : 'L', medianSession >= 20 ? 'M' : 'Q'].join('');
const legend = { B: ['Builder', 'You build more than you read.'], R: ['Reader', 'You explore before you touch anything.'], S: ['Solo', 'You and Claude, one on one.'],
  O: ['Owl', 'You peak late.'], L: ['Lark', 'You peak early.'], M: ['Marathon', 'Long, deep sessions.'], Q: ['Quick', 'Short, sharp sessions.'] };

// ---------- clock ----------
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const heat = {}; for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, A.days[k].msgs);

const tokens = tIn + tOut + tCR + tCW;
const activeHours = Math.round(chatWall / 60);
const data = {
  version: 1, year: YEAR, name: arg('name', IN.name || null) || 'You', generatedAt: new Date().toISOString(),
  sourceNote: IN.sourceNote, daysPrefix: IN.daysPrefix,
  skip: chat ? [...(IN.skip || [])] : ['quiz', 'hours', 'words', 'receipts', ...(IN.skip || [])],
  coverage: { firstDay: activeDayKeys[0], lastDay: activeDayKeys.at(-1), codeFirstDay: activeDayKeys[0], partial: false, files: IN.sessions.length, chat: !!chat },
  totals: {
    sessions: IN.sessions.length + chatSessions, prompts: A.prompts || 0, replies: A.assistantTurns || 0, activeHours, minutes: Math.round(chatWall),
    claudeHours: Math.round(claudeRunMin / 60), activeDays: activeDayKeys.length, longestStreak: longest, streakEnd,
    tokens, input: tIn, output: tOut, cacheRead: tCR, cacheWrite: tCW, claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0,
    projects: projects.length, codeSessions: IN.sessions.length, chats: chat?.conversations || 0, scheduledRuns: runs,
  },
  chat,
  value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6), projects: projects.slice(0, 5), skills: [], slash: [], tools: [], mcp: [], agentTypes: [], langs: [],
  useCases: useCases.slice(0, 8),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays: A.weekdays, heat,
  biggestDay: biggest && A.days[biggest].prompts ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round(A.days[biggest].minutes / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
  longestSession: null,
  receipts: chat ? Object.fromEntries(['absolutelyRight', 'greatQuestion', 'please', 'thanks', 'sorry', 'swears', 'pushback', 'interrupts', 'allCaps', 'questions', 'wow'].map(k => [k, A[k] || 0])) : null,
  firstPrompt: A.firstPrompt ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: null } : null,
  entrypoints: { remote: IN.sessions.length, 'claude.ai': chatSessions },
  personality: { key: persona.key, name: persona.name, tagline: persona.tagline, desc: persona.desc, colors: persona.colors, runnerUp: runnerUp?.name, code,
    legend: code.split('').map(c => ({ letter: c, word: legend[c][0], line: legend[c][1] })),
    traits: [{ label: 'Early bird', value: traits.early }, { label: 'Night owl', value: traits.night }, { label: 'Polite', value: traits.polite }, { label: 'Explorer', value: traits.variety }] },
  cardStats: [[String(activeHours), 'hours in chats'], [A.prompts.toLocaleString('en-US'), 'chat prompts'], [String(activeDayKeys.length), 'days active'],
    topPct != null ? [`Top ${topPct}%`, 'of Claude Code users'] : [String(IN.sessions.length), 'cloud sessions']],
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `claude-wrapped-cloud-${YEAR}.json`), JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const b64 = f => fs.readFileSync(path.join(SKILL, 'assets', f)).toString('base64');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'))
  .replaceAll('__AIS_LOGO_DARK__', 'data:image/png;base64,' + b64('ais-logo-on-dark.png'))
  .replaceAll('__AIS_LOGO_LIGHT__', 'data:image/png;base64,' + b64('ais-logo-on-light.png'));
const htmlPath = path.join(OUT, `claude-wrapped-cloud-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);
process.stderr.write(`${data.totals.sessions} sessions+chats, ${activeDayKeys.length} days, ${A.prompts} chat prompts, ${activeHours}h in chats, ${runs} scheduled runs (${Math.round(claudeRunMin / 60)}h), ${short(tokens)} cloud tokens, $${Math.round(usd)} ($${perDay.toFixed(2)}/day over ${tokenDays.size} days), top ${topPct}%, peak ${fmtHour(peakHour)}, persona ${persona.name} (${ranked.slice(0, 4).map(a => a.key + ' ' + a.score.toFixed(2)).join(', ')}), median chat ${medianSession}min\n`);
console.log(htmlPath);
