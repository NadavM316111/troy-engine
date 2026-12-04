/* ═══════════════════════════════════════════════════════════════════════════
   TROY V3.0 - the second Alpaca paper account: TROY + SS72 (Extended Session
   Law v1.0).

   Regular session (unchanged, as SS72 requires): at 10:07 ET it copies
   TROY's book exactly like the first account does at 10:05: same targets,
   Bitcoin as IBIT, the 2x cap, market orders, whole shares.

   Outside the regular session SS72 runs (src/swing/ss72.ts). SS72 v1.0
   ships in SHADOW MODE: it watches, logs what it would have done, and places
   no orders. V3 never buys outside the regular session (SS72 night and
   post-market law).

   Reads TROY's book; never writes it. Only log lines are written.

   Railway variables (keys never in code):
     ALPACA2_KEY_ID, ALPACA2_SECRET_KEY   the TROY V3.0 paper account's keys
     ALPACA2_MIRROR_EMAIL                 whose TROY book (default: ALPACA_MIRROR_EMAIL)
     ALPACA2_BASE_URL                     default https://paper-api.alpaca.markets
     ALPACA2_LIVE=yes                     required to ever use a non-paper URL
   ═══════════════════════════════════════════════════════════════════════════ */
import { activeUsers, log } from '../db.js'
import { etDayKey } from '../quotes.js'
import { loadBook } from './db.js'
import { targetHoldings, diffOrders } from './broker.js'
import { alpacaTargets, regTGuard, BTC_FUND } from './cap.js'
import { fetchLiveDaily } from './data.js'

const KEY = process.env.ALPACA2_KEY_ID, SECRET = process.env.ALPACA2_SECRET_KEY
const BASE = (process.env.ALPACA2_BASE_URL ?? 'https://paper-api.alpaca.markets').replace(/\/$/, '')
const DATA = 'https://data.alpaca.markets'
export const MIRROR2 = (process.env.ALPACA2_MIRROR_EMAIL ?? process.env.ALPACA_MIRROR_EMAIL ?? '').trim().toLowerCase()
export const v3On = () => !!(KEY && SECRET && MIRROR2 && (/paper-api/.test(BASE) || process.env.ALPACA2_LIVE === 'yes'))
export const TAG = 'alpaca2 (TROY V3.0)'
const iso = (d: number) => new Date(d * 86400000).toISOString().slice(0, 10)

