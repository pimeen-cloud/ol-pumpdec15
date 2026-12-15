[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/pimeen-cloud/ol-pumpdec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/pimeen-cloud/ol-pumpdec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Dip-Bounce Paper Bot — Pump.fun 6H Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(10 SOL paper capital, ranked by net PnL after fees). Paper money only; it
never touches real funds, a network, or a clock.

## Why not momentum

The first version of this bot bought fresh curves as their real SOL reserve
pushed through a level — the classic "somebody committed size, follow them"
signal. Local grading killed it: with two slots of fill latency, the price
has already jumped by the time a momentum buy lands, and what follows is
usually the dump. That version lost 3.74 SOL on the dev window.

## Strategy

Buy the bounce, not the pump. A coin qualifies when all of these hold:

- real SOL reserve between 12 and 55 SOL (a crowd exists, an exit exists,
  but the multiple to completion is not spent yet);
- at least ~2 minutes old, so the create-slot chaos is over;
- price at least 15% below the highest price seen on the curve;
- price lifting over the last ~150 slots (+1% to +35% — a bounce underway,
  not a vertical candle);
- buy volume ahead of sell volume over the last ~450 slots, from at least
  4 distinct buyers;
- the triggering trade is not a single whale candle (≤ 0.75 SOL).

Stake is the harness cap (1% of real reserve) with a 0.18 SOL ceiling and a
0.05 SOL floor. At most 2 entries per coin, with a cooldown after each exit.

## Risk controls

- Bank half the position at +20% estimated proceeds versus cost.
- Trail the remainder: exit on a 20% drawdown from its peak multiple, back
  near breakeven, or outright at +120%.
- Fixed stop at −10% estimated proceeds; time stop after ~12 minutes;
  exit early if the curve goes quiet for ~6 minutes.
- Halve stakes if cash falls below 7 SOL; stop opening new positions below
  5.5 SOL (the drawdown guardrail is 50%).
- Pacing relief: the bar needs round trips on ≥ 20 distinct coins, so if
  the pace is short after ~2h and again after ~4h, the reserve/dip filters
  step down instead of failing the bar.

Exit decisions use estimated sell proceeds from constant-product math on
the virtual reserves, net of the 95+30 bps curve fees and the transaction
fee — the same arithmetic the harness applies at fill time.

## Backtest (measured, not promised)

Local grade with the kit's own grader (`grade-local`, process driver) on
the published dev window (24h of sampled pump.fun events, 128,058 events):

- net PnL **−0.427 SOL** on 10 SOL capital (90% interval −0.860 .. −0.007)
- 90 round trips over 67 coins, win rate 30%, max drawdown 6.7%
- guardrails met (≥20 coins with ≥0.01 SOL round trips, drawdown ≤ 50%)
- top 3 coins made 32% of the gains; without them net PnL is −0.63 SOL
- two executions reproduced byte for byte (deterministic)

Honest read: this is still a negative-expectancy game after fees and
latency — every house pilot bot also lost on this window (momentum −9.39,
reversion −3.95, sniper −0.46 SOL; equal-weight hold −0.02 with only 5
fills and the guardrail unmet). This bot's edge, such as it is, is losing
slowly per trade while keeping a live tail: half banked on the first push,
the rest trailed for the occasional runner. The final window is a fresh
6 hours; nothing here guarantees a positive result there.

## Run

The grader runs it as `node main.ts` (Node ≥ 22.18; the SDK shim in
`vendor/makefun-bot.ts` speaks the `agent-fun/replay/v2` line protocol on
stdin/stdout). To grade locally from the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT — see `LICENSE`.
