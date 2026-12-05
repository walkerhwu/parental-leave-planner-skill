#!/usr/bin/env node
// Swedish parental leave optimiser (föräldrapenning, 2026 rules).
// Persists the family profile and every calculation so later sessions continue from saved data.
// Usage:
//   node plan.js show                      print saved profile + last result summary
//   node plan.js set key=value ...         update saved profile (see KEYS)
//   node plan.js run [m=8 dA=7 dB=5 eA=s eB=l] [--note "text"]
//                                          optimise with saved profile, optionally evaluate a manual plan; saves to history
//   node plan.js auto [--lock first,dub,keep,segs] [--note "text"]
//                                          also choose who is home first, 1 or 2 handovers, double days and days saved;
//                                          prints a clean plan with dates and exact day counts; saves to history
//   node plan.js history [n]               list the last n calculations (default 10)
//   node plan.js load <id>                 restore the profile used by a past calculation
//   node plan.js reset                     clear profile (history is kept)
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');

const DIR = process.env.PLP_DATA_DIR || path.join(os.homedir(), '.claude', 'parental-leave-planner');
const PROFILE = path.join(DIR, 'profile.json'), HISTORY = path.join(DIR, 'history.jsonl');

// ---- 2026 constants (update yearly from Försäkringskassan "Aktuella belopp") ----
const YEAR = 2026, PBB = 59200, CAP = 10 * PBB, LOW = 180, WPM = 52 / 12;
const STATE_TAX_MONTHLY = 55000; // approx. brytpunkt for statlig skatt, per month

const DEFAULTS = { nameA: 'Parent A', salA: null, topA: 'none', topMA: 0, nameB: 'Parent B', salB: null, topB: 'none', topMB: 0,
  months: 16, first: 'A', minMonths: 3, keep: 30, dub: 10, kom: 32.4, goal: 'cash', birth: null };
const KEYS = {
  nameA: 'name of parent A', salA: 'monthly gross salary A (kr)', topA: 'employer top-up A: none | 10 | 10+90', topMA: 'top-up months A',
  nameB: 'name of parent B', salB: 'monthly gross salary B (kr)', topB: 'employer top-up B: none | 10 | 10+90', topMB: 'top-up months B',
  months: 'months child is home before preschool (6-24)', first: 'who is home first: A | B', minMonths: 'minimum months each parent',
  keep: 'sickness-level days to save for later', dub: 'double days (dubbeldagar, 0-60)', kom: 'municipal tax %',
  goal: 'cash | total (total also values saved days)', birth: 'child birth / due date YYYY-MM-DD (optional, for calendar months)',
};

