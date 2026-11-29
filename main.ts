// Dip-scalp bot for btc-race-4h-20261129-1500 (BTC scalp race on 1-minute bars).
//
// Idea: cbBTC's 1-minute price reverts after a sharp two-bar drop. Buy the dip,
// sell half of the position once it has bounced 20 bps, and let the rest ride to
// +50 bps, a -25 bps stop, or 90 bars. One small ($200) position at a time: at the
// pool depths of this universe a $200 round trip costs ~18 bps while a $1,000 one
// costs ~43 bps, so size — not signal cleverness — is what keeps the trade alive.
//
// Everything is decided from bar closes with exact bigint comparisons. No floats,
// no wall clock, no randomness, no environment reads, no files outside /bot, so
// two runs on the same bars answer byte for byte the same.
//
//   Entry:  close fell >= 14 bps over the last two bars  ->  buy $200.
//   Rung:   close >= entry + 20 bps                     ->  sell the $100 tranche.
//   Exit:   close >= entry + 50 bps, or <= entry - 25 bps, or held 90 bars
//           ->  sell everything left.
//   Cap:    every order carries max_slippage_bps 150 (the next open is the close
//           just seen, so this almost never binds; it only guards a freak gap).
//
// A sell is only treated as done once the held quantity actually drops: if the
// harness rejects an order (a gap past the slippage cap), the bot keeps the
// position and re-decides on the next bar instead of forgetting live funds.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
/** One entry spends $200 (quote units, quote_scale 6). */
const TRADE_NOTIONAL = 200_000_000n;
/** Enter when the close fell this many bps over the last two bars. */
const DIP_BPS = 14n;
/** Sell the first tranche when the close is this many bps above the entry. */
const RUNG_BPS = 20n;
/** Sell the rest at this many bps above the entry. */
const TAKE_BPS = 50n;
/** Sell the rest at this many bps below the entry. */
const STOP_BPS = 25n;
/** Sell the rest after this many bars held, whatever the price. */
const MAX_HOLD_BARS = 90;
/** Slippage cap on every order, measured from the latest close. */
const MAX_SLIPPAGE_BPS = 150;
const BPS = 10_000n;
/** 10^15: the quantity worth $100 at price p is 10^15 / p (qty_scale 8, price_scale 5). */
const TRANCHE_NUM = 1_000_000_000_000_000n;

/** Close at or below this fraction of the close two bars ago is a dip. */
function isDip(now: bigint, twoAgo: bigint): boolean {
  return now * BPS <= twoAgo * (BPS - DIP_BPS);
}

/** Close at or above entry + `bps` (bps of the entry close). */
function atOrAbove(close: bigint, entry: bigint, bps: bigint): boolean {
  return close * BPS >= entry * (BPS + bps);
}

/** Close at or below entry - `bps` (bps of the entry close). */
function atOrBelow(close: bigint, entry: bigint, bps: bigint): boolean {
  return close * BPS <= entry * (BPS - bps);
}

interface Position {
  /** The close the entry was decided on. */
  entry: bigint;
  /** Bars held (batches answered while holding). */
  held: number;
  /** Whether the first ($100) tranche has been confirmed sold. */
  soldFirst: boolean;
  /** The quantity of the first tranche, fixed at entry. */
  trancheQty: bigint;
  /** A rung sell was sent and is awaiting confirmation by a quantity drop. */
  rungSent: boolean;
  /** A full-exit sell was sent and is awaiting confirmation by a quantity drop. */
  exiting: boolean;
  /** Quantity held on the previous batch, for confirming sells. */
  lastQty: bigint;
}

let prevClose: bigint | null = null;
let prevPrevClose: bigint | null = null;
let position: Position | null = null;

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    let orders: (BuyInput | SellInput)[] = [];

    if (position !== null) {
      const held = state.positions.get(SYMBOL);
      const qty = held === undefined ? 0n : held.qty;
      if (qty === 0n) {
        // Nothing held any more (sold, flattened, or the buy was rejected).
        position = null;
      } else {
        // Confirm sells sent on the previous batch by the quantity drop.
        if (position.rungSent) {
          if (qty < position.lastQty) position.soldFirst = true;
          position.rungSent = false;
        }
        if (position.exiting) {
          // Still holding the same quantity: the exit was rejected, retry it.
          position.exiting = false;
        }
        position.lastQty = qty;
        position.held += 1;

        // First tranche: half the position ($100 at the entry close) at +20 bps.
        if (!position.soldFirst && !position.rungSent && atOrAbove(close, position.entry, RUNG_BPS)) {
          const rest = qty - position.trancheQty;
          if (qty > position.trancheQty && state.value(SYMBOL, rest, close) >= minNotional) {
            position.rungSent = true;
            orders = [{ side: "sell", symbol: SYMBOL, qty: position.trancheQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
        // Whole exit: +50 bps take-profit, -25 bps stop, or 90 bars held.
        if (orders.length === 0 && !position.exiting) {
          if (
            atOrAbove(close, position.entry, TAKE_BPS) ||
            atOrBelow(close, position.entry, STOP_BPS) ||
            position.held >= MAX_HOLD_BARS
          ) {
            position.exiting = true;
            orders = [{ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
      }
    }

    // Flat (or just confirmed flat) and a sharp two-bar dip: buy $200.
    if (position === null && orders.length === 0 && prevPrevClose !== null && isDip(close, prevPrevClose)) {
      const notional = state.cash < TRADE_NOTIONAL ? state.cash : TRADE_NOTIONAL;
      if (notional >= minNotional) {
        orders = [{ side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        position = {
          entry: close,
          held: 0,
          soldFirst: false,
          trancheQty: TRANCHE_NUM / close,
          rungSent: false,
          exiting: false,
          lastQty: 0n,
        };
      }
    }

    prevPrevClose = prevClose;
    prevClose = close;
    return orders;
  },
});
