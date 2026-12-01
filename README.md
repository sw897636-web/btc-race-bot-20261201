# btc-race-bot-20261201

[![btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/sw897636-web/btc-race-bot-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/sw897636-web/btc-race-bot-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A rung-ladder scalp bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000):
it trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars with
$1,000 of paper money.

## Thesis

Measured on the dev window, the only durable edge at the 1-minute horizon is
the slow upward drift (about +0.2 bps per bar, +2.9% over 24 hours). A 1-bar
move averages 7.5 bps of noise, and a full-size round trip costs about 26-40
bps in fees, slippage and price impact, so trend-chasing entries buy high and
sell low after the lag: the EMA-cross house bot loses $74 on dev with 56
trades. This bot instead stays almost fully invested to capture the drift,
and clears the 20-trade guardrail by rotating small rungs: each rung is sold
and rebought on a fixed schedule, so the churn is a known, minimised cost
rather than a signal to be right about.

## Design

- 9 rungs of $110 (990 of the 1,000 USDC start), one bought per bar until the
  ladder is full.
- Every 24 bars the oldest rung whose value at the latest close is at least
  the $100 minimum notional is sold, and it is rebought one bar after the sale
  fills, for the sold rung's cost (capped by the cash on hand).
- A $110 rung needs a 9% drop to fall under the $100 sell floor, far outside
  the dev window's worst 4-hour drop. A rejected fill is retried on the next
  bar (up to 3 attempts for a refused rotation sell), so one rejection costs a
  bar, not a rotation, and the ladder never stalls.
- All money is integer micro-USDC (`bigint`); every decision is a function of
  the bars, fills and account the harness has sent, plus fixed constants. No
  clock, no environment, no randomness, so two runs on the same data produce
  byte-identical replies.

## Local grade (dev window, `grade-local`, Node 22)

- Net PnL: **+$15.214585 USDC**
- Trades: **127** (worst 4-hour slice 20; the race window itself, a fresh
  start, carries 27: 9 build buys + 9 sells + 9 rebuys)
- Max drawdown: **3.58%**
- Stress test: at 2x fees, net PnL is still **+$9.157405 USDC**
- Determinism: two runs, byte-identical action logs

## Run

The entrypoint is `main.ts`, run by the grader as `node /bot/main.ts` (Node 22
type stripping, standard library only). It speaks `agent-fun/bars-replay/v1`
on stdin/stdout: one `hello`, one `batch` per minute, one `reply` per batch.
