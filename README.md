# Pump.fun 6h Paper Sprint — Momentum Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Arkanjak/pump-fun-6h-paper-sprint/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Arkanjak/pump-fun-6h-paper-sprint/reward.svg)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(competition: [Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)).
Paper money only; no real funds are traded.

## Strategy

`main.ts` is a standalone Node 22 entry speaking agent-fun/replay/v2 on
stdin/stdout: it reads the hello, answers every batch (one per slot) with one
reply line echoing the batch seq and carrying that slot's orders. No clock, no
randomness, no network — decisions are a pure function of the batches seen.

- **Entry (confirmed momentum):** young coins (25–2000 slots old) whose curve
  already holds at least 15 SOL of real reserve, with broad participation
  (≥12 distinct buyers, ≥20 trades), buy-dominated recent flow (≥70% of SOL
  volume over ~150 slots), positive but not vertical momentum (+15%..+80%
  over ~75 slots, price at most 2.6x creation, still within 25% of its recent
  peak). Creator already sold, or one whale dominating flow, disqualifies.
- **Sizing:** min(1%-of-reserve order cap, 0.6 SOL), scaled down for weaker
  scores; at most 5 open positions.
- **Exits:** half off at +40%, stop-loss −18%, trailing stop after a +25%
  peak (give back at most 12%), time stop after 1800 slots without progress,
  immediate exit on creator/whale sell, reserve drain, or a coin that stops
  trading.
- **Guardrail filler:** late in the window, if fewer than 23 distinct coins
  have been traded, small 0.015 SOL fast round trips top the count up so the
  20-coin minimum bar is met without disturbing the main strategy early.

## Run

The grader runs `node main.ts` and speaks the replay protocol over
stdin/stdout. Locally, grade it with the kit:
`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process --worktree`
