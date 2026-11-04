/* ═══════════════════════════════════════════════════════════════════════════
   BROKER - mirrors the TROY book into an Alpaca account (paper by default).

   Troy's own paper book stays the source of truth. Every trading morning at
   10:05 ET, right after Troy's own fills at the open, this module takes what
   Troy now holds, scales it to the Alpaca account's size, and sends Alpaca
   only the differences:
     - stocks as regular market orders (time_in_force "day"). Market-on-open
       orders were tried first, but Alpaca's paper simulator filled only small
       pieces of them at the open and let the rest expire.
     - Bitcoin as a regular crypto market order
   The first run copies Troy's whole portfolio in; after that it mirrors each
   buy and sell. Nothing here can change a Troy decision, and every failure is
   only logged.

   Railway variables:
     ALPACA_KEY_ID, ALPACA_SECRET_KEY  the account's API keys (never in code)
     ALPACA_MIRROR_EMAIL               whose TROY book to mirror
     ALPACA_BASE_URL                   default https://paper-api.alpaca.markets
     ALPACA_LIVE=yes                   required to ever use a non-paper URL
   ═══════════════════════════════════════════════════════════════════════════ */
import { activeUsers, log } from '../db.js'
import { etDayKey } from '../quotes.js'
import { execute, type DSeries, type SwingBook } from './core.js'
import { loadBook, saveBook } from './db.js'

const KEY = process.env.ALPACA_KEY_ID, SECRET = process.env.ALPACA_SECRET_KEY
const BASE = (process.env.ALPACA_BASE_URL ?? 'https://paper-api.alpaca.markets').replace(/\/$/, '')
const MIRROR = (process.env.ALPACA_MIRROR_EMAIL ?? '').trim().toLowerCase()
const isPaper = /paper-api/.test(BASE)
export const alpacaOn = () => !!(KEY && SECRET && MIRROR && (isPaper || process.env.ALPACA_LIVE === 'yes'))
const iso = (d: number) => new Date(d * 86400000).toISOString().slice(0, 10)

async function api(path: string, init?: { method?: string; body?: unknown }): Promise<any> {
  const r = await fetch(`${BASE}${path}`, { method: init?.method ?? 'GET', headers: { 'APCA-API-KEY-ID': KEY!, 'APCA-API-SECRET-KEY': SECRET!, 'Content-Type': 'application/json' }, body: init?.body ? JSON.stringify(init.body) : undefined })
  const text = await r.text()
  if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}
const toAlpaca = (sym: string) => sym === 'BTC-USD' ? 'BTC/USD' : sym
const fromAlpaca = (sym: string) => sym === 'BTCUSD' || sym === 'BTC/USD' ? 'BTC-USD' : sym

/** What Troy will hold after today's open: replay today's fills on a copy of the book at yesterday's prices. */
export function targetHoldings(book: SwingBook, S: Record<string, DSeries>, today: number) {
  const copy: SwingBook = JSON.parse(JSON.stringify(book))
  execute(copy, S, today, () => 'preview', {})
  const t = new Map<string, number>()
  for (const p of copy.positions) t.set(p.sym, (t.get(p.sym) ?? 0) + p.shares)
  if (copy.btc && copy.btc.units > 0) t.set('BTC-USD', copy.btc.units)
  return { shares: t, equity: copy.equity > 0 ? copy.equity : book.equity }
}

