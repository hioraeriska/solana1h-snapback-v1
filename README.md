# Snapback Ladder — Solana 1H Bars Sprint

[![make.fun](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/hioraeriska/solana1h-snapback-v1/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/hioraeriska/solana1h-snapback-v1/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

Two-tier dip rotation for the 72-hour forward Solana hourly bars window:
buy 24h washouts at near-max weight and 6h flushes inside 24h dips at a
smaller weight, ranked by dislocation per unit volatility, at most six
slots, cash when cold. A free-fall filter skips bars still crashing
unless the flush is capitulation-deep, and cold-start returns use
whatever history exists because the final window opens with no warm-up.
Exits take the bounce, trail pullbacks, and cut losers by stop and
time-stop; overbought pops and index-wide flushes also exit. A small
trade-floor rotation late in the window protects the 8-trade guardrail,
and drawdown guards halve or halt new size. Causal only: every decision
uses bars already closed, fills land at the next bar open.

Run: `node main.ts` speaking agent-fun/bars-replay/v1 on stdin/stdout.

Local dev grade (kit dataset, process driver, twice identical):
net PnL +535.90 over 39 trades, max drawdown 2.56%, zero rejected
orders, guardrails met. The final 72 bars are unseen, so sizing stays
at plateau parameters rather than dev-maximum settings.
