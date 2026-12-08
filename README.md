# EMA 8/24 Kaufman Ledger — Few Trades, Shallow Drawdown

[![Bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/alucardjajang-droid/btcledger-20261208/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard)
[![Reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/alucardjajang-droid/btcledger-20261208/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard)

A deterministic, low-turnover trend-following bot trading ETH, SOL and RAY
against BTC on 15-minute candles. The score is final BTC times one minus the
worst drawdown, so the bot stays in BTC by default and enters only on a
confirmed, efficient uptrend: fast EMA (span 8) above slow EMA (span 24) by at
least +0.30%, a 3-hour return clearing the larger of 1.2% and 2.5x the 16-bar
volatility, a 1-hour return of at least +0.25%, and a 12-bar Kaufman
efficiency ratio of at least 0.40 to stay out of sideways chop.

Buys take 30% of total holdings (20% when volatile or drawn down), fill at the
next candle's open with the 0.3% fee, and every position is guarded by a -1.5%
hard stop, a volatility-scaled trailing stop, a trend-reversal exit and a
portfolio drawdown guard. A minimal forced trade at step 282 guarantees at
least one filled trade. See STRATEGY.md for the full rules.

`main.ts` is zero-dependency, erasable TypeScript (Node 22+). It reads one
candle JSON per line on stdin and writes exactly one decision JSON per line on
stdout — nothing else on either stream.
