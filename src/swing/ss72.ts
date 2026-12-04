/* ═══════════════════════════════════════════════════════════════════════════
   SS72 - EXTENDED SESSION LAW v1.0, for TROY V3.0. SHADOW MODE.

   Shadow mode (SS72 section 12): every rule runs on live data and logs what
   it WOULD do. No order is ever placed from this file. Arming needs TC-01N
   to pass, a UK/China night news source, 20 clean shadow nights and every
   R-item ratified.

   Sessions (ET, time-zone rules, Alpaca's holiday calendar):
     night 9 pm-4 am · pre-market 4-9:30 am · regular 9:30-4 (untouched)
     post-market 4-8 pm · rest 8-9 pm · weekend Fri 8 pm-Sun 9 pm
   Scope: only stocks whose Alpaca asset attributes include
     overnight_tradable and not overnight_halted (checked at each decision).

   What runs (all logged as "SS72 SHADOW"):
     Post-market  emergency exit: a held stock 7% or more under its 4 pm
                  close for 5 minutes -> "would sell".
     19:50        Night Plan + day review: held stocks, 4 pm anchors, each
                  stock's limit line (calm -14%, normal -16%, wild -18% by
                  20-day ATR% thirds of the universe), leverage at night
                  (must be 2x or less), fills vs TROY's open, and on Fridays
                  the R12 weekend rule (no stock held into the weekend).
     Rest 8-9 pm  watch-only: a line crossed is noted, acted on at 9 pm.
     Night        per held stock, every minute: price under its line for 3
                  minutes (Alpaca's real-time overnight quotes) AND 5 trades
                  under it (Alpaca's trades, 15 minutes delayed on the free
                  data plan) -> "would sell, limit 1% under the bid".
                  Override (R9 default): only while a market-wide warning is
                  on; a pause until 4 am, never below the hard floor (line
                  minus 5 points). Company news never overrides.
                  Spikes: +8% over the 4 pm close -> Spike Register, held.
                  Market warning: SPY or QQQ 1.5% under its 4 pm close for
                  10 minutes.
     9:25 am      Opening Read for the universe + SPY + QQQ: Asia window
                  (9 pm -> London open, 3 am in December) and London window
                  (-> 9:25), each move weighted by its volume, agreement,
                  and the hoax check against SPY and QQQ with company news
                  (Alpaca/Benzinga, U.S. only). Published to the log; no
                  sheet reads it in v1.0 (R4).

   "Today" for every sheet is the 9:30-4 regular session; the only anchor is
   the official 4 pm close (H10).
   ═══════════════════════════════════════════════════════════════════════════ */
import { log } from '../db.js'
import { STOCK_LIBRARY, sectorOf } from '../rules.js'
import { type DSeries } from './core.js'
import { api2, data2, v3On, account2, troyBook2, TAG } from './v3.js'
import { fetchLiveDaily } from './data.js'

export const SS72 = {
  line: { calm: -0.14, normal: -0.16, wild: -0.18 }, ceiling: -0.18, floorGap: 0.05,
  confirmMin: 3, confirmTrades: 5, sellUnderBid: 0.01,
  spike: 0.08, emergency: -0.07, emergencyMin: 5, warn: -0.015, warnMin: 10,
  thinFrac: 0.25, thinHistoryMin: 5, move: 0.01, flatIndex: 0.005, flat: 0.002,
  weight: { CONFIRMED: 1, 'STOCK-SPECIFIC': 1, SUSPECT: 0.25, MIXED: 0.25, 'TOO THIN': 0, FLAT: 0 } as Record<string, number>,
}
const ET = 'America/New_York', LONDON = 'Europe/London'
const P = '[SS72 SHADOW]'

/* ── clock (pure) ──────────────────────────────────────────────────────── */
function zoned(t: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(new Date(t))
  const g = (k: string) => parts.find(p => p.type === k)?.value ?? ''
  return { y: +g('year'), mo: +g('month'), d: +g('day'), h: +g('hour') % 24, mi: +g('minute'), wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')) }
}
/** UTC time of the local clock time hh:mm on dateISO in time zone tz (handles daylight-saving changes). */
export function localToUtc(dateISO: string, hh: number, mm: number, tz: string): number {
  const [y, m, d] = dateISO.split('-').map(Number), want = Date.UTC(y, m - 1, d, hh, mm)
  let t = want
  for (let k = 0; k < 3; k++) { const z = zoned(t, tz); t += want - Date.UTC(z.y, z.mo - 1, z.d, z.h, z.mi) }
  return t
}
export const etDate = (t: number) => { const z = zoned(t, ET); return `${z.y}-${String(z.mo).padStart(2, '0')}-${String(z.d).padStart(2, '0')}` }
export const etMin = (t: number) => { const z = zoned(t, ET); return z.h * 60 + z.mi }
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10)

export type Session = 'night' | 'pre' | 'regular' | 'post' | 'rest' | 'weekend' | 'closed'
/** Which SS72 session time t is in. isTradingDay: a regular-session date per Alpaca's calendar. */
export function sessionAt(t: number, isTradingDay: (iso: string) => boolean): Session {
  const d = etDate(t), m = etMin(t), today = isTradingDay(d), tomorrow = isTradingDay(addDays(d, 1))
  if (m >= 21 * 60) return tomorrow ? 'night' : 'weekend'
  if (m < 4 * 60) return today ? 'night' : 'weekend'
  if (!today) return 'weekend'
  if (m < 9 * 60 + 30) return 'pre'
  if (m < 16 * 60) return 'regular'
  if (m < 20 * 60) return 'post'
  return tomorrow ? 'rest' : 'weekend'
}
/** Trade date of time t: from 8 pm ET it is the next trading day (TRF/CAT 8 pm-8 pm day). */
export function tradeDateOf(t: number, isTradingDay: (iso: string) => boolean): string {
  let d = etDate(t)
  if (etMin(t) >= 20 * 60 || !isTradingDay(d)) { do { d = addDays(d, 1) } while (!isTradingDay(d)) }
  return d
}
/** The Opening Read windows for a trade date: Asia from 9 pm ET the evening before to London's 8:00 open; London to 9:25 ET. */
export function readWindows(trade: string, prevEvening: string) {
  return { asiaStart: localToUtc(prevEvening, 21, 0, ET), boundary: localToUtc(trade, 8, 0, LONDON), end: localToUtc(trade, 9, 25, ET) }
}