const ensure = () => fs.mkdirSync(DIR, { recursive: true });
const loadProfile = () => { try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(PROFILE, 'utf8')) }; } catch { return null; } };
const saveProfile = p => { ensure(); fs.writeFileSync(PROFILE, JSON.stringify(p, null, 2)); };
const readHistory = () => { try { return fs.readFileSync(HISTORY, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const kr = n => Math.round(n).toLocaleString('sv-SE').replace(/ /g, ' ') + ' kr';

function coerce(k, v) {
  if (!(k in KEYS)) throw new Error(`Unknown key "${k}". Valid keys:\n` + Object.entries(KEYS).map(([a, b]) => `  ${a}: ${b}`).join('\n'));
  if (['salA', 'salB', 'topMA', 'topMB', 'months', 'minMonths', 'keep', 'dub', 'kom'].includes(k)) {
    const n = Number(String(v).replace(/[\s_]/g, '').replace(',', '.')); if (!isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number`); return n;
  }
  if (k === 'topA' || k === 'topB') { if (!['none', '10', '10+90'].includes(v)) throw new Error(`${k} must be none, 10 or 10+90`); return v; }
  if (k === 'first') { const u = String(v).toUpperCase(); if (!['A', 'B'].includes(u)) throw new Error('first must be A or B'); return u; }
  if (k === 'goal') { if (!['cash', 'total'].includes(v)) throw new Error('goal must be cash or total'); return v; }
  if (k === 'birth') { if (v === '' || v === 'null') return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('birth must be YYYY-MM-DD'); return v; }
  return v;
}

// ---- calendar ----
// Date n months after an ISO date, day clamped to the month's length (31 Jan + 1 mo = 28/29 Feb).
function addMonths(isoDate, n) {
  const [y, m, d] = isoDate.split('-').map(Number), t = new Date(Date.UTC(y, m - 1 + n, 1));
  t.setUTCDate(Math.min(d, new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()));
  return t;
}
const isoDay = t => t.toISOString().slice(0, 10);
const dayBefore = t => { const x = new Date(t); x.setUTCDate(x.getUTCDate() - 1); return x; };
// Real weekdays / Saturdays / Sundays in each month after birth; null without a birth date.
function calendar(birth, L) {
  if (!birth) return null;
  const out = [];
  for (let i = 0; i < L; i++) {
    const b = addMonths(birth, i + 1); let wd = 0, sat = 0, sun = 0;
    for (const t = addMonths(birth, i); t < b; t.setUTCDate(t.getUTCDate() + 1)) { const g = t.getUTCDay(); if (g === 6) sat++; else if (g === 0) sun++; else wd++; }
    out.push({ wd, sat, sun });
  }
  return out;
}

// ---- model ----
function ctx(p, over = {}) {
  p = { ...p, ...over };
  const P = ['A', 'B'].map(s => {
    const sal = p['sal' + s] || 0;
    return { name: p['name' + s], sal, rate: Math.round(Math.min(sal * 12, CAP) * 0.97 * 0.8 / 365), top: { none: 0, '10': 1, '10+90': 2 }[p['top' + s]] || 0, topM: p['topM' + s] || 0 };
  });
  const L = Math.min(24, Math.max(6, p.months));
  return { P, L, first: p.first === 'B' ? 1 : 0, minM: p.minMonths, keep: Math.min(390, p.keep), dub: Math.min(60, p.dub), kom: p.kom / 100, goal: p.goal, birth: p.birth, cal: calendar(p.birth, L) };
}
// One handover: first parent m months, then the other parent the rest.
const twoSeg = (c, m) => [[c.first, m], [1 - c.first, c.L - m]].filter(s => s[1] > 0);
// Days/week + weekend level options per parent (5 d/wk has no weekend days).
const DE = [[5, 's'], [6, 's'], [6, 'l'], [7, 's'], [7, 'l']];
const tax = (x, work, c) => x * (c.kom - (work ? 0.05 : 0)) + 0.2 * Math.max(0, x - STATE_TAX_MONTHLY);
const net = (x, work, c) => x - tax(x, work, c);
function topUp(P) { const capM = CAP / 12; if (!P.top) return 0; let t = 0.1 * Math.min(P.sal, capM); if (P.top === 2) t += 0.9 * Math.max(0, P.sal - capM); return t; }

// plan = { segs: [[parent, months], ...], d: [daysA, daysB], e: [weekendA, weekendB] }
function sim(c, plan) {
  const who = []; plan.segs.forEach(([p, n]) => { for (let k = 0; k < n; k++) who.push(p); });
  const usedS = [0, 0], idx = [0, 0], months = [];
  let usedL = 0, unpaidWd = 0, sgiRisk = false;
  usedS[1 - who[0]] += c.dub; // double days come from the partner of whoever is home first
  const availS = p => Math.max(0, Math.min(390 - c.keep - usedS[0] - usedS[1], 300 - usedS[p]));
  const take = (p, n, pref) => {
    let s = 0, l = 0;
    const gs = () => { s = Math.min(n - l, availS(p)); usedS[p] += s; }, gl = () => { l = Math.min(n - s, Math.max(0, 90 - usedL)); usedL += l; };
    if (pref === 's') { gs(); gl(); } else { gl(); gs(); }
    return { s, l, u: n - s - l };
  };
  for (let i = 0; i < c.L; i++) {
    const p = who[i], q = 1 - p, P = c.P[p], Q = c.P[q], md = c.cal && c.cal[i]; idx[p]++;
    const d = plan.d[p];
    // With a birth date: real calendar days (6 d/wk = Saturdays, 7 d/wk = Sat + Sun). Without: weekly averages.
    const nWd = md ? (d >= 5 ? md.wd : Math.round(md.wd * d / 5)) : Math.min(d, 5) * WPM;
    const nWe = md ? (d >= 7 ? md.sat + md.sun : d === 6 ? md.sat : 0) : Math.max(0, d - 5) * WPM;
    const wd = take(p, nWd, 's'), we = take(p, nWe, plan.e[p]);
    const sD = wd.s + we.s, lD = wd.l + we.l, ben = sD * P.rate + lD * LOW;
    const top = (idx[p] <= P.topM && sD + lD > 0) ? topUp(P) : 0;
    if (wd.u > 0.5) { unpaidWd += wd.u; if (i >= 12) sgiRisk = true; }
    let dubAdj = 0; if (i === 0 && c.dub > 0) { const dd = Math.min(c.dub, 21); dubAdj = dd * Q.rate - dd * Q.sal / 21; }
    const salNet = net(Math.max(0, Q.sal + dubAdj), true, c);
    const homeNet = net(ben + top, false, c), benNet = homeNet * (ben / (ben + top || 1)), topNet = homeNet - benNet;
    months.push({ month: i + 1, home: P.name, sickDays: +sD.toFixed(1), lowDays: +lD.toFixed(1), salaryNet: Math.round(salNet), benefitNet: Math.round(benNet), topUpNet: Math.round(topNet), total: Math.round(salNet + benNet + topNet) });
  }
  const cash = months.reduce((a, m) => a + m.total, 0);
  const res = [0, 1].map(p => Math.max(0, 90 - usedS[p]));
  const leftS = 390 - usedS[0] - usedS[1], leftL = 90 - usedL;
  const free = Math.max(0, leftS - res[0] - res[1]), hi = Math.max(c.P[0].rate, c.P[1].rate);
  const leftVal = res[0] * net(c.P[0].rate, false, c) + res[1] * net(c.P[1].rate, false, c) + free * net(hi, false, c) + leftL * net(LOW, false, c);
  return { plan, months, cash, usedS, usedL, res, leftS, leftL, leftVal, unpaidWd, sgiRisk, score: c.goal === 'total' ? cash + leftVal : cash };
}
const simAllDE = (c, segs, out) => { for (const [dA, eA] of DE) for (const [dB, eB] of DE) out.push(sim(c, { segs, d: [dA, dB], e: [eA, eB] })); return out; };
function optimise(c) {
  const all = [];
  for (let m = 0; m <= c.L; m++) {
    if (m < c.minM || c.L - m < c.minM) continue;
    simAllDE(c, twoSeg(c, m), all);
  }
  return all.sort((a, b) => b.score - a.score);
}

// All period shapes: one handover (A→B) and, unless disabled, two handovers (A→B→A).
function shapes(L, minM, firsts, allow3) {
  const out = [], seen = new Set(), add = s => { const k = JSON.stringify(s); if (!seen.has(k)) { seen.add(k); out.push(s); } };
  for (const f of firsts) {
    const g = 1 - f;
    for (let m = 0; m <= L; m++) if (m >= minM && L - m >= minM) add([[f, m], [g, L - m]].filter(s => s[1] > 0));
    if (allow3) for (let a = 1; a < L; a++) for (let b = 1; a + b < L; b++) { const z = L - a - b; if (a + z >= minM && b >= minM) add([[f, a], [g, b], [f, z]]); }
  }
  return out;
}
// a better than b: higher score; on a tie (< 1 kr) prefer more days saved, more double days, fewer periods, fewer days/week,
// then the higher lowest month (smoother income).
const better = (a, b) => !b || a.score > b.score + 0.5 || (Math.abs(a.score - b.score) <= 0.5 &&
  (a.cfg.keep - b.cfg.keep || a.cfg.dub - b.cfg.dub || b.plan.segs.length - a.plan.segs.length || (b.plan.d[0] + b.plan.d[1]) - (a.plan.d[0] + a.plan.d[1]) || lowest(a) - lowest(b)) > 0);
function lowest(r) { return Math.min(...r.months.map(m => m.total)); }
// Saving days for later is only allowed when it leaves no extra weekday at home unpaid (that would also risk SGI).
const keepOk = (c, r) => !c.keep || r.unpaidWd <= sim({ ...c, keep: 0 }, r.plan).unpaidWd + 0.5;

// Searches who is home first, period shapes, days/week, weekend level, double days and days saved.
// locks: Set of 'first' | 'dub' | 'keep' | 'segs' kept at the saved profile values.
function optimiseAuto(p, locks = new Set()) {
  const base = ctx(p);
  const firsts = locks.has('first') ? [base.first] : [0, 1];
  const dubs = locks.has('dub') ? [base.dub] : [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
  const keep0 = locks.has('keep') ? base.keep : 0;
  const tag = (r, dub, keep) => (r.cfg = { dub, keep }, r);
  // Phase 1: every shape x days/week x weekend level, no double days, nothing saved (or the locked values).
  const c1 = ctx(p, { dub: locks.has('dub') ? base.dub : 0, keep: keep0 }), p1 = [];
  for (const segs of shapes(base.L, base.minM, firsts, !locks.has('segs'))) simAllDE(c1, segs, p1);
  if (!p1.length) return null;
  p1.sort((a, b) => b.score - a.score);
  const top = [], seen = new Set();
  for (const r of p1) { const k = JSON.stringify(r.plan.segs); if (!seen.has(k)) { seen.add(k); top.push(r.plan.segs); } if (top.length >= 20) break; }
  // Phase 2: the 20 best shapes x all days/week x double days.
  let best = null;
  for (const dub of dubs) {
    const c = ctx(p, { dub, keep: keep0 });
    for (const segs of top) for (const r of simAllDE(c, segs, [])) if (better(tag(r, dub, keep0), best)) best = r;
  }
  // Phase 3: the most days that can be saved for later without losing money or leaving weekdays unpaid;
  // days/week and weekend level are re-chosen for each amount (fewer weekend days may free days to save).
  if (!locks.has('keep')) {
    const ref = best.score, dub = best.cfg.dub;
    const bestAt = keep => { const c = ctx(p, { dub, keep }); let b = null;
      for (const r of simAllDE(c, best.plan.segs, [])) if (r.score >= ref - 0.5 && keepOk(c, r) && better(tag(r, dub, keep), b)) b = r; return b; };
    if (base.goal === 'cash') { // money and unpaid weekdays only get worse as more days are saved: binary search the largest free amount
      let lo = 0, hi = 390, found = null;
      while (lo < hi) { const mid = Math.ceil((lo + hi) / 2), r = bestAt(mid); if (r) { lo = mid; found = r; } else hi = mid - 1; }
      if (found && better(found, best)) best = found;
    } else for (let keep = 1; keep <= 390; keep++) { const r = bestAt(keep); if (r && better(r, best)) best = r; }
  }
  return { best, c: ctx(p, { dub: best.cfg.dub, keep: best.cfg.keep }) };
}

function planText(c, r) {
  return r.plan.segs.map(([p, x]) => { const d = r.plan.d[p], e = r.plan.e[p]; return `${c.P[p].name} ${x} mo at ${d} d/wk${d > 5 && e === 'l' ? ' (weekends at 180 kr)' : ''}`; }).join(', then ');
}
function warnings(c, r) {
  const w = [];
  r.res.forEach((x, p) => { if (x > 0.5) w.push(`${c.P[p].name} has ${Math.round(x)} reserved days unused; use them before the child turns 12 or they are lost.`); });
  if (r.sgiRisk) w.push('Paid days run out after the child turns 1: the parent at home risks losing SGI.');
  else if (r.unpaidWd > 1) w.push(`About ${Math.round(r.unpaidWd)} weekdays at home are unpaid because days run out.`);
  c.P.forEach(P => { if (P.sal * 12 > CAP && P.top !== 2) w.push(`${P.name} earns above the cap (${kr(CAP / 12)}/month); salary above it gets no föräldrapenning. Check for 90%-above-cap top-up.`); });
  if (r.leftS + r.leftL > 96) w.push(`${Math.round(r.leftS + r.leftL)} days left; only 96 can be carried past age 4, use the rest before then.`);
  return w;
}
const monthLabel = (birth, i) => { if (!birth) return null; const d = new Date(birth + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + i); return d.toISOString().slice(0, 7); };

function summary(c, r) {
  const both = net(c.P[0].sal, true, c) + net(c.P[1].sal, true, c);
  return { plan: planText(c, r), planRaw: r.plan, householdNet: Math.round(r.cash), avgMonth: Math.round(r.cash / c.L), lowestMonth: Math.min(...r.months.map(m => m.total)),
    costVsBothWorking: Math.round(both * c.L - r.cash), daysLeft: { sick: Math.round(r.leftS), low: Math.round(r.leftL) }, valueOfDaysLeft: Math.round(r.leftVal),
    sickDaysUsed: { [c.P[0].name]: Math.round(r.usedS[0]), [c.P[1].name]: Math.round(r.usedS[1]) }, reservedUnused: { [c.P[0].name]: Math.round(r.res[0]), [c.P[1].name]: Math.round(r.res[1]) },
    lowDaysUsed: Math.round(r.usedL), warnings: warnings(c, r) };
}

function report(p, c, best, manual, alts) {
  const L = [];
  const both = net(c.P[0].sal, true, c) + net(c.P[1].sal, true, c);
  L.push(`# Parental leave plan (${YEAR} rules)`);
  L.push(`Daily rate: ${c.P.map(P => `${P.name} ${kr(P.rate)}`).join(', ')}. Both working: ${kr(both)}/month net. Goal: ${c.goal === 'total' ? 'money incl. saved days' : 'money during the leave'}.`);
  const show = (title, r) => {
    const s = summary(c, r);
    L.push(`\n## ${title}\n${s.plan}`);
    L.push(`- Household net, ${c.L} months: ${kr(s.householdNet)} (avg ${kr(s.avgMonth)}/mo, lowest ${kr(s.lowestMonth)})`);
    L.push(`- Cost vs both working: ${kr(s.costVsBothWorking)}`);
    L.push(`- Days left: ${s.daysLeft.sick} sickness-level + ${s.daysLeft.low} lowest (worth about ${kr(s.valueOfDaysLeft)} net)`);
    L.push(`- Reserved days unused: ${Object.entries(s.reservedUnused).map(([n, v]) => `${n} ${v}`).join(', ')}`);
    s.warnings.forEach(w => L.push(`- ⚠ ${w}`));
  };
  show('Best plan', best);
  if (manual) { show('Your plan', manual); L.push(`\nBest plan vs your plan: ${kr(best.score - manual.score)} more.`); }
  L.push(`\n## Best plan for each split\n| Plan | Net total | Days left |\n|---|---:|---:|`);
  alts.forEach(r => L.push(`| ${planText(c, r)} | ${kr(r.cash)} | ${Math.round(r.leftS + r.leftL)} |`));
  L.push(`\n## Cost of one month at home (5 d/wk)\n| Parent | Net salary | Net at home | Lost |\n|---|---:|---:|---:|`);
  c.P.forEach(P => { const s = net(P.sal, true, c), b = net(P.rate * 5 * WPM + topUp(P), false, c), b0 = net(P.rate * 5 * WPM, false, c);
    L.push(`| ${P.name} | ${kr(s)} | ${kr(b)} | ${kr(s - b)} |`); if (P.top) L.push(`| ${P.name}, after top-up ends | | ${kr(b0)} | ${kr(s - b0)} |`); });
  const r = manual || best;
  L.push(`\n## Month by month (${manual ? 'your plan' : 'best plan'})\n| Month | Home | Sick days | Low days | Salary net | Benefit net | Top-up net | Total |\n|---|---|---:|---:|---:|---:|---:|---:|`);
  r.months.forEach((m, i) => L.push(`| ${monthLabel(c.birth, i) || m.month} | ${m.home} | ${m.sickDays} | ${m.lowDays} | ${kr(m.salaryNet)} | ${kr(m.benefitNet)} | ${kr(m.topUpNet)} | ${kr(m.total)} |`));
  L.push(`\nEstimate only: tax approximated (municipal ${p.kom}%, ~5 pts lower on salary for jobbskatteavdrag, 20% state tax above ~${kr(STATE_TAX_MONTHLY)}/mo); salary used as SGI.`);
  return L.join('\n');
}

// Periods of the plan with dates (when birth is known) and summed day counts.
function periods(c, r) {
  let start = 0;
  return r.plan.segs.map(([p, n]) => {
    const ms = r.months.slice(start, start + n), d = r.plan.d[p], e = r.plan.e[p];
    const o = { who: c.P[p].name, months: n, d, weekend: d === 5 ? 'none' : `${d === 6 ? 'Saturdays' : 'Sat + Sun'} at ${e === 'l' ? '180 kr' : 'sickness level'}`,
      sick: Math.round(ms.reduce((a, m) => a + m.sickDays, 0)), low: Math.round(ms.reduce((a, m) => a + m.lowDays, 0)),
      from: c.birth ? isoDay(addMonths(c.birth, start)) : `month ${start + 1}`, to: c.birth ? isoDay(dayBefore(addMonths(c.birth, start + n))) : `month ${start + n}` };
    start += n; return o;
  });
}

function autoReport(p, c, r, costs) {
  const L = [], s = summary(c, r), [A, B] = c.P, first = r.plan.segs[0][0];
  L.push(`# Best parental leave plan (${YEAR} rules)`);
  L.push(`**Household net over ${c.L} months: ${kr(s.householdNet)}** (avg ${kr(s.avgMonth)}/month, lowest month ${kr(s.lowestMonth)}).`);
  L.push(`Chosen: ${c.P[first].name} home first · ${r.plan.segs.length} periods · ${c.dub} double days · ${c.keep} sickness-level days saved for later.`);
  costs.forEach(x => L.push(`- ${x}`));
  L.push(`\n## Periods to apply for at Försäkringskassan\n| # | From | To | Home | Days/week | Weekend days | Sickness-level days | Lowest-level days |\n|---|---|---|---|---:|---|---:|---:|`);
  periods(c, r).forEach((x, i) => L.push(`| ${i + 1} | ${x.from} | ${x.to} | ${x.who} | ${x.d} | ${x.weekend} | ${x.sick} | ${x.low} |`));
  if (c.dub) L.push(`Plus ${c.dub} double days in month 1 (both home), taken from ${c.P[1 - first].name}'s sickness-level days.`);
  if (!c.birth) L.push(`Day counts are averages per month. Set the birth or due date (birth=YYYY-MM-DD) for exact dates and whole days.`);
  L.push(`\n## Days\n| | ${A.name} | ${B.name} | Total |\n|---|---:|---:|---:|`);
  L.push(`| Sickness-level days used | ${Math.round(r.usedS[0])} | ${Math.round(r.usedS[1])} | ${Math.round(r.usedS[0] + r.usedS[1])} of 390 |`);
  L.push(`| Reserved days unused | ${Math.round(r.res[0])} | ${Math.round(r.res[1])} | |`);
  L.push(`Lowest-level days used: ${Math.round(r.usedL)} of 90. Left after the leave: ${s.daysLeft.sick} sickness-level + ${s.daysLeft.low} lowest-level days (worth about ${kr(s.valueOfDaysLeft)} net).`);
  L.push(`\n## Money by month\n| ${c.birth ? 'Month from' : 'Month'} | Home | Household net |\n|---|---|---:|`);
  r.months.forEach((m, i) => L.push(`| ${c.birth ? isoDay(addMonths(c.birth, i)) : m.month} | ${m.home} | ${kr(m.total)} |`));
  s.warnings.forEach(w => L.push(`- ⚠ ${w}`));
  L.push(`\nEstimate only: tax approximated (municipal ${p.kom}%), salary used as SGI, public holidays not treated separately.`);
  const keepCmd = [['first', 'AB'[first]], ['dub', c.dub], ['keep', c.keep]].filter(([k, v]) => p[k] !== v).map(([k, v]) => `${k}=${v}`);
  if (keepCmd.length) L.push(`To save these settings in the profile: set ${keepCmd.join(' ')}`);
  return L.join('\n');
}

// ---- CLI ----
function parseKV(args) { const o = {}; for (const a of args) { const i = a.indexOf('='); if (i < 1) throw new Error(`Expected key=value, got "${a}"`); o[a.slice(0, i)] = a.slice(i + 1); } return o; }

function main() {
  const [cmd = 'show', ...rest] = process.argv.slice(2);
  if (cmd === 'show') {
    const p = loadProfile(); if (!p) { console.log('NO_SAVED_PROFILE\nKeys you can set:\n' + Object.entries(KEYS).map(([a, b]) => `  ${a}: ${b}`).join('\n')); return; }
    const h = readHistory(), last = h[h.length - 1];
    console.log('SAVED_PROFILE ' + PROFILE + '\n' + JSON.stringify(p, null, 2));
    const missing = ['salA', 'salB'].filter(k => p[k] == null); if (missing.length) console.log('MISSING: ' + missing.join(', '));
    if (last) console.log(`\nLAST_CALCULATION ${last.id} (${last.at})${last.note ? ' – ' + last.note : ''}\nBest: ${last.best.plan} → ${kr(last.best.householdNet)}` + (last.manual ? `\nYour plan: ${last.manual.plan} → ${kr(last.manual.householdNet)}` : '') + `\n${h.length} calculation(s) in ${HISTORY}`);
    return;
  }
  if (cmd === 'set') {
    const p = loadProfile() || { ...DEFAULTS }, kv = parseKV(rest), changed = {};
    for (const [k, v] of Object.entries(kv)) { const nv = coerce(k, v); if (p[k] !== nv) changed[k] = { from: p[k], to: nv }; p[k] = nv; }
    saveProfile(p); console.log('SAVED ' + PROFILE + '\nChanged: ' + (Object.keys(changed).length ? JSON.stringify(changed) : 'nothing')); return;
  }
  if (cmd === 'run') {
    const p = loadProfile(); if (!p) throw new Error('No saved profile. Run: set salA=... salB=... first.');
    if (p.salA == null || p.salB == null) throw new Error('Both salaries are needed: set salA=... salB=...');
    let note = null; const ni = rest.indexOf('--note'); if (ni >= 0) { note = rest[ni + 1] || null; rest.splice(ni, 2); }
    const c = ctx(p), all = optimise(c); if (!all.length) throw new Error('No plan fits. Lower minMonths.');
    const best = all[0];
    let manual = null;
    if (rest.length) {
      const kv = parseKV(rest), d = (x, def) => { const n = Number(x ?? def); if (![3, 4, 5, 6, 7].includes(n)) throw new Error('dA/dB must be 3-7'); return n; };
      const bestM = best.plan.segs[0][0] === c.first ? best.plan.segs[0][1] : 0;
      const m = Number(kv.m ?? bestM); if (!Number.isInteger(m) || m < 0 || m > c.L) throw new Error(`m must be a whole number 0-${c.L}`);
      manual = sim(c, { segs: twoSeg(c, m), d: [d(kv.dA, best.plan.d[0]), d(kv.dB, best.plan.d[1])], e: [kv.eA === 'l' ? 'l' : 's', kv.eB === 'l' ? 'l' : 's'] });
    }
    const perM = {}; all.forEach(r => { const k = JSON.stringify(r.plan.segs); if (!perM[k]) perM[k] = r; });
    const alts = Object.values(perM).sort((a, b) => b.score - a.score).slice(0, 8);
    console.log(report(p, c, best, manual, alts));
    const h = readHistory(), id = 'calc-' + String(h.length + 1).padStart(3, '0');
    ensure(); fs.appendFileSync(HISTORY, JSON.stringify({ id, at: new Date().toISOString(), note, rulesYear: YEAR, profile: p, best: summary(c, best), manual: manual ? summary(c, manual) : null, months: (manual || best).months }) + '\n');
    console.log(`\nSAVED_CALCULATION ${id} → ${HISTORY}`); return;
  }
  if (cmd === 'auto') {
    const p = loadProfile(); if (!p) throw new Error('No saved profile. Run: set salA=... salB=... first.');
    if (p.salA == null || p.salB == null) throw new Error('Both salaries are needed: set salA=... salB=...');
    let note = null, locks = new Set();
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--note') note = rest[++i] || null;
      else if (rest[i] === '--lock') for (const k of String(rest[++i] || '').split(',').filter(Boolean)) {
        if (!['first', 'dub', 'keep', 'segs'].includes(k)) throw new Error(`--lock takes first, dub, keep, segs (got "${k}")`); locks.add(k);
      } else throw new Error(`Unknown option "${rest[i]}". Use --lock first,dub,keep,segs and --note "text"`);
    }
    const res = optimiseAuto(p, locks); if (!res) throw new Error('No plan fits. Lower minMonths.');
    const { best, c } = res, first = best.plan.segs[0][0], base = ctx(p);
    // What keeping each saved setting (instead of the chosen one) would cost.
    const levers = [
      ['first', first !== base.first, `Starting with ${base.P[base.first].name} (saved) instead`],
      ['dub', c.dub !== base.dub, `Your saved ${base.dub} double days instead of ${c.dub}`],
      ['keep', c.keep !== base.keep && base.keep > c.keep, `Saving ${base.keep} days for later (saved) instead of ${c.keep}`],
      ['segs', best.plan.segs.length > 2, 'A single handover instead of two'],
    ];
    const costs = [];
    for (const [k, differs, text] of levers) {
      if (locks.has(k) || !differs) continue;
      const alt = optimiseAuto(p, new Set([...locks, k]));
      const diff = alt ? best.score - alt.best.score : null;
      if (alt && diff > 0.5) costs.push(diff < 100 ? `${text} would make practically no difference (${kr(diff)} less).` : `${text} would cost ${kr(diff)}.`);
    }
    if (c.keep > base.keep) costs.push(`${c.keep} days can be saved for later without losing any money (profile says ${base.keep}).`);
    console.log(autoReport(p, c, best, costs));
    const h = readHistory(), id = 'calc-' + String(h.length + 1).padStart(3, '0');
    ensure(); fs.appendFileSync(HISTORY, JSON.stringify({ id, at: new Date().toISOString(), note, mode: 'auto', locks: [...locks], rulesYear: YEAR, profile: p,
      settings: { first: 'AB'[first], dub: c.dub, keep: c.keep, periods: periods(c, best) }, best: summary(c, best), manual: null, months: best.months }) + '\n');
    console.log(`\nSAVED_CALCULATION ${id} → ${HISTORY}`); return;
  }
  if (cmd === 'history') {
    const h = readHistory(), n = Number(rest[0]) || 10; if (!h.length) { console.log('NO_HISTORY'); return; }
    console.log('| id | when | mode | note | salaries | months | best plan | net |\n|---|---|---|---|---|---:|---|---:|');
    h.slice(-n).forEach(x => console.log(`| ${x.id} | ${x.at.slice(0, 16).replace('T', ' ')} | ${x.mode || 'run'} | ${x.note || ''} | ${x.profile.nameA} ${kr(x.profile.salA)}, ${x.profile.nameB} ${kr(x.profile.salB)} | ${x.profile.months} | ${x.best.plan} | ${kr(x.best.householdNet)} |`));
    return;
  }
  if (cmd === 'load') {
    const x = readHistory().find(e => e.id === rest[0]); if (!x) throw new Error('No calculation with id ' + rest[0]);
    saveProfile(x.profile); console.log(`RESTORED profile from ${x.id}\n` + JSON.stringify(x.profile, null, 2)); return;
  }
  if (cmd === 'reset') { try { fs.unlinkSync(PROFILE); } catch {} console.log('PROFILE_CLEARED (history kept in ' + HISTORY + ')'); return; }
  throw new Error('Unknown command ' + cmd + '. Use show | set | run | auto | history | load | reset');
}
try { main(); } catch (e) { console.error('ERROR: ' + e.message); process.exit(1); }
