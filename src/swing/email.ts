/* ═══════════════════════════════════════════════════════════════════════════
   TROY EMAIL - one email a day about the one book (with the first Alpaca
   account and, for the user it mirrors, TROY V3.0 + SS72 under it).

   Sent once the 16:20 decision has run (retried until 19:55), so it always
   shows today's result and tomorrow's orders. The book records the day it was
   emailed, so restarts and retries cannot double-send. Holidays: no decision,
   no email.
   ═══════════════════════════════════════════════════════════════════════════ */
import { Resend } from 'resend'
import { activeUsers, log } from '../db.js'
import { etDayKey } from '../quotes.js'
import { loadBook, saveBook } from './db.js'
import { swingSection } from './report.js'

const resend = new Resend(process.env.RESEND_API_KEY!)
const FROM = process.env.EMAIL_FROM ?? 'Troy <troy@troyai.co>'
const money = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export async function sendTroyEmails() {
  const today = etDayKey()
  for (const u of await activeUsers()) {
    if (!u.email_enabled) continue
    try {
      const book = await loadBook(u.user_id, 'TROY')
      if (!book || book.lastDecisionDay !== today || (book.lastEmailDay ?? 0) >= today) continue
      const hist = book.equityHistory, prev = hist.length > 1 ? hist[hist.length - 2].v : book.budget
      const dayChg = book.equity - prev, dayPct = 100 * dayChg / Math.max(1e-9, prev)
      const label = new Date(today * 86400000).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
      let body = await swingSection(u.user_id)
      const al = (book as any).alpaca
      let a1Today = NaN
      if (al) {
        const { alpacaSnapshot } = await import('./broker.js'); const a = await alpacaSnapshot()
        if (a) {
          a1Today = 100 * (a.equity / a.lastEquity - 1)
          const day = a.equity - a.lastEquity, since = 100 * (a.equity / al.startEquity - 1), troySince = 100 * (book.equity / (book.budget || 1) - 1)
          body = body + `<div style="padding:0 28px 14px;font-size:12px;color:#666">Alpaca paper (mirror, ${(100 * al.lastScale).toFixed(1)}% of Troy): ${money(a.equity)} · ${money(day)} today · ${since >= 0 ? '+' : ''}${since.toFixed(2)}% since it started vs Troy ${troySince >= 0 ? '+' : ''}${troySince.toFixed(2)}% since its start${al.lastFailed ? ` · <span style="color:#c0392b">${al.lastFailed} order(s) failed this morning, see logs</span>` : ''}</div>`
        }
      }
      /* TROY V3.0 (second Alpaca account) + SS72 shadow, for the user it mirrors. Never blocks the email. */
      try {
        const V = await import('./v3.js')
        if (V.v3On() && String(u.email).toLowerCase() === V.MIRROR2) {
          const v = await V.v3Snapshot()
          if (v) {
            const start = Number(process.env.ALPACA2_START_EQUITY ?? 100000), vDay = v.equity - v.lastEquity, vToday = 100 * (v.equity / v.lastEquity - 1), vSince = 100 * (v.equity / start - 1)
            const pc = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`
            body = body + `<div style="padding:0 28px 6px;font-size:12px;color:#666">Alpaca V3.0 + SS72 (paper, same Troy in the regular session; SS72 in shadow mode at night): ${money(v.equity)} · ${money(vDay)} today (${pc(vToday)}${Number.isFinite(a1Today) ? ` vs ${pc(a1Today)} on the first account` : ''}) · ${pc(vSince)} since it started</div>`
            const S = await import('./ss72.js'); body = body + S.ss72EmailHtml(Date.now() - 24 * 3600000)
          }
        }
      } catch { /* the V3 lines are optional */ }
      const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1a1a">
<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:12px;overflow:hidden">
  <div style="padding:22px 28px 0"><div style="font-size:11px;letter-spacing:.12em;color:#999;text-transform:uppercase">Troy · Paper · ${label}</div></div>
  ${body}
  <div style="padding:16px 28px;background:#fafafa;border-top:1px solid #eee;font-size:11px;color:#999;line-height:1.6">
    Paper trading on live prices. No real money is at risk. Fills use the official open (stocks) or the live price (Bitcoin), with costs of 0.05% per side on stocks and 0.15% on Bitcoin, 5%/yr on borrowed money and 4%/yr earned on idle cash. Real execution can differ.
  </div>
</div></body></html>`
      await resend.emails.send({ from: FROM, to: u.email, subject: `Troy · ${label} · ${money(dayChg)} (${dayPct >= 0 ? '+' : ''}${dayPct.toFixed(2)}%) · ${money(book.equity)}`, html })
      book.lastEmailDay = today
      await saveBook(u.user_id, book)
      await log('info', `[${u.email}] TROY daily email sent`, undefined, u.user_id)
    } catch (e: any) {
      await log('error', 'TROY email failed', { err: String(e?.message ?? e) }, u.user_id)
    }
  }
}