/* ── lines, states and reads (pure) ────────────────────────────────────── */
export function atrPct(s: Pick<DSeries, 'h' | 'l' | 'c'>, i: number): number {
  if (i < 21) return NaN
  let a = 0; for (let k = i - 19; k <= i; k++) a += Math.max(s.h[k] - s.l[k], Math.abs(s.h[k] - s.c[k - 1]), Math.abs(s.l[k] - s.c[k - 1]))
  return a / 20 / s.c[i]
}
/** Line depth from the stock's place among the universe's ATR% (thirds). */
export function lineFor(atrp: number, universe: number[]): { tier: 'calm' | 'normal' | 'wild'; pct: number } {
  const v = universe.filter(Number.isFinite).sort((a, b) => a - b)
  if (!Number.isFinite(atrp) || v.length < 3) return { tier: 'normal', pct: Math.max(SS72.line.normal, SS72.ceiling) }
  const t1 = v[Math.floor(v.length / 3)], t2 = v[Math.floor(2 * v.length / 3)]
  const tier = atrp < t1 ? 'calm' : atrp < t2 ? 'normal' : 'wild'
  return { tier, pct: Math.max(SS72.line[tier], SS72.ceiling) }
}

export interface LineState { sym: string; anchor: number; pct: number; tier: string; line: number; floor: number; below: number; crossedAt?: number; quoteOkAt?: number; done?: string; spiked?: boolean; pausedUntil?: number; restCross?: boolean }
export function newLine(sym: string, anchor: number, l: { tier: string; pct: number }): LineState {
  return { sym, anchor, pct: l.pct, tier: l.tier, line: anchor * (1 + l.pct), floor: anchor * (1 + l.pct - SS72.floorGap), below: 0 }
}
export type LineEvent = { kind: 'cross' | 'quote-confirmed' | 'recovered' | 'spike' | 'floor'; sym: string; px: number; note: string }
/** One minute of a held stock at night (or in the rest hour, watch-only). */
export function stepLine(st: LineState, px: number, t: number, session: Session): LineEvent[] {
  const ev: LineEvent[] = []
  if (!(px > 0) || st.done) return ev
  const chg = px / st.anchor - 1
  if (!st.spiked && chg >= SS72.spike) { st.spiked = true; ev.push({ kind: 'spike', sym: st.sym, px, note: `+${(100 * chg).toFixed(1)}% over the 4 pm close: held until 9:30 (spike law)` }) }
  if (px <= st.line) {
    if (st.below === 0) { st.crossedAt = t; ev.push({ kind: 'cross', sym: st.sym, px, note: `under its ${(100 * st.pct).toFixed(0)}% line (${st.line.toFixed(2)})${session === 'rest' ? ': rest hour, watch only, acted on at 9 pm' : ''}` }); if (session === 'rest') st.restCross = true }
    st.below++
    if (px <= st.floor && !st.done) ev.push({ kind: 'floor', sym: st.sym, px, note: `at the hard floor (${st.floor.toFixed(2)}): no override possible` })
    if (session === 'night' && st.below >= SS72.confirmMin && !st.quoteOkAt) { st.quoteOkAt = t; ev.push({ kind: 'quote-confirmed', sym: st.sym, px, note: `${st.below} minutes under the line` }) }
  } else if (st.below > 0) {
    ev.push({ kind: 'recovered', sym: st.sym, px, note: `back over the line after ${st.below} minute${st.below === 1 ? '' : 's'}` })
    st.below = 0; st.crossedAt = undefined; st.quoteOkAt = undefined
  }
  return ev
}
/** Consecutive minutes at or under a threshold; fires once when the count reaches `need`. */
export function stepCount(c: { n: number; fired?: boolean }, hit: boolean, need: number): boolean {
  c.n = hit ? c.n + 1 : 0
  if (c.n >= need && !c.fired) { c.fired = true; return true }
  return false
}

export interface ReadIn { close4: number; p3: number; p925: number; vA: number; vL: number; avgA?: number; avgL?: number; days?: number; news?: boolean }
export interface Read { asia: number; london: number; wA: number; wL: number; score: number; agreement: 'AGREE' | 'SPLIT'; direction: 'up' | 'down' | 'flat'; thin: string; verdict: string; weight: number }
export function baseRead(x: ReadIn): Read {
  const asia = x.p3 / x.close4 - 1, london = x.p925 / x.p3 - 1
  const enough = (x.days ?? 0) >= SS72.thinHistoryMin
  const thinA = enough && x.avgA! > 0 && x.vA < SS72.thinFrac * x.avgA!, thinL = enough && x.avgL! > 0 && x.vL < SS72.thinFrac * x.avgL!
  const vA = thinA ? 0 : Math.max(0, x.vA), vL = thinL ? 0 : Math.max(0, x.vL)
  const tot = vA + vL, wA = tot > 0 ? vA / tot : 0.5, wL = tot > 0 ? vL / tot : 0.5
  const score = (thinA && thinL) ? 0 : wA * (Number.isFinite(asia) ? asia : 0) + wL * (Number.isFinite(london) ? london : 0)
  const agreement = Math.sign(asia) === Math.sign(london) || Math.abs(asia) < SS72.flat || Math.abs(london) < SS72.flat ? 'AGREE' : 'SPLIT'
  const direction = score > SS72.flat ? 'up' : score < -SS72.flat ? 'down' : 'flat'
  const thin = !enough ? `no volume history yet (${x.days ?? 0} of ${SS72.thinHistoryMin} nights)` : thinA && thinL ? 'both windows thin' : thinA ? 'Asia window thin (dropped)' : thinL ? 'London window thin (dropped)' : 'ok'
  return { asia, london, wA, wL, score, agreement, direction, thin, verdict: '', weight: 0 }
}
/** The hoax check: a stock's read against SPY's and QQQ's (SS72 4.3). */
export function verdictOf(r: Read, news: boolean, spy: Read, qqq: Read): Read {
  const out = { ...r }
  const set = (v: string) => { out.verdict = v; out.weight = SS72.weight[v] }
  if (r.thin === 'both windows thin') set('TOO THIN')
  else if (Math.abs(r.score) < SS72.move) set('FLAT')
  else if (r.agreement === 'SPLIT') set('MIXED')
  else {
    const flat = Math.abs(spy.score) < SS72.flatIndex && Math.abs(qqq.score) < SS72.flatIndex
    const same = Math.sign(spy.score) === Math.sign(r.score) && Math.sign(qqq.score) === Math.sign(r.score) && !flat
    if (same) set('CONFIRMED')
    else if (news) set('STOCK-SPECIFIC')
    else set('SUSPECT')
  }
  return out
}

