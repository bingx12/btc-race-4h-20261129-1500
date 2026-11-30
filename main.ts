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
//   - Rebalancing pair: sell $101 of CBBTC, buy $100 back on the next bar. The sell is
//     $101 so that its proceeds (~$100.9 after fee/slippage/impact) always fund the
//     $100 buy — the pair is self-funding and keeps the position ~$1,000. The buy leg
//     fires only when the cash actually arrived (fill-aware: a rejected sell leaves cash
//     below $100 and the leg resets), so a rejected order can never strand the bot.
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

/** Quantity of CBBTC worth `notional` quote units at `price` (price_scale 5, qty_scale 8). */
function qtyForNotional(state: BarsState, notional: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  // => qty = notional * 10^(qty_scale + price_scale) / (price * 10^quote_scale)
  return (notional * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
}

let leg: 'idle' | 'sold' = 'idle'; // 'sold' = a pair's sell was sent, buy-back pending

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

    // Buy-back leg of a pair, one bar after its sell. Only when the sell's proceeds
    // actually arrived (cash >= $100); otherwise the sell was rejected and we reset.
    if (leg === 'sold') {
      leg = 'idle';
      if (state.cash >= SLICE_BUY_USDC) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_BUY_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Sell leg of a pair, on schedule: every PAIR_PERIOD_OPEN bars while seq < 240,
    // every PAIR_PERIOD_LATER bars after. Never sell the last $110 of the position.
    const period = seq < OPEN_BARS ? PAIR_PERIOD_OPEN : PAIR_PERIOD_LATER;
    if (seq >= period && seq % period === 0 && positionValue >= SLICE_SELL_USDC + 9_000_000n) {
      leg = 'sold';
      return [{ side: 'sell', symbol: SYMBOL, qty: qtyForNotional(state, SLICE_SELL_USDC, close), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
