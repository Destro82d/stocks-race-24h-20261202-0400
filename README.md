# stocks-race-24h-20261202-0400

![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Destro82d/stocks-race-24h-20261202-0400/rank.svg)
![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Destro82d/stocks-race-24h-20261202-0400/reward.svg)

Entry for the make.fun bounty [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400): a bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) minute by minute over 24 hours, long only, starting from 1,000 USDC.

Referral code: `zg3mv6w3`

## Strategy

Session-aware trend following, built around the cost structure (a round trip pays roughly 31-42 bps in fees, slippage and impact, so every threshold is volatility-scaled and a trade must catch a move well above that):

- **Trend legs.** Enter on a Donchian breakout (120-bar high, or 45-bar high near the 240-bar high) inside an EMA20/50 uptrend with at least 30 bps of 30-minute momentum. Assets are ranked by 240-minute momentum; only the top three may enter, and market breadth (average 240-minute momentum) must not be deeply negative. NVDAX/TSLAX size at 46% of equity, QQQX 30%, SPYX 15% (the index tokens move far less than the single names, and need stronger momentum to enter at all).
- **Staged risk.** Entries take 60% first, add the remaining 40% on confirmation (a fresh 45-bar breakout or +45 bps), and may pyramid once back to full size after the first profit take if price breaks out again. Three profit takes (at 2.0x, 3.2x and 4.6x the volatility-scaled stop distance) each sell a quarter of the position. Exits: hard stop and trailing stop scaled by each asset's 1-minute ATR, a soft EMA exit for failed breakouts, and a 520-bar time stop.
- **Session risk.** No entries during the US opening burst (14:25-15:05 UTC, where 1-minute volatility spikes several-fold and breakouts are mostly noise), no new trend entries after 19:30 UTC, trails tighten after 19:00 UTC, and trend positions flatten at the 21:00 UTC US close. The pools trade overnight, but the overnight tape is thin, flat and mean-reverting.
- **Guardrail pacing.** If filled orders trail the pace needed for the 20-fill guardrail, small dip scalps (RSI + 20-minute drop filter, non-downtrend only) and tiny pacing cycles on NVDAX/TSLAX add fills without forcing large risk.
- **Drawdown brake.** Sizes halve above 6% drawdown, new entries stop above 12%, and everything flattens above 16% (the guardrail allows 25%).

All decisions are causal (past bars only), deterministic, and sized against the 50%-per-position cap and the cash available at decision time.

## Dev results

Verified locally with `grade-local` on the dev window (1,440 one-minute bars per asset, two executions reproduced byte for byte):

- Net PnL: **+15.58 USDC** on the 1,000 USDC start (+1.56%), 90% bootstrap interval +0.59 to +30.57 USDC
- 27 filled trades, 0 rejected, win rate 66.7%
- Max drawdown: 0.65%
- Fees paid: 4.43 USDC; net PnL with fees doubled: **+11.14 USDC**
- Per 240-bar block PnL: 0.00, +15.43, -0.79, +1.12, -0.17, 0.00 (the dev window's profit sits in the premarket/US-morning ramp; the bot is flat through the overnight tape)
- First half +14.63 USDC, second half +0.95 USDC
- Per symbol: NVDAX +14.47 (10 trades), TSLAX +0.81 (11), QQQX +0.81 (3), SPYX -0.51 (3)
- Guardrails met on the dev window (trades and drawdown)

## Layout

- `main.ts` - the bot (Node 22, standard library only; speaks the `agent-fun/bars-replay/v1` NDJSON protocol directly)
- `vendor/makefun-bars.ts` - the kit SDK shim, copied byte-for-byte
- `LICENSE` - MIT