/* ── data (Alpaca with the V3 keys) ────────────────────────────────────── */
let CAL: { at: number; days: Set<string> } | null = null
export async function tradingDays(): Promise<(iso: string) => boolean> {
  if (!CAL || Date.now() - CAL.at > 6 * 3600000) {
    const now = Date.now(), c = await api2(`/v2/calendar?start=${etDate(now - 15 * 86400000)}&end=${etDate(now + 15 * 86400000)}`) as { date: string }[]
    CAL = { at: now, days: new Set(c.map(x => x.date)) }
  }
  const days = CAL.days; return (iso: string) => days.has(iso)
}
/** Scope law: overnight_tradable (per symbol, cached 12 hours) and not overnight_halted (whole-market list, refreshed every 10 minutes). */
const TRADABLE = new Map<string, { ok: boolean; at: number }>()
let HALTED: { at: number; set: Set<string> } | null = null
export async function scope(syms: string[], force = false) {
  const now = Date.now()
  for (const sym of syms) {
    const c = TRADABLE.get(sym); if (c && !force && now - c.at < 12 * 3600000) continue
    try { const a = await api2(`/v2/assets/${encodeURIComponent(sym)}`); TRADABLE.set(sym, { ok: (a?.attributes ?? []).includes('overnight_tradable'), at: now }) } catch { TRADABLE.set(sym, { ok: false, at: now }) }
  }
  if (force || !HALTED || now - HALTED.at > 10 * 60000) {
    try { HALTED = { at: now, set: new Set(((await api2('/v2/assets?status=active&attributes=overnight_halted')) as any[]).filter(x => (x.attributes ?? []).includes('overnight_halted')).map(x => x.symbol as string)) } } catch { HALTED = { at: now, set: HALTED?.set ?? new Set() } }
  }
  const halted = HALTED!.set
  return { inScope: (sym: string) => !!TRADABLE.get(sym)?.ok && !halted.has(sym), halted: (sym: string) => halted.has(sym), tradable: (sym: string) => !!TRADABLE.get(sym)?.ok }
}
export async function quotes(syms: string[], feed: 'overnight' | 'iex') {
  const out = new Map<string, { bid: number; ask: number; mid: number; t: number }>()
  if (!syms.length) return out
  try {
    const q = await data2(`/v2/stocks/quotes/latest?symbols=${encodeURIComponent(syms.join(','))}&feed=${feed}`)
    for (const [s, v] of Object.entries<any>(q?.quotes ?? {})) { const t = Date.parse(v.t); if (v.ap > 0 && v.bp > 0 && v.ap >= v.bp && v.ap / v.bp < 1.05 && Date.now() - t < 15 * 60000) out.set(s, { bid: v.bp, ask: v.ap, mid: (v.ap + v.bp) / 2, t }) }
  } catch { }
  return out
}
type Bar = { t: number; o: number; h: number; l: number; c: number; v: number; n: number }
/** 1-minute (or other) bars from the exchange feed (sip) and the overnight ATS feed (boats), merged per minute: volumes and trade counts added. */
export async function mergedBars(syms: string[], tf: string, startMs: number, endMs: number) {
  const out = new Map<string, Map<number, Bar>>(), got: Record<string, number> = {}
  const endCap = Math.min(endMs, Date.now() - 16 * 60000)
  if (endCap <= startMs) return { bars: out, got }
  for (const feed of ['sip', 'boats']) {
    let token = '', pages = 0; got[feed] = 0
    do {
      let j: any; try { j = await data2(`/v2/stocks/bars?symbols=${encodeURIComponent(syms.join(','))}&timeframe=${tf}&start=${new Date(startMs).toISOString()}&end=${new Date(endCap).toISOString()}&feed=${feed}&limit=10000&adjustment=raw${token ? `&page_token=${token}` : ''}`) } catch { break }
      for (const [s, arr] of Object.entries<any[]>(j?.bars ?? {})) {
        const m = out.get(s) ?? new Map<number, Bar>(); out.set(s, m)
        for (const b of arr) { const t = Date.parse(b.t), e = m.get(t); got[feed]++; if (!e) m.set(t, { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, n: b.n ?? 0 }); else { e.h = Math.max(e.h, b.h); e.l = Math.min(e.l, b.l); if (feed === 'sip') e.c = b.c; e.v += b.v; e.n += b.n ?? 0 } }
      }
      token = j?.next_page_token ?? ''
    } while (token && ++pages < 30)
  }
  return { bars: out, got }
}
/** Trades at or under a price since a time, both feeds (15 minutes delayed on the free plan). */
export async function tradesUnder(sym: string, px: number, startMs: number) {
  let n = 0
  const end = Date.now() - 16 * 60000; if (end <= startMs) return { n, lagMin: 16 }
  for (const feed of ['sip', 'boats']) {
    try { const j = await data2(`/v2/stocks/${encodeURIComponent(sym)}/trades?start=${new Date(startMs).toISOString()}&end=${new Date(end).toISOString()}&feed=${feed}&limit=10000`); n += ((j?.trades ?? []) as any[]).filter(x => x.p <= px).length } catch { }
  }
  return { n, lagMin: 16 }
}
export async function newsSince(syms: string[], startMs: number) {
  const hit = new Map<string, string>()
  let token = '', pages = 0
  do {
    let j: any; try { j = await data2(`/v1beta1/news?symbols=${encodeURIComponent(syms.join(','))}&start=${new Date(startMs).toISOString()}&limit=50&sort=desc${token ? `&page_token=${token}` : ''}`) } catch { break }
    for (const a of (j?.news ?? []) as any[]) for (const s of (a.symbols ?? []) as string[]) if (syms.includes(s) && !hit.has(s)) hit.set(s, String(a.headline ?? '').slice(0, 100))
    token = j?.next_page_token ?? ''
  } while (token && ++pages < 10)
  return hit
}

