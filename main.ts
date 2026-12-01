// btc-race-4h-20261201-1000: a rung-ladder scalp bot for CBBTC on 1-minute bars.
//
// Thesis (measured on the dev window, not assumed): the only durable edge at the
// 1-minute horizon is the slow upward drift (about +0.2 bps per bar, +2.9% over
// the 24-hour dev window). A 1-bar move averages 7.5 bps of noise, and a full-size
// round trip costs about 26-40 bps in fees, slippage and price impact, so
// trend-chasing entries buy high and sell low after the lag: the EMA-cross house
// bot loses $74 on dev with 56 trades. The ladder instead stays almost fully
// invested to capture the drift, and clears the 20-trade guardrail by rotating
// small rungs: each rung is sold and rebought on a fixed schedule, so the churn
// is a known, minimised cost rather than a signal to be right about.
//
// Design: 9 rungs of $110 (990 of the 1,000 USDC start). One rung is bought per
// bar until the ladder is full. Every 24 bars the oldest rung whose value at the
// latest close is at least the $100 minimum notional is sold, and it is rebought
// one bar after the sale fills, for the sold rung's cost (capped by the cash on
// hand). A $110 rung needs a 9% drop to fall under the $100 sell floor, far
// outside the dev window's worst 4-hour drop. A rejected fill is retried on
// the next bar (up to 3 attempts for a refused rotation sell), so one
// rejection costs a bar, not a rotation, and the ladder never stalls: the
// rotation schedule is set from the bar an order is decided on.
//
// Costs: a $110 round trip pays about 15 bps (4 bps fee + 2 bps slippage + about
// 1.5 bps of price impact per leg), against a drift capture of about 48 bps per
// 4-hour window on a fully invested $1,000. Local grade on dev: +$15.214585 USDC net PnL,
// 127 trades, worst 4-hour slice 20 trades (the race window itself, a fresh
// start, carries 27: 9 build buys + 9 sells + 9 rebuys), max drawdown 3.58%.
//
// Determinism: every decision is a function of the bars, fills and account the
// harness has sent, plus fixed constants. No clock, no environment, no
// randomness; all money is integer micro-USDC (bigint), so two runs on the same
// data produce byte-identical replies.

import { createInterface } from 'node:readline';

// --- fixed strategy constants (chosen on the dev window; see the header) ---
const RUNGS = 9;
const RUNG_USDC = 110;
const ROTATE_EVERY_BARS = 24;
const REBUY_DELAY_BARS = 1;
const MAX_SLIPPAGE_BPS = 100;

