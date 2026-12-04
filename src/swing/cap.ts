/* ═══════════════════════════════════════════════════════════════════════════
   ALPACA CAP + IBIT - keeps the Alpaca copy of TROY inside what Alpaca allows
   to be held overnight, and holds TROY's Bitcoin through IBIT (BlackRock's
   spot Bitcoin fund) instead of coins.

   Why IBIT: Alpaca treats Bitcoin coins as non-marginable (bought only with
   settled cash, 100% equity). Once the account borrows for stocks there is no
   settled cash, so most of TROY's Bitcoin buys were rejected. IBIT trades
   like a stock: marginable, 50% initial and 30% maintenance on Alpaca.

   Alpaca's rules used here (its documentation):
     - stocks and IBIT held overnight: up to 2x (Reg T: 50% must be equity)
     - Bitcoin coins: 100% equity

   alpacaTargets: TROY's Bitcoin becomes the same dollar amount of IBIT, then
     every STOCK target is scaled by one factor so that
         50% x (stocks + IBIT) <= 95% of equity
     IBIT's target is never cut. Coins are not held (any left are sold).
   regTGuard: drops any buy that would still leave the account above the 2x
     overnight limit, so Alpaca never has to reject an order or call margin.
   capTargets: the research version used by Batch 58 (regt / cash / etf modes).

   TROY's own book and decisions are not touched: this only shapes what the
   mirror asks Alpaca to hold. Pure: no network, no database, so the same
   functions run in the backtest and in the live mirror.
   ═══════════════════════════════════════════════════════════════════════════ */

export type CapMode = 'regt' | 'cash' | 'etf'
export const CAP_BUFFER: Record<CapMode, number> = { regt: 0.95, cash: 0.98, etf: 0.95 }
export const BTC_FUND = 'IBIT'

/** target: shares per symbol ('BTC-USD' = Bitcoin units), px: price per symbol, equity: the book's equity at those prices.
 *  Returns the capped target, the factor applied to stocks (1 = unchanged) and the stock and Bitcoin values before the cap. */
export function capTargets(target: Map<string, number>, px: (sym: string) => number, equity: number, mode: CapMode = 'regt') {
  let stocks = 0, btc = 0
  for (const [sym, q] of target) { const p = px(sym); if (!(p > 0) || !(q > 0)) continue; if (sym === 'BTC-USD') btc += q * p; else stocks += q * p }
  const buf = CAP_BUFFER[mode] * equity
  const room = mode === 'regt' ? 2 * (buf - btc) : mode === 'etf' ? 2 * buf - btc : buf - btc
  const k = stocks > 0 && equity > 0 ? Math.max(0, Math.min(1, room / stocks)) : 1
  if (k >= 1) return { target, k: 1, stocks, btc }
  const out = new Map<string, number>()
  for (const [sym, q] of target) out.set(sym, sym === 'BTC-USD' ? q : q * k)
  return { target: out, k, stocks, btc }
}

/** The Alpaca account's target from TROY's.
 *  troy: TROY's holdings (shares, 'BTC-USD' = Bitcoin units); scale: Alpaca equity / TROY equity;
 *  px: price per symbol (needs 'BTC-USD' and IBIT); equity: Alpaca equity; held: what Alpaca holds now.
 *  If either Bitcoin price is missing, Bitcoin is left exactly as held today (fundOk = false). */
export function alpacaTargets(troy: Map<string, number>, scale: number, px: (sym: string) => number, equity: number, held: Map<string, number>) {
  const pb = px('BTC-USD'), pf = px(BTC_FUND), fundOk = pb > 0 && pf > 0
  const out = new Map<string, number>()
  let stocks = 0, fund = 0
  for (const [sym, q] of troy) {
    if (!(q > 0) || !(scale > 0)) continue
    if (sym === 'BTC-USD') { if (fundOk) { const sh = q * scale * pb / pf; out.set(BTC_FUND, (out.get(BTC_FUND) ?? 0) + sh); fund += sh * pf } continue }
    const sh = q * scale; out.set(sym, (out.get(sym) ?? 0) + sh)
    const p = px(sym); if (p > 0) stocks += sh * p
  }
  if (!fundOk) {
    const hc = held.get('BTC-USD') ?? 0, hf = held.get(BTC_FUND) ?? 0
    if (hc > 0) out.set('BTC-USD', hc)
    if (hf > 0) out.set(BTC_FUND, hf)
    fund = (hf > 0 && pf > 0 ? hf * pf : 0) + (hc > 0 && pb > 0 ? 2 * hc * pb : 0)   // coins count double: 100% equity
  }
  const room = 2 * CAP_BUFFER.etf * equity - fund
  const k = stocks > 0 && equity > 0 ? Math.max(0, Math.min(1, room / stocks)) : 1
  if (k < 1) for (const [sym, q] of out) if (sym !== BTC_FUND && sym !== 'BTC-USD') out.set(sym, q * k)
  return { target: out, k, stocks: stocks * k, fund, fundOk }
}

/** Drops any buy that would leave 50% of stocks and IBIT plus 100% of coins above equity (Alpaca's 2x overnight limit).
 *  Orders must arrive sells first, as diffOrders sorts them. Pure. */
export function regTGuard<O extends { sym: string; side: 'buy' | 'sell'; qty?: number; notional?: number }>(orders: O[], held: Map<string, number>, px: (sym: string) => number, equity: number) {
  const w = (sym: string) => sym === 'BTC-USD' ? 1 : 0.5
  let req = 0
  for (const [sym, q] of held) { const p = px(sym); if (p > 0 && q > 0) req += q * p * w(sym) }
  const keep: O[] = [], dropped: O[] = []
  for (const o of orders) {
    const p = px(o.sym)
    if (o.side === 'sell') { const q = Math.min(o.qty ?? 0, held.get(o.sym) ?? 0); if (p > 0 && q > 0) req -= q * p * w(o.sym); keep.push(o); continue }
    const cost = o.notional ?? (o.qty ?? 0) * (p > 0 ? p : 0)
    if (!(cost > 0) || req + cost * w(o.sym) > equity) { dropped.push(o); continue }
    req += cost * w(o.sym); keep.push(o)
  }
  return { keep, dropped }
}