/* ── digest for the daily email (memory: since the engine last started) ─── */
const DIGEST: { at: number; kind: string; text: string }[] = []
let LAST_READ: { at: number; text: string } | null = null, LAST_TC: { at: number; text: string } | null = null, STARTED = Date.now()
function note(text: string) {
  const kind = /WOULD SELL/.test(text) ? 'sell' : /OVERRIDE/.test(text) ? 'override' : /SPIKE/.test(text) ? 'spike' : /MARKET WARNING/.test(text) ? 'warning' : /EMERGENCY/.test(text) ? 'emergency' : /HALTED/.test(text) ? 'halt' : 'other'
  if (kind === 'other') return
  DIGEST.push({ at: Date.now(), kind, text }); if (DIGEST.length > 500) DIGEST.shift()
}
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** The SS72 lines for the daily email: what shadow mode would have done in the last day. */
export function ss72EmailHtml(sinceMs: number): string {
  const d = DIGEST.filter(x => x.at >= sinceMs), n = (k: string) => d.filter(x => x.kind === k).length
  const spikes = d.filter(x => x.kind === 'spike').map(x => (x.text.match(/SPIKE(?: REGISTER)? (\S+) \+?([\d.]+)%/) ?? []).slice(1).join(' +') + '%').filter(x => x.length > 2)
  const acts = d.filter(x => x.kind === 'sell' || x.kind === 'override' || x.kind === 'emergency' || x.kind === 'halt').map(x => esc(x.text.replace(/^.*?\[SS72 SHADOW\] /, '').slice(0, 160)))
  const read = LAST_READ && LAST_READ.at >= sinceMs ? esc(LAST_READ.text) : 'none yet', tc = LAST_TC && LAST_TC.at >= sinceMs ? esc(LAST_TC.text) : 'not run yet'
  return `<div style="padding:0 28px 14px;font-size:12px;color:#666;line-height:1.55">SS72 shadow, last 24 hours (nothing traded at night): ${n('sell')} would-sell, ${n('override')} override, ${n('emergency')} emergency exit, ${n('warning')} market warning, ${spikes.length} spike${spikes.length === 1 ? '' : 's'}${spikes.length ? ` (${esc(spikes.slice(0, 6).join(', '))})` : ''}${acts.length ? `<br>${acts.slice(0, 5).join('<br>')}` : ''}<br>Opening Read: ${read}<br>TC-01N: ${tc}${STARTED > sinceMs ? '<br><span style="color:#999">(the engine restarted in this window: earlier events are in the logs)</span>' : ''}</div>`
}

/* ── the night book (memory; rebuilt after a restart) ──────────────────── */
interface Night { key: string; anchors: Map<string, number>; lines: Map<string, LineState>; held: Map<string, number>; equity: number; warn: Map<string, { n: number; fired?: boolean }>; emerg: Map<string, { n: number; fired?: boolean }>; spikes: { sym: string; at: string; chg: number; held: boolean; news?: string }[]; lastHour: number; universe: string[] }
let NIGHT: Night | null = null
const UNIVERSE = () => [...new Set(STOCK_LIBRARY.map(s => s.sym).filter(s => !['BTC-USD'].includes(s)))]
const lastTD = (iso: string, isTD: (d: string) => boolean) => { let d = iso; while (!isTD(d)) d = addDays(d, -1); return d }

/** Anchors (official 4 pm close of `day`), lines and the account, for the evening after `day`. */
async function buildNight(day: string, key: string): Promise<Night> {
  const { loadUniverse } = await import('./run.js')
  const U = await loadUniverse('3mo'), dayKey = Math.round(Date.parse(day + 'T00:00:00Z') / 86400000)
  const anchors = new Map<string, number>(), atr = new Map<string, number>()
  for (const [sym, s] of Object.entries(U.S)) { const i = s.idx.get(dayKey); if (i !== undefined && s.fc[i] > 0) { anchors.set(sym, s.fc[i]); atr.set(sym, atrPct(s, i)) } }
  const { acct, held, lastPx } = await account2()
  for (const [sym] of held) if (!anchors.has(sym) && lastPx.get(sym)) anchors.set(sym, lastPx.get(sym)!)
  const all = [...atr.values()], lines = new Map<string, LineState>()
  for (const [sym] of held) { const a = anchors.get(sym); if (a && sym !== 'BTC-USD') lines.set(sym, newLine(sym, a, lineFor(atr.get(sym) ?? NaN, all))) }
  return { key, anchors, lines, held, equity: Number(acct.equity), warn: new Map(), emerg: new Map(), spikes: [], lastHour: -1, universe: UNIVERSE() }
}