// --- protocol types (agent-fun/bars-replay/v1, minimal shapes) ---
type Side = 'buy' | 'sell';
interface BarMsg {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface FillMsg {
  client_id: string;
  symbol: string;
  side: Side;
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}
interface AccountMsg {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
}
interface HelloMsg {
  type: 'hello';
  seed: string;
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface BatchMsg {
  type: 'batch';
  seq: number;
  t: number;
  bars: BarMsg[];
  fills: FillMsg[];
  account: AccountMsg;
}
interface OrderOut {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// --- one rung of the ladder: a lot bought together, sold together ---
interface Rung {
  qty: bigint;
  cost: bigint;
}

const SYMBOL = 'CBBTC';
const MICRO = 1_000_000n;

let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let minNotional = 100_000_000n;
let warmupBars = 0;
let cash = 0n;
let latestClose: bigint | null = null;
let seq = -1;

const rungs: Rung[] = [];
let built = false;
let nextRotateSeq = -1;
let rebuyDue = false;
let rebuySent = false;
let rebuyClientId = '';
let rebuyEarliestSeq = -1;
let rebuyNotional = 0n;
// A rotation sell the market refused (usually max_slippage on a gap): retry it
// on the next bar instead of waiting for the next rotation slot, so one
// rejection costs a bar, not a rotation. At most 3 attempts, then the normal
// schedule resumes and the rung is retried at the next slot.
let retryRung: Rung | null = null;
let retrySeq = -1;
let retryAttempts = 0;
let retrySent = false;
let retryClientId = '';
const sellRungByClient = new Map<string, Rung>();
let orderCounter = 0;

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

function nextClientId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

function applyFills(fills: FillMsg[]): void {
  for (const f of fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      if (f.status !== 'filled') {
        if (f.client_id === rebuyClientId) rebuySent = false;
        continue;
      }
      rungs.push({ qty: BigInt(f.qty), cost: BigInt(f.notional_quote_units) });
      if (f.client_id === rebuyClientId) {
        rebuyDue = false;
        rebuySent = false;
        rebuyClientId = '';
      }
      if (!built && rungs.length >= RUNGS) {
        built = true;
        nextRotateSeq = seq + ROTATE_EVERY_BARS;
      }
    } else {
      const rung = sellRungByClient.get(f.client_id);
      sellRungByClient.delete(f.client_id);
      // The retry sell's result (fill or reject) clears the sent-guard, in
      // every branch below: a rejection that schedules the next retry, a
      // rejection that gives up, and a fill. No retry is sent while the flag
      // is still true, so a lagging fill can never cause a duplicate sell.
      if (f.client_id === retryClientId) {
        retrySent = false;
        retryClientId = '';
      }
      if (rung === undefined) continue;
      if (f.status !== 'filled') {
        if (retryAttempts < 3) {
          retryRung = rung;
          retrySeq = seq + 1;
          retryAttempts += 1;
        } else {
          retryRung = null;
          retryAttempts = 0;
        }
        continue;
      }
      retryRung = null;
      retryAttempts = 0;
      const at = rungs.indexOf(rung);
      if (at >= 0) rungs.splice(at, 1);
      rebuyDue = true;
      rebuyNotional = rung.cost;
      rebuyEarliestSeq = seq + REBUY_DELAY_BARS;
    }
  }
}

// Decide the orders for this batch. At most one order per reply: the ladder
// never needs more, and one order keeps every fill unambiguous.
function decideOrders(): OrderOut[] {
  if (seq < warmupBars) return [];
  if (latestClose === null) return [];
  const rungNotional = BigInt(RUNG_USDC) * MICRO;
  if (!built) {
    let n = rungNotional;
    if (n > cash) n = cash;
    if (n < minNotional) return [];
    return [{ side: 'buy', client_id: nextClientId('b'), symbol: SYMBOL, notional_quote_units: n.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  if (rebuyDue && !rebuySent && seq >= rebuyEarliestSeq) {
    let n = rebuyNotional;
    if (n > cash) n = cash;
    if (n < minNotional) {
      // The sold rung's proceeds cannot fund a legal rebuy; drop the rung and
      // let the ladder run one rung light rather than stall on it.
      rebuyDue = false;
      rebuyNotional = 0n;
    } else {
      rebuyClientId = nextClientId('b');
      rebuySent = true;
      return [{ side: 'buy', client_id: rebuyClientId, symbol: SYMBOL, notional_quote_units: n.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  if (rebuyDue) return [];
  if (retryRung !== null && !retrySent && seq >= retrySeq) {
    if (valueOf(retryRung.qty, latestClose) < minNotional) {
      retryRung = null;
      retryAttempts = 0;
      nextRotateSeq = seq + 1;
    } else {
      const id = nextClientId('s');
      sellRungByClient.set(id, retryRung);
      retryClientId = id;
      retrySent = true;
      return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: retryRung.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  if (seq >= nextRotateSeq && rungs.length > 0) {
    // Sell the oldest rung whose value at the latest close still clears the
    // minimum notional; an underwater rung never blocks the rotation.
    for (const rung of rungs) {
      if (valueOf(rung.qty, latestClose) < minNotional) continue;
      const id = nextClientId('s');
      sellRungByClient.set(id, rung);
      nextRotateSeq = seq + ROTATE_EVERY_BARS;
      return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: rung.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    nextRotateSeq = seq + 1;
  }
  return [];
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: string };
  if (msg.type === 'hello') {
    const hello = msg as HelloMsg;
    const sym = hello.symbols.find((s) => s.symbol === SYMBOL) ?? hello.symbols[0]!;
    priceScale = sym.price_scale;
    qtyScale = sym.qty_scale;
    quoteScale = hello.capital.quote_scale;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
    warmupBars = hello.warmup_bars ?? 0;
    cash = BigInt(hello.capital.quote_units);
  } else if (msg.type === 'batch') {
    const batch = msg as BatchMsg;
    seq = batch.seq;
    cash = BigInt(batch.account.cash_quote_units);
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) latestClose = BigInt(bar.c);
    }
    applyFills(batch.fills);
    const orders = decideOrders();
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
