# Regime-Adaptive Exposure Ladder — Solana 1h Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/didinska21/sol1h-20261221/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/didinska21/sol1h-20261221/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(72-hour forward window, ranked by net PnL against the buy-and-hold house
baseline). Paper money only; no real funds are traded.

## Strategy

Studying recent finished editions of this family showed the baseline is the
real opponent: in down windows near-cash entries won, in strong up windows
nobody beat buy-and-hold. So exposure itself is the main decision:

- Every 12 bars, score the regime from the universe's mean 6h/12h return
  plus 12h breadth, and map it to an exposure ladder:
  5% / 15% / 45% / 90% / 98%.
- Rank assets by volatility-normalized momentum; hold the top five equal
  weight (25% cap), or only a small defensive probe (SOL/WETH/JITOSOL) in
  the lowest regime.
- Start at 50% in a defensive four so an opening rally is not missed.
- 5% no-trade band, hourly 6% stop per position, minimum-trades insurance
  probes late in the window.