let BUSY = false, LAST_ERR = 0
/** Every minute, 4 pm-4 am: post-market emergency exits, rest-hour watch, night lines, spikes, market warning. Logs only, never throws. */
export async function ss72Tick() {
  if (!v3On() || BUSY) return
  BUSY = true
  try { await tick() } catch (e: any) { if (Date.now() - LAST_ERR > 30 * 60000) { LAST_ERR = Date.now(); await log('warn', `${TAG} ${P} tick failed (shadow only, nothing affected)`, { err: String(e?.message ?? e) }) } } finally { BUSY = false }
}
async function tick() {
  const now = Date.now(), isTD = await tradingDays(), ses = sessionAt(now, isTD)
  if (ses !== 'post' && ses !== 'rest' && ses !== 'night') return
  if (ses === 'post' && etMin(now) < 16 * 60 + 5) return                   // the 4 pm close settles first
  const anchorDay = lastTD(ses === 'night' && etMin(now) < 4 * 60 ? addDays(etDate(now), -1) : etDate(now), isTD)
  if (!NIGHT || NIGHT.key !== anchorDay) NIGHT = await buildNight(anchorDay, anchorDay)
  const N = NIGHT, sc = await scope([...N.lines.keys(), ...N.universe, 'SPY', 'QQQ'])
  const held = [...N.lines.keys()].filter(s => sc.inScope(s))
  for (const sym of N.lines.keys()) if (sc.halted(sym) && !N.warn.get('halt-' + sym)?.fired) { N.warn.set('halt-' + sym, { n: 0, fired: true }); note(`${sym} is HALTED for the night session`); await log('warn', `${TAG} ${P} ${sym} is HALTED for the night session: no order possible, would alert Titi and wait`) }
  const watch = [...new Set([...held, 'SPY', 'QQQ', ...(ses === 'night' ? N.universe.filter(s => sc.inScope(s)) : [])])]
  const q = await quotes(watch, ses === 'post' ? 'iex' : 'overnight')
  const say = (m: string, d?: unknown) => { note(m); return log('info', `${TAG} ${P} ${m}`, d) }
  if (ses === 'post') {
    for (const sym of held) {
      const st = N.lines.get(sym)!, px = q.get(sym)?.mid ?? NaN, c = N.emerg.get(sym) ?? { n: 0 }; N.emerg.set(sym, c)
      if (px > 0 && stepCount(c, px <= st.anchor * (1 + SS72.emergency), SS72.emergencyMin)) await say(`post-market EMERGENCY EXIT: would sell ${N.held.get(sym)} ${sym} with a limit 1% under the bid (${(q.get(sym)!.bid * (1 - SS72.sellUnderBid)).toFixed(2)}): ${(100 * (px / st.anchor - 1)).toFixed(1)}% under the 4 pm close for ${SS72.emergencyMin} minutes`)
    }
    return
  }
  // market warning (SPY / QQQ), night only
  let warning = false
  for (const ix of ['SPY', 'QQQ']) {
    const a = N.anchors.get(ix), px = q.get(ix)?.mid ?? NaN, c = N.warn.get(ix) ?? { n: 0 }; N.warn.set(ix, c)
    if (ses === 'night' && a && px > 0 && stepCount(c, px / a - 1 <= SS72.warn, SS72.warnMin)) await say(`MARKET WARNING: ${ix} ${(100 * (px / a - 1)).toFixed(2)}% under its 4 pm close for ${SS72.warnMin} minutes (would alert you and users; never a reason to buy)`)
    if (c.fired) warning = true
  }
  for (const sym of held) {
    const st = N.lines.get(sym)!, qq = q.get(sym), px = qq?.mid ?? NaN
    if (st.pausedUntil && now < st.pausedUntil && !(px <= st.floor)) continue
    for (const e of stepLine(st, px, now, ses)) {
      if (e.kind === 'spike') { N.spikes.push({ sym, at: new Date(now).toISOString(), chg: px / st.anchor - 1, held: true }); await say(`SPIKE ${sym} ${e.note}`) }
      else if (e.kind === 'cross' || e.kind === 'recovered') await say(`${sym} ${e.note} at ${px.toFixed(2)}`)
    }
    if (ses === 'night' && st.quoteOkAt && !st.done) {
      const tr = await tradesUnder(sym, st.line, st.crossedAt ?? now)
      if (tr.n < SS72.confirmTrades) continue
      const atFloor = px <= st.floor
      if (warning && !atFloor) { st.pausedUntil = localToUtc(addDays(anchorDay, 1), 4, 0, ET); st.done = 'override'; await say(`OVERRIDE ${sym}: under its line (${tr.n} trades, ${SS72.confirmMin}+ minutes) during a market-wide warning: would hold and re-check with the 4 am Opening Read (hard floor ${st.floor.toFixed(2)} still sells)`) }
      else { st.done = 'sell'; await say(`WOULD SELL ${N.held.get(sym)} ${sym}: limit ${(qq ? qq.bid * (1 - SS72.sellUnderBid) : px).toFixed(2)} (1% under the bid); ${(100 * (px / st.anchor - 1)).toFixed(1)}% from the 4 pm close, ${tr.n} trades under the line (trades seen ${tr.lagMin} minutes late on the free data plan)${atFloor ? ', at the hard floor' : ''}; no override (${warning ? 'hard floor' : 'no market-wide event; company news never overrides'})`) }
    }
  }
  if (ses === 'night') {
    // spikes in the universe (not held): Spike Register only
    for (const sym of N.universe) {
      if (N.lines.has(sym) || N.spikes.some(s => s.sym === sym)) continue
      const a = N.anchors.get(sym), px = q.get(sym)?.mid ?? NaN
      if (a && px > 0 && px / a - 1 >= SS72.spike) { N.spikes.push({ sym, at: new Date(now).toISOString(), chg: px / a - 1, held: false }); await say(`SPIKE REGISTER ${sym} +${(100 * (px / a - 1)).toFixed(1)}% over its 4 pm close (not held)`) }
    }
    const groups = new Set(N.spikes.map(s => sectorOf(s.sym)))
    if (groups.size >= 3 && !N.warn.get('spikes')?.fired) { N.warn.set('spikes', { n: 0, fired: true }); await say(`MARKET WARNING: spikes in ${groups.size} unrelated sectors tonight (${N.spikes.map(s => s.sym).join(', ')})`) }
    const hr = Math.floor(etMin(now) / 60)
    if (hr !== N.lastHour) {
      N.lastHour = hr
      const spy = N.anchors.get('SPY') && q.get('SPY') ? 100 * (q.get('SPY')!.mid / N.anchors.get('SPY')! - 1) : NaN, qqq = N.anchors.get('QQQ') && q.get('QQQ') ? 100 * (q.get('QQQ')!.mid / N.anchors.get('QQQ')! - 1) : NaN
      const priced = held.filter(s => q.has(s)).length
      await say(`night watch ${String(hr).padStart(2, '0')}:00: ${held.length} held stocks in scope (${priced} with a live night quote), ${[...N.lines.values()].filter(s => s.below > 0).length} under their lines, ${N.spikes.length} spikes; SPY ${spy.toFixed(2)}%, QQQ ${qqq.toFixed(2)}% vs the 4 pm close`)
    }
  }
}