/** One Alpaca call. A read (GET) that fails on the network (no answer, timeout) is retried once after 3 s; orders never are. */
async function call(url: string, method = 'GET', body?: unknown): Promise<any> {
  for (let k = 0; ; k++) {
    let r: Response
    try { r = await fetch(url, { method, headers: { 'APCA-API-KEY-ID': KEY!, 'APCA-API-SECRET-KEY': SECRET!, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }) }
    catch (e) { if (method === 'GET' && k === 0) { await new Promise(res => setTimeout(res, 3000)); continue } throw e }
    const text = await r.text()
    if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 200)}`)
    return text ? JSON.parse(text) : null
  }
}
/** The V3 account's trading API and Alpaca's market data API, with the V3 keys. */
export const api2 = (path: string, method = 'GET', body?: unknown) => call(`${BASE}${path}`, method, body)
export const data2 = (path: string) => call(`${DATA}${path}`)
export const fromAlpaca = (sym: string) => sym === 'BTCUSD' || sym === 'BTC/USD' ? 'BTC-USD' : sym

export async function troyBook2() {
  const u = (await activeUsers()).find(x => String(x.email).toLowerCase() === MIRROR2); if (!u) return null
  const book = await loadBook(u.user_id, 'TROY'); return book ? { u, book } : null
}
export async function account2() {
  const acct = await api2('/v2/account'), held = new Map<string, number>(), posPx = new Map<string, number>(), lastPx = new Map<string, number>()
  for (const p of await api2('/v2/positions')) { const s = fromAlpaca(p.symbol); held.set(s, Number(p.qty)); if (Number(p.current_price) > 0) posPx.set(s, Number(p.current_price)); if (Number(p.lastday_price) > 0) lastPx.set(s, Number(p.lastday_price)) }
  return { acct, held, posPx, lastPx }
}
async function sentToday(prefix: string) {
  try { const o = await api2(`/v2/orders?status=all&limit=500&after=${encodeURIComponent(new Date(Date.now() - 20 * 3600000).toISOString())}`); return (o as any[]).some(x => String(x.client_order_id ?? '').startsWith(prefix)) } catch { return false }
}

/** 10:07 ET: copy TROY like the first account (IBIT + cap, market orders). dryRun: plan only, nothing sent or logged. */
export async function v3Open(opts: { dryRun?: boolean } = {}) {
  if (!v3On()) return null
  const dry = !!opts.dryRun, today = etDayKey(), prefix = `troy3-${iso(today)}`
  try {
    if (!dry) { const clock = await api2('/v2/clock'); if (!clock.is_open) return null; if (await sentToday(prefix)) return null }
    const tb = await troyBook2(); if (!tb) return null
    const { acct, held, posPx } = await account2(), equity = Number(acct.equity)
    const { loadUniverse } = await import('./run.js')
    const { S } = await loadUniverse('3mo')
    const { shares, equity: troyEq } = targetHoldings(tb.book, S, today), scale = equity / troyEq
    const fund = await fetchLiveDaily(BTC_FUND, '5d'), fb = fund?.bars[fund.bars.length - 1], fundPx = fb && fb[6] > 0 ? fb[6] : posPx.get(BTC_FUND) ?? NaN
    const last = (sym: string) => { if (sym === BTC_FUND) return fundPx; const s = S[sym]; const v = s ? s.fc[s.fc.length - 1] : NaN; return v > 0 ? v : posPx.get(sym) ?? NaN }
    const plan = alpacaTargets(shares, scale, last, equity, held)
    const { keep: orders, dropped } = regTGuard(diffOrders(plan.target, held, 1, last), held, last, equity)
    const note = `scale ${(100 * scale).toFixed(2)}% of TROY, cap ${(100 * plan.k).toFixed(1)}%, Bitcoin as ${BTC_FUND}`
    if (dry) return { note, orders, dropped, target: plan.target, held, equity }
    const sent: string[] = [], failed: string[] = []
    for (const o of orders) {
      const crypto = o.sym === 'BTC-USD'
      const body: any = { symbol: crypto ? 'BTC/USD' : o.sym, side: o.side, type: 'market', time_in_force: crypto ? 'gtc' : 'day', client_order_id: `${prefix}-${o.sym}-${o.side}` }
      if (o.notional) body.notional = String(o.notional); else body.qty = String(o.qty)
      try { await api2('/v2/orders', 'POST', body); sent.push(`${o.side.toUpperCase()} ${o.qty ?? '$' + o.notional} ${o.sym}`) }
      catch (e: any) { if (/client_order_id/.test(String(e?.message))) continue; failed.push(`${o.side} ${o.sym}: ${String(e?.message ?? e).slice(0, 120)}`) }
    }
    await log(failed.length ? 'warn' : 'info', `${TAG}: ${sent.length} orders sent (${note})${sent.length ? ': ' + sent.join(', ') : ''}${dropped.length ? ` | held back by the 2x limit: ${dropped.length}` : ''}${failed.length ? ` | FAILED: ${failed.join(' ; ')}` : ''}`, undefined, tb.u.user_id)
    return null
  } catch (e: any) { if (dry) throw e; await log('error', `${TAG}: run failed (TROY and the first account are unaffected)`, { err: String(e?.message ?? e) }); return null }
}

/** For the email: the V3 account. */
export async function v3Snapshot() {
  if (!v3On()) return null
  try { const a = await api2('/v2/account'); return { equity: Number(a.equity), lastEquity: Number(a.last_equity) } } catch { return null }
}