/** Orders that move the Alpaca account to the scaled target. Pure, so it can be tested offline. */
export function diffOrders(target: Map<string, number>, held: Map<string, number>, scale: number, px: (sym: string) => number) {
  const orders: { sym: string; side: 'buy' | 'sell'; qty?: number; notional?: number; why: string }[] = []
  const syms = new Set([...target.keys(), ...held.keys()])
  for (const sym of syms) {
    const want = (target.get(sym) ?? 0) * scale, have = held.get(sym) ?? 0
    if (sym === 'BTC-USD') {
      const p = px(sym); if (!(p > 0)) continue
      const d = (want - have) * p
      if (want === 0 && have > 0) orders.push({ sym, side: 'sell', qty: +have.toFixed(8), why: 'Troy is out of Bitcoin' })
      else if (Math.abs(d) > 0.10 * Math.max(want * p, 1) && Math.abs(d) >= 10) orders.push({ sym, side: d > 0 ? 'buy' : 'sell', notional: d > 0 ? +d.toFixed(2) : undefined, qty: d < 0 ? +(-d / p).toFixed(8) : undefined, why: 'match Troy\'s Bitcoin' })
      continue
    }
    const wantQ = Math.floor(want), haveQ = Math.round(have)
    if (wantQ === 0 && haveQ > 0) orders.push({ sym, side: 'sell', qty: haveQ, why: 'Troy sells' })
    else if (haveQ === 0 && wantQ > 0) orders.push({ sym, side: 'buy', qty: wantQ, why: 'Troy buys' })
    else if (haveQ > 0 && Math.abs(wantQ - haveQ) > 0.25 * haveQ) orders.push({ sym, side: wantQ > haveQ ? 'buy' : 'sell', qty: Math.abs(wantQ - haveQ), why: 'Troy resizes' })
  }
  // sells first (frees buying power), then Bitcoin, then stock buys
  const rank = (o: typeof orders[number]) => o.side === 'sell' ? 0 : o.sym === 'BTC-USD' ? 1 : 2
  return orders.sort((a, b) => rank(a) - rank(b))
}

/** 10:05 ET (after Troy's fills): send today's mirror orders. */
export async function mirrorOpen(S: Record<string, DSeries>) {
  if (!alpacaOn()) return
  const today = etDayKey()
  try {
    const u = (await activeUsers()).find(x => String(x.email).toLowerCase() === MIRROR); if (!u) { await log('warn', `alpaca: no user ${MIRROR}`); return }
    const book = await loadBook(u.user_id, 'TROY'); if (!book) return
    if ((book as any).alpaca?.sentDay >= today) return
    const clock = await api('/v2/clock'); if (!clock.is_open && !String(clock.next_open ?? '').startsWith(iso(today))) { await log('info', 'alpaca: market not opening today, no orders'); return }
    const acct = await api('/v2/account'), equity = Number(acct.equity)
    const held = new Map<string, number>(); for (const p of await api('/v2/positions')) held.set(fromAlpaca(p.symbol), Number(p.qty))
    const { shares, equity: troyEq } = targetHoldings(book, S, today)
    const scale = equity / troyEq
    const last = (sym: string) => { const s = S[sym]; return s ? s.fc[s.fc.length - 1] : NaN }
    const orders = diffOrders(shares, held, scale, last)
    const sent: string[] = [], failed: string[] = []
    for (const o of orders) {
      const crypto = o.sym === 'BTC-USD'
      const body: any = { symbol: toAlpaca(o.sym), side: o.side, type: 'market', time_in_force: crypto ? 'gtc' : 'day', client_order_id: `troy-${iso(today)}-${o.sym}-${o.side}` }
      if (o.notional) body.notional = String(o.notional); else body.qty = String(o.qty)
      try { await api('/v2/orders', { method: 'POST', body }); sent.push(`${o.side.toUpperCase()} ${o.qty ?? '$' + o.notional} ${o.sym}`) }
      catch (e: any) { if (/client_order_id/.test(String(e?.message))) continue; failed.push(`${o.side} ${o.sym}: ${String(e?.message ?? e).slice(0, 120)}`) }
    }
    ;(book as any).alpaca = { ...((book as any).alpaca ?? {}), sentDay: today, startEquity: (book as any).alpaca?.startEquity ?? equity, startDay: (book as any).alpaca?.startDay ?? today, lastScale: +scale.toFixed(5), lastSent: sent.length, lastFailed: failed.length }
    await saveBook(u.user_id, book)
    await log(failed.length ? 'warn' : 'info', `alpaca: ${sent.length} orders sent (scale ${(100 * scale).toFixed(2)}% of Troy)${sent.length ? ': ' + sent.join(', ') : ''}${failed.length ? ` | FAILED: ${failed.join(' ; ')}` : ''}`, undefined, u.user_id)
  } catch (e: any) {
    await log('error', 'alpaca: mirror failed (Troy itself is unaffected)', { err: String(e?.message ?? e) })
  }
}

/** For the email: the Alpaca account next to Troy. */
export async function alpacaSnapshot() {
  if (!alpacaOn()) return null
  try { const a = await api('/v2/account'); return { equity: Number(a.equity), lastEquity: Number(a.last_equity) } } catch { return null }
}
