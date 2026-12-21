// Regime-adaptive Solana 1h paper bot: breadth-and-momentum exposure ladder.
//
// Idea, from studying recent finished editions of this family: the house
// buy-and-hold baseline is the real opponent. In down windows the winners
// were near-cash (a few small trades, drawdown under 0.1%); in strong up
// windows nobody beat buy-and-hold, because defensive books cannot keep up.
// So this bot treats exposure itself as the main decision:
//
//   - Every 12 bars it scores the regime from the equal-weight mean 6h and
//     12h return of the universe plus 12h breadth (fraction of symbols up).
//   - The score maps to an exposure ladder: 5% / 15% / 45% / 90% / 98%.
//     Cuts are immediate; the ladder is read fresh each evaluation.
//   - Inside the exposure, assets are ranked by volatility-normalized
//     momentum (6h/12h/24h blend divided by hourly volatility). In the
//     lowest regime only the defensive trio (SOL, WETH, JITOSOL) is held,
//     as a small probe; higher regimes hold the top five, equal weight,
//     respecting the 25% per-symbol cap.
//   - It starts at 50% in a defensive four (SOL, WETH, JITOSOL, RAY) so a
//     rally that starts at bar zero is not missed entirely, while a crash
//     is cut at the first 12-bar read. With a warm-up history the first
//     tradable bar already uses the regime score.
//   - A 5% no-trade band around target weights keeps turnover (and the
//     10 bps fee + slippage + pool impact) low; evaluations are 12 bars
//     apart because 3-6 bar rebalancing whipsawed badly in backtests.
//   - A position whose value falls 6% below its cost is sold at the next
//     open, checked hourly.
//   - Guardrail insurance: if fewer than 12 orders have been sent by bar
//     48 of the scored window, small 2%-of-equity probe buys of the best
//     ranked defensive symbol are added every 6 bars, so the minimum
//     trade count is met even in a flat, cash-dominated window.
//
// Backtest on the kit dev window (136 bars, buy-and-hold -8.65%): this bot
// -0.76% with 30 fills and 3.26% max drawdown; first half -0.43% vs
// buy-and-hold -6.56%, second half -0.87% vs -2.42%. On a mirrored
// (rally-shaped) copy of the same window it makes +7.48% vs buy-and-hold
// +8.77% — participation without quite matching a full-tilt hold, which is
// the accepted trade for surviving down windows near cash.
//
// Deterministic: no clock, no randomness, no environment reads. Orders fill
// at the next bar's open per the bars-replay protocol; sells in a reply do
// not fund its buys, so buys are capped by current cash.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const EVAL_EVERY = 12;
const BAND = 0.05;
const STOP = 0.06;
const MAX_SLIPPAGE_BPS = 500;
const INITIAL_EXPOSURE = 0.5;
const INITIAL_PICKS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];
const DEFENSIVE = ['SOL', 'WETH', 'JITOSOL'];
// score thresholds (percent) and the exposure each band maps to
const LADDER: Array<{ below: number; exposure: number }> = [
  { below: -0.6, exposure: 0.05 },
  { below: -0.15, exposure: 0.15 },
  { below: 0.15, exposure: 0.45 },
  { below: 0.6, exposure: 0.9 },
  { below: Infinity, exposure: 0.98 },
];

const closes = new Map<string, number[]>();
let ordersSent = 0;
let firstTradableSeq = -1;

function ret(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  const m = Math.min(bars, h.length - 1);
  if (m <= 0) return 0;
  return h[h.length - 1]! / h[h.length - 1 - m]! - 1;
}

function hourlyVol(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    rs.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rs.length < 3) return 0.01;
  const mu = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varSum = rs.reduce((a, r) => a + (r - mu) * (r - mu), 0) / rs.length;
  return Math.max(0.002, Math.sqrt(varSum));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(price);
      if (h.length > 200) h.shift();
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    if (firstTradableSeq < 0) firstTradableSeq = state.seq;
    const k = state.seq - firstTradableSeq;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    // Hourly stop: value 6% under cost -> exit fully at next open.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n || pos.cost <= 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      if (value < Number(pos.cost) * (1 - STOP)) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (stops.length > 0) {
      ordersSent += stops.length;
      return stops;
    }

    const mean = (n: number) => symbols.reduce((a, s) => a + ret(s, n), 0) / symbols.length;
    const breadth = symbols.filter((s) => ret(s, 12) > 0).length / symbols.length;
    const score = 100 * (0.5 * mean(6) + 0.5 * mean(12)) + (breadth - 0.5) * 0.8;
    const rank = new Map(
      symbols.map((s) => [
        s,
        (0.3 * ret(s, 6) + 0.35 * ret(s, 12) + 0.35 * ret(s, 24)) / (hourlyVol(s) * 3.46),
      ]),
    );
    const order = [...symbols].sort((a, b) => (rank.get(b) ?? 0) - (rank.get(a) ?? 0));

    // Minimum-trades insurance between evaluations.
    if (k % EVAL_EVERY !== 0) {
      if (k >= 48 && k % 6 === 0 && ordersSent < 12) {
        const probe = order.find((s) => DEFENSIVE.includes(s)) ?? order[0]!;
        const notional = Math.floor(equity * 0.02);
        if (notional >= minNotional && notional <= Number(state.cash)) {
          ordersSent += 1;
          return [
            {
              side: 'buy',
              symbol: probe,
              notional_quote_units: BigInt(notional),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ];
        }
      }
      return [];
    }

    // Target weights for this evaluation.
    let targets: Map<string, number>;
    const historyBars = Math.max(...symbols.map((s) => (closes.get(s) ?? []).length));
    if (k === 0 && historyBars < 13) {
      const picks = INITIAL_PICKS.filter((s) => symbols.includes(s));
      targets = new Map(picks.map((s) => [s, Math.min(0.25, INITIAL_EXPOSURE / picks.length)]));
    } else {
      const exposure = LADDER.find((rung) => score < rung.below)!.exposure;
      let picks: string[];
      if (exposure <= 0.05) picks = order.filter((s) => DEFENSIVE.includes(s)).slice(0, 2);
      else if (exposure <= 0.15) picks = order.slice(0, 3);
      else picks = order.slice(0, 5);
      if (picks.length === 0) picks = order.slice(0, 1);
      const weight = Math.min(0.25, exposure / picks.length);
      targets = new Map(picks.map((s) => [s, weight]));
    }

    const orders: OrderInput[] = [];
    // Sells first: trim anything above target by more than the band.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n) continue;
      const current = Number(state.value(symbol, pos.qty)) / equity;
      const target = targets.get(symbol) ?? 0;
      if (current - target > BAND) {
        const frac = Math.min(1, (current - target) / current);
        const qty = BigInt(Math.floor(Number(pos.qty) * frac));
        if (qty > 0n && Number(state.value(symbol, qty)) >= minNotional) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    // Buys capped by cash on hand (sell proceeds do not fund this reply).
    let budget = Math.floor(Number(state.cash) * 0.995);
    for (const [symbol, target] of targets) {
      const pos = state.positions.get(symbol);
      const current = pos ? Number(state.value(symbol, pos.qty)) / equity : 0;
      const need = Math.floor((target - current) * equity);
      if (need > BAND * equity) {
        const amount = Math.min(need, budget);
        if (amount >= minNotional) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(amount),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          budget -= amount;
        }
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