/** 19:50 ET (Sunday 20:50): the Night Plan and the day review. Logs only. */
export async function ss72NightPlan() {
  if (!v3On()) return
  const now = Date.now(), isTD = await tradingDays(), d = etDate(now)
  const sun = !isTD(d), anchorDay = lastTD(d, isTD), nightTonight = isTD(addDays(d, 1)), fri = new Date(d + 'T12:00:00Z').getUTCDay() === 5
  NIGHT = await buildNight(anchorDay, anchorDay)
  const N = NIGHT, sc = await scope([...N.lines.keys()], true)
  const tb = await troyBook2(), { acct, posPx } = await account2()
  let gross = 0; for (const [s, q] of N.held) gross += Math.abs(q) * (posPx.get(s) ?? N.anchors.get(s) ?? 0)
  const lev = gross / Number(acct.equity)
  const lines = [...N.lines.values()].map(l => `${l.sym} ${l.tier} ${(100 * l.pct).toFixed(0)}% line ${l.line.toFixed(2)} (4pm ${l.anchor.toFixed(2)})${sc.inScope(l.sym) ? '' : ' OUT OF SCOPE'}`)
  let review = ''
  if (!sun) {
    try {
      const fills = await api2(`/v2/account/activities/FILL?date=${d}&direction=asc`) as any[]
      const { loadUniverse } = await import('./run.js'); const { S } = await loadUniverse('5d'), dk = Math.round(Date.parse(d + 'T00:00:00Z') / 86400000)
      const rows = fills.map(f => { const s = S[f.symbol], i = s?.idx.get(dk), open = s && i !== undefined ? s.fo[i] : NaN, slip = open > 0 ? (f.side === 'buy' ? 1 : -1) * (Number(f.price) / open - 1) : NaN; return `${f.side} ${f.qty} ${f.symbol} @ ${Number(f.price).toFixed(2)}${Number.isFinite(slip) ? ` (${(100 * slip).toFixed(2)}% vs TROY's open fill)` : ''}` })
      review = rows.length ? `today's fills: ${rows.join(', ')}` : 'no fills today'
    } catch { review = 'fills unavailable' }
  }
  await log('info', `${TAG} ${P} ${nightTonight ? `NIGHT PLAN for the night after ${anchorDay}` : `DAY REVIEW ${anchorDay} (no night session tonight)`}: ${N.held.size} positions, leverage into the night ${lev.toFixed(2)}x${lev > 2 ? ' (OVER 2x: would reduce before 8 pm)' : ' (2x or less: ok)'}; lines: ${lines.join('; ') || 'none'}${review ? ` | DAY REVIEW: ${review}` : ''}${fri ? ` | R12 (weekend, not ratified): would exit ${[...N.held.keys()].filter(s => s !== 'BTC-USD').join(', ') || 'nothing'} before Friday 8 pm` : ''} | news: Alpaca/Benzinga U.S. company news only; no UK/China source wired (override and hoax check limited) | TROY book ${tb ? 'read' : 'NOT FOUND'}`)
}

/** 9:25 ET: the Opening Read for the universe + SPY + QQQ. Logs only (no sheet reads it in v1.0). */
export async function ss72OpeningRead(opts: { dryRun?: boolean } = {}) {
  if (!v3On()) return null
  const now = Date.now(), isTD = await tradingDays(), trade = etDate(now)
  if (!isTD(trade) && !opts.dryRun) return null
  let prev = addDays(trade, -1); while (!isTD(prev)) prev = addDays(prev, -1)
  const w = readWindows(trade, addDays(trade, -1)), all = [...new Set(['SPY', 'QQQ', ...UNIVERSE()])], sc = await scope(all)
  const syms = all.filter(s => sc.inScope(s) || s === 'SPY' || s === 'QQQ')
  const { loadUniverse } = await import('./run.js'); const { S } = await loadUniverse('5d'), pk = Math.round(Date.parse(prev + 'T00:00:00Z') / 86400000)
  const night = await mergedBars(syms, '1Min', w.asiaStart, Math.min(w.end, now))
  const hist = await mergedBars(syms, '1Hour', w.asiaStart - 32 * 86400000, w.asiaStart)
  const live = await quotes(syms, 'iex')
  const news = await newsSince(syms, localToUtc(prev, 16, 0, ET))
  const reads = new Map<string, Read & { sym: string; news?: string; close4: number; p3: number; p925: number }>()
  for (const sym of syms) {
    const s = S[sym], i = s?.idx.get(pk), close4 = s && i !== undefined ? s.fc[i] : NaN
    const b = [...(night.bars.get(sym)?.values() ?? [])].sort((x, y) => x.t - y.t)
    const A = b.filter(x => x.t < w.boundary), L = b.filter(x => x.t >= w.boundary && x.t < w.end)
    const p3 = A.length ? A[A.length - 1].c : close4, p925 = live.get(sym)?.mid ?? (L.length ? L[L.length - 1].c : p3)
    const vA = A.reduce((a, x) => a + x.v, 0), vL = L.reduce((a, x) => a + x.v, 0)
    // 20-night window-volume averages from hourly bars (Asia 21:00-boundary, London boundary-9:00)
    const hb = [...(hist.bars.get(sym)?.values() ?? [])], perNight = new Map<string, { a: number; l: number }>()
    const add = (k: string, f: 'a' | 'l', v: number) => { const e = perNight.get(k) ?? { a: 0, l: 0 }; e[f] += v; perNight.set(k, e) }
    for (const x of hb) {
      const m = etMin(x.t), d0 = etDate(x.t)
      if (m >= 21 * 60) add(addDays(d0, 1), 'a', x.v)
      else if (m < 20 * 60) { const bnd = etMin(localToUtc(d0, 8, 0, LONDON)); if (m < bnd) add(d0, 'a', x.v); else if (m < 9 * 60) add(d0, 'l', x.v) }
    }
    const last20 = [...perNight.entries()].filter(([k]) => k < trade).sort().slice(-20).map(([, v]) => v)
    const avgA = last20.length ? last20.reduce((a, x) => a + x.a, 0) / last20.length : undefined, avgL = last20.length ? last20.reduce((a, x) => a + x.l, 0) / last20.length : undefined
    if (!(close4 > 0)) continue
    reads.set(sym, { sym, close4, p3, p925, news: news.get(sym), ...baseRead({ close4, p3, p925, vA, vL, avgA, avgL, days: last20.length, news: news.has(sym) }) })
  }
  const spy = reads.get('SPY'), qqq = reads.get('QQQ')
  if (!spy || !qqq) { if (!opts.dryRun) await log('warn', `${TAG} ${P} OPENING READ ${trade}: no SPY/QQQ read (night data missing)`); return { trade, reads, got: night.got } }
  for (const [sym, r] of reads) if (sym !== 'SPY' && sym !== 'QQQ') reads.set(sym, { ...r, ...verdictOf(r, !!r.news, spy, qqq) })
  const pc = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}%`
  const moved = [...reads.values()].filter(r => r.sym !== 'SPY' && r.sym !== 'QQQ' && r.verdict !== 'FLAT').sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
  const msg = `${TAG} ${P} OPENING READ ${trade}: MARKET SPY ${pc(spy.score)} (Asia ${pc(spy.asia)}, London ${pc(spy.london)}, ${spy.agreement}), QQQ ${pc(qqq.score)} (${qqq.agreement}); ${moved.length} stocks moved 1%+: ${moved.slice(0, 15).map(r => `${r.sym} ${r.direction} ${pc(r.score)} ${r.verdict} w${r.weight}`).join(', ') || 'none'}; volume history: ${spy.thin}; night bars seen sip ${night.got.sip ?? 0} / boats ${night.got.boats ?? 0}`
  if (!opts.dryRun) LAST_READ = { at: Date.now(), text: `SPY ${pc(spy.score)} (Asia ${pc(spy.asia)}, London ${pc(spy.london)}, ${spy.agreement}), QQQ ${pc(qqq.score)}; ${moved.length} stocks moved 1%+${moved.length ? `: ${moved.slice(0, 6).map(r => `${r.sym} ${pc(r.score)} ${r.verdict}`).join(', ')}` : ''}` }
  if (!opts.dryRun) await log('info', msg, { reads: [...reads.values()].map(r => ({ sym: r.sym, close4: r.close4, p3: r.p3, p925: r.p925, asia: r.asia, london: r.london, wA: r.wA, wL: r.wL, score: r.score, agreement: r.agreement, verdict: r.verdict, weight: r.weight, thin: r.thin, news: r.news })) })
  return { trade, reads, got: night.got, msg }
}

/** For the dry run: tonight's lines and scope, nothing logged. */
export async function ss72Preview() {
  const now = Date.now(), isTD = await tradingDays(), d = etDate(now)
  const anchorDay = lastTD(isTD(d) && etMin(now) < 16 * 60 + 5 ? addDays(d, -1) : d, isTD)
  const N = await buildNight(anchorDay, anchorDay), sc = await scope([...N.lines.keys(), 'SPY', 'QQQ'])
  return { session: sessionAt(now, isTD), tradeDate: tradeDateOf(now, isTD), anchorDay, equity: N.equity, anchors: { SPY: N.anchors.get('SPY'), QQQ: N.anchors.get('QQQ') }, lines: [...N.lines.values()].map(l => ({ ...l, inScope: sc.inScope(l.sym), halted: sc.halted(l.sym), tradable: sc.tradable(l.sym) })) }
}

/** TC-01N, SS72's night data integrity test (section 9). Read-only. Each check runs on its own. */
export async function tc01n(): Promise<{ name: string; ok: boolean | null; note: string }[]> {
  const res: { name: string; ok: boolean | null; note: string }[] = []
  const add = (name: string, ok: boolean | null, note: string) => { res.push({ name, ok, note }) }
  /* each check on its own: a network failure in one (e.g. Alpaca not answering) fails that check only */
  const check = async (name: string, fn: () => Promise<void>) => { try { await fn() } catch (e: any) { add(name, false, `could not run: ${String(e?.cause?.code ?? e?.message ?? e).slice(0, 120)} (network or Alpaca; rerun)`) } }
  const isTD = await tradingDays(), now = Date.now()
  let trade = etDate(now); if (etMin(now) >= 20 * 60 || !isTD(trade)) { do { trade = addDays(trade, 1) } while (!isTD(trade)) }
  let lastNight = etDate(now); if (etMin(now) < 4 * 60 + 20 || !isTD(lastNight)) { do { lastNight = addDays(lastNight, -1) } while (!isTD(lastNight)) }
  let prev = addDays(lastNight, -1); while (!isTD(prev)) prev = addDays(prev, -1)
  const W = readWindows(lastNight, addDays(lastNight, -1))

  // 1 + 2: both feeds through the night, minute by minute, including the 8-9 pm pause
  await check('night prices from the exchange feed and the ATS feed', async () => {
  const B = await mergedBars(['SPY', 'QQQ'], '1Min', W.asiaStart - 3600000, localToUtc(lastNight, 4, 0, 'America/New_York'))
  const spy = [...(B.bars.get('SPY')?.values() ?? [])]
  const perHour = new Map<number, number>(); for (const b of spy) { const h = Math.floor(etMin(b.t) / 60); perHour.set(h, (perHour.get(h) ?? 0) + 1) }
  const hours = [20, 21, 22, 23, 0, 1, 2, 3].map(h => `${String(h).padStart(2, '0')}h ${perHour.get(h) ?? 0}`).join(', ')
  const N = await mergedBars(['SPY', 'QQQ'], '1Min', W.asiaStart, localToUtc(lastNight, 4, 0, 'America/New_York'))   // 9 pm-4 am only
  const exch = (N.got.sip ?? 0) >= 60, ats = (N.got.boats ?? 0) >= 60, early = W.asiaStart < Date.parse('2026-12-07T02:00:00Z')
  add('night prices from the exchange feed and the ATS feed', exch && ats ? true : early ? null : false, `night of ${prev} -> ${lastNight}, 9 pm-4 am: exchange (sip) ${N.got.sip ?? 0} bars, overnight ATS (boats) ${N.got.boats ?? 0} bars for SPY+QQQ (60+ each needed); merged per minute, volumes added${early ? '; exchanges start their night session Sunday Dec 6, 9 pm: rerun Monday morning' : ''}`)
  const nightMinutes = [21, 22, 23, 0, 1, 2, 3].reduce((a, h) => a + (perHour.get(h) ?? 0), 0)
  add('1-minute bars build through the night, with the 8-9 pm pause', nightMinutes > 0 ? nightMinutes >= 7 * 60 * 0.5 : null, `SPY minutes with a merged bar, by ET hour: ${hours} (the 20h hour is the pause: only ATS trades expected)`)
  })

  // 3: trade date roll-over and one definition of "today"
  await check('trade date rolls over, every sheet on the same "today"', async () => {
  const at = (iso: string, h: number, m: number) => localToUtc(iso, h, m, 'America/New_York')
  const ex = [[trade, 19, 59], [trade, 20, 0], [trade, 21, 0]] as const
  const roll = ex.map(([d, h, m]) => `${d} ${h}:${String(m).padStart(2, '0')} -> ${tradeDateOf(at(d, h, m), isTD)} (${sessionAt(at(d, h, m), isTD)})`).join('; ')
  const okRoll = isTD(trade) ? tradeDateOf(at(trade, 19, 59), isTD) === trade && tradeDateOf(at(trade, 20, 0), isTD) > trade : true
  add('trade date rolls over, every sheet on the same "today"', okRoll, `${roll}. The industry trade date (TRF/CAT) rolls at 8 pm; SS72 says 9 pm (the night session): this engine uses 8 pm for trade dates and the 9:30-4 session for every "today" volume and price`)
  const y = await fetchLiveDaily('SPY', '5d'), lastBar = y?.bars[y.bars.length - 1]
  const lastBarDay = lastBar ? new Date(lastBar[0] * 86400000).toISOString().slice(0, 10) : 'none'
  let expectBar = etDate(now); if (!isTD(expectBar) || etMin(now) < 9 * 60 + 30) { do { expectBar = addDays(expectBar, -1) } while (!isTD(expectBar)) }
  add('daily bars dated by the regular session (Yahoo)', lastBarDay === expectBar, `SPY's latest Yahoo daily bar is dated ${lastBarDay}, expected ${expectBar}${lastBarDay > expectBar ? ': Yahoo now dates night trading as the next day; TROY would need a fix' : ''}`)
  })

  // 4: overnight_tradable / overnight_halted read live
  await check('overnight_tradable and overnight_halted read live', async () => {
  const sc = await scope(['SPY', 'QQQ', 'AAPL', 'IBIT'], true)
  add('overnight_tradable and overnight_halted read live', sc.tradable('SPY') || sc.tradable('AAPL'), `SPY ${sc.tradable('SPY') ? 'tradable' : 'not tradable'}${sc.halted('SPY') ? ' HALTED' : ''}, QQQ ${sc.tradable('QQQ') ? 'tradable' : 'not tradable'}, AAPL ${sc.tradable('AAPL') ? 'tradable' : 'not tradable'}, IBIT ${sc.tradable('IBIT') ? 'tradable' : 'not tradable'} (asset attributes, re-read per decision)`)
  })

  // 5: the 4 pm anchor survives the reset, and two sources agree on it
  await check('the 4 pm anchor survives the reset (and two sources agree)', async () => {
  const p1 = await ss72Preview(), p2 = await ss72Preview()
  const same = p1.anchors.SPY === p2.anchors.SPY && p1.lines.every((l: any, i: number) => l.line === p2.lines[i]?.line)
  let alp = NaN; try { const j = await data2(`/v2/stocks/bars?symbols=SPY&timeframe=1Day&start=${p1.anchorDay}&end=${p1.anchorDay}&feed=sip&adjustment=raw`); alp = j?.bars?.SPY?.[0]?.c ?? NaN } catch { }
  const gap = p1.anchors.SPY && alp > 0 ? p1.anchors.SPY / alp - 1 : NaN
  add('the 4 pm anchor survives the reset (and two sources agree)', same && Number.isFinite(gap) && Math.abs(gap) < 0.001, `rebuilt twice: ${same ? 'identical' : 'DIFFERENT'}; SPY ${p1.anchorDay} close Yahoo ${p1.anchors.SPY?.toFixed(2)} vs Alpaca ${Number.isFinite(alp) ? alp.toFixed(2) : 'n/a'} (${Number.isFinite(gap) ? (100 * gap).toFixed(3) + '%' : 'n/a'})`)
  })

  // 6: time-zone rules for the U.S. and UK clock changes
  const cases: [string, string][] = [['2026-12-08', '03:00'], ['2027-03-16', '04:00'], ['2027-03-30', '03:00'], ['2027-11-02', '04:00'], ['2027-11-09', '03:00']]
  const tz = cases.map(([d, want]) => { const m = etMin(readWindows(d, addDays(d, -1)).boundary), got = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; return { d, want, got } })
  add('time-zone rules (U.S. and UK clock changes)', tz.every(x => x.got === x.want), `London open in ET: ${tz.map(x => `${x.d} ${x.got}${x.got === x.want ? '' : ` (want ${x.want})`}`).join(', ')}`)
  return res
}
/** 4:30 am ET, Monday-Friday: TC-01N on the night that just ended, one log line. A clean night = no FAIL. */
export async function tc01nDaily() {
  if (!v3On()) return
  try {
    const r = await tc01n(), fails = r.filter(x => x.ok === false), waits = r.filter(x => x.ok === null)
    LAST_TC = { at: Date.now(), text: fails.length ? `FAIL ${fails.length} of ${r.length} (${fails.map(x => x.name).join('; ')})` : waits.length ? `not yet (${waits.length} waiting)` : `PASS ${r.length} of ${r.length}` }
    await log(fails.length ? 'warn' : 'info', `${TAG} ${P} TC-01N ${etDate(Date.now())}: ${fails.length ? `FAIL ${fails.length} of ${r.length}` : waits.length ? `NOT YET (${waits.length} waiting)` : `PASS ${r.length} of ${r.length}: a clean night`}${fails.length || waits.length ? ': ' + [...fails, ...waits].map(x => `${x.name}: ${x.note}`).join(' | ') : ''}`, { checks: r })
  } catch (e: any) { await log('warn', `${TAG} ${P} TC-01N could not run`, { err: String(e?.message ?? e) }) }
}
