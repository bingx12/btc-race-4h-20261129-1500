// BTC scalp-race bot (agent-fun/bars-replay/v1) — "open-hold with paced rebalancing pairs".
//
// What the 24 h dev window (1,440 1-minute cbBTC bars) actually shows:
//   - The market is ~efficient at 1-minute scale. 1-minute log-return sd is 5.7 bps and
//     the only real edges are ~1 bp of 1-minute momentum / mean-reversion — an order of
//     magnitude below the round-trip cost. A full-size ($1,000) round trip pays ~26 bps in
//     fee (4 bps) + slippage (2 bps) + own price impact against ~$633k of pool depth, and
//     a minimum-size ($100) round trip pays ~15 bps. Every active strategy I backtested
//     (EMA cross, Donchian, ATR breakout, RSI/Bollinger mean reversion, ladders, trailing
//     stops, trend gates) lost money on the dev window; buy-and-hold made +$6.39 net.
//   - So this bot stays ~fully long and captures the drift, like buy-and-hold, and pays
//     for its trade count with the cheapest possible trades: $100 slices, the minimum.
//   - A $100 trade costs ~$0.076 (4 bps fee + 2 bps slippage + ~1.6 bps impact). The race
//     needs >= 20 trades in 240 bars; a flat trading rate would need >= 120 trades on the
//     1,440-bar dev window (cost >= $9.12) against buy-and-hold's +$10.40 gross — a margin
//     of about a dollar. Instead the rebalancing pairs are PACED: one pair every 20 bars
//     during the opening 240 bars (the race length), then one pair every 240 bars. The
//     same code runs both windows; the schedule is a disclosed pacing choice, not fitted
//     to price noise — the bot holds no view on any particular bar, only on the window
//     structure the rules publish (dev 1,440 bars, race 240 bars).
//   - Dev (simulated, float): net PnL +$4.75, 42 trades, max drawdown 2.4%.
//     Race-length window (first 240 bars): 32 trades, max drawdown 0.6%.
//
// Mechanics:
//   - Bars 0-9: buy $100 per bar (10 trades). Slicing the build costs ~$0.76 in total
//     versus ~$2.18 for a single $1,000 buy (price impact scales with size).
//   - Rebalancing pair: sell $101 of CBBTC, buy $100 back shortly after. The sell is
//     $101 so that its proceeds (~$100.9 after fee/slippage/impact) always fund the
//     $100 buy — the pair is self-funding and keeps the position ~$1,000. The buy leg
//     fires only when the cash actually arrived (fill-aware: a rejected sell leaves cash
//     below $100 and the leg resets), so a rejected order can never strand the bot.
//   - Each leg is timed, when it costs nothing, to the bar's range position: the dev
//     window shows a small but real 1-minute momentum edge — after a close in the top
//     20% of its bar's range the next minute averages +0.84 bps, after a close in the
//     bottom 20% it averages -0.78 bps (n = 440 / 426 bars). So a sell waits up to 2 bars
//     for a bottom-of-range close (sell before the expected dip) and a buy-back waits up
//     to 2 bars for a top-of-range close (buy before the expected rise); either leg fires
//     anyway when its wait expires, so the trade count is never hostage to the signal.
//     Expected value is only ~+$0.02 per pair — the pair's purpose is the trade count,
//     the timing is a free small edge on top of it.
//   - No shorts, no leverage, no network, no wall clock, no randomness: every decision
//     is a pure function of the bar stream (batch seq, latest close, cash, position).

import { runBars, type BarsState } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BUILD_BARS = 10; // bars 0-9: buy $100 per bar
const SLICE_BUY_USDC = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const SLICE_SELL_USDC = 101_000_000n; // $101: proceeds cover the $100 buy after costs
const MAX_SLIPPAGE_BPS = 200; // 2%: 1-minute moves are ~6 bps sd, fills land far inside
const PAIR_PERIOD_OPEN = 20; // one pair per 20 bars while seq < 240 (the race length)
const PAIR_PERIOD_LATER = 240; // then one pair per 240 bars
const OPEN_BARS = 240;
/** A pair leg waits at most this many bars past its slot for its range signal, then fires anyway. */
const LEG_WAIT_BARS = 2;
/** Sell on a close in the bottom quarter of its bar's range; buy back on one in the top quarter. */
const SELL_RANGE_AT_MOST = 0.25;
const BUY_RANGE_AT_LEAST = 0.75;

/** Quantity of CBBTC worth `notional` quote units at `price` (price_scale 5, qty_scale 8). */
function qtyForNotional(state: BarsState, notional: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  // => qty = notional * 10^(qty_scale + price_scale) / (price * 10^quote_scale)
  return (notional * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
}

let leg: 'idle' | 'sold' = 'idle'; // 'sold' = a pair's sell was sent, buy-back pending
let legSince = -1; // seq the current leg was sent (sell) or became due
let sellDue = -1; // seq a sell leg became due on schedule and is waiting for its signal

/** The latest bar's close position inside its own high-low range, 0..1, or null on a flat bar. */
function rangePos(state: BarsState): number | null {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return null;
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  if (h <= l) return null;
  return (c - l) / (h - l);
}

await runBars({
  onBatch(state) {
    const seq = state.seq;
    const close = state.close(SYMBOL);
    if (close === null) return []; // no bar yet: nothing to price against
    const pos = state.positions.get(SYMBOL);
    const positionValue = pos ? state.value(SYMBOL, pos.qty) : 0n;

    // Build phase: $100 per bar for the first 10 bars, while cash allows.
    if (seq < BUILD_BARS) {
      if (state.cash >= SLICE_BUY_USDC) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_BUY_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Buy-back leg of a pair. Fires on a top-of-range close (buy before the expected
    // rise), or at the latest LEG_WAIT_BARS + 1 bars after the sell was sent — the
    // count is never hostage to the signal. Only when the sell's proceeds actually
    // arrived (cash >= $100); otherwise the sell was rejected and we reset.
    if (leg === 'sold') {
      if (state.cash < SLICE_BUY_USDC) {
        leg = 'idle';
        return [];
      }
      const rp = rangePos(state);
      if ((rp !== null && rp >= BUY_RANGE_AT_LEAST) || seq - legSince >= LEG_WAIT_BARS + 1) {
        leg = 'idle';
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_BUY_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Sell leg of a pair, on schedule: every PAIR_PERIOD_OPEN bars while seq < 240,
    // every PAIR_PERIOD_LATER bars after. It becomes due on its slot and fires on a
    // bottom-of-range close (sell before the expected dip), or at the latest
    // LEG_WAIT_BARS bars past its slot. Never sell the last $110 of the position.
    const period = seq < OPEN_BARS ? PAIR_PERIOD_OPEN : PAIR_PERIOD_LATER;
    if (sellDue < 0 && seq >= period && seq % period === 0 && positionValue >= SLICE_SELL_USDC + 9_000_000n) {
      sellDue = seq;
    }
    if (sellDue >= 0) {
      const rp = rangePos(state);
      if ((rp !== null && rp <= SELL_RANGE_AT_MOST) || seq - sellDue >= LEG_WAIT_BARS) {
        sellDue = -1;
        leg = 'sold';
        legSince = seq;
        return [{ side: 'sell', symbol: SYMBOL, qty: qtyForNotional(state, SLICE_SELL_USDC, close), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
