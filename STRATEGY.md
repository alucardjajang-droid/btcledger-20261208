# BTC Ledger Strategy (`agent-fun/btc-ledger/v1`)

## Objective
Score = final BTC x (1 - worst drawdown). The 0.3% fee per fill (0.6%
round-trip) and the drawdown multiplier both punish churn and giveback, so the
bot stays in BTC (cash) by default and enters only during confirmed,
efficient directional trends.

## Signal and filters (per asset, on closing BTC-quoted ratios)
1. **Warmup and trend alignment.** At least 16 candles; fast EMA (span 8, 2h)
   must exceed slow EMA (span 24, 6h) by at least +0.30%.
2. **Fee-hurdle momentum.** The 3-hour (12-bar) return must clear
   `max(1.2%, 2.5 x 16-bar volatility)`, and the 1-hour (4-bar) return must be
   at least +0.25%.
3. **Trend quality (anti-chop).** The 12-bar Kaufman efficiency ratio
   `|close[t] - close[t-12]| / sum(|diff|)` must be >= 0.40, so noisy
   sideways chop is never entered.
4. **Anti-spike guard.** Bars with a single-candle jump over 3.0% or a
   bearish close (close < 0.997 x open) are skipped.

## Position sizing and ledger safety
- The bot mirrors the rules' `BigInt` pBTC ledger (10^-12 scale, 0.3% fee)
  and tracks pending orders, which settle at the next step's open
  (`t + 900_000 ms`).
- Base size is 30% of total holdings, throttled to 20% when 16-bar volatility
  exceeds 0.5% or the portfolio drawdown exceeds 0.8%.
- A buy is only decided when its spend fits the BTC balance less the buys
  still waiting to fill, with a 2% safety buffer, so buys are never rejected.

## Risk and drawdown guards
- **Hard stop-loss.** Exits 100% if the close falls 1.5% below the fill open.
- **Volatility-scaled trailing stop.** Arms at +1.0% gain from the fill open
  and trails by `clamp(2.2 x vol16, 0.9%, 1.5%)` from the highest close since
  entry.
- **Trend-reversal exit.** After at least 4 bars held, exits if the fast EMA
  falls below 0.999 x the slow EMA with negative 1-hour momentum
  (4-bar return under -0.3%).
- **Portfolio drawdown guard.** Blocks new entries once the portfolio
  drawdown reaches 2.0%, and closes losing positions if it reaches 2.8%.

## Minimum-trade guardrail
Entries with 0 filled trades cannot win a prize. If no trade has filled by
step 282, the bot executes one minimal 20% buy and closes it (100%) on the
following step, so at least one filled trade is guaranteed even in a pure
bear market.
