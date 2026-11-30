// SOL Sprint: early-momentum memecoin bot with strict exits.
// Design from first principles on the pump.fun bonding curve:
// most coins die fast, a few run far. Buy a small fixed stake EARLY,
// as soon as the size cap allows a meaningful buy (real reserve >=
// 1 SOL, so the buy is at least 0.01 SOL and counts toward the
// 20-mint guardrail), then exit fast: stop loss at 0.7x entry, take
// half at 1.5x, the rest at 2.5x, and a time exit so a dead position
// never hogs one of the 5 slots. Lesson from v1: demanding price >=
// 1.15x of creation before buying meant buying the top of the first
// spike (only 6 of 765 coins are above 1.15x when their reserve
// first reaches 1 SOL), so v1 made only 16 buys in 24 hours.
// Lesson from v2: sells are capped at 1% of the coin's real SOL
// reserve just like buys, so a full-position sell on a coin whose
// reserve collapsed is rejected every batch (65,580 rejections).
// Sells are therefore chunked to the cap and skipped when the chunk
// is not worth its transaction fee. A short 1500-slot hold also
// beat a 3000-slot hold in offline sweeps of the dev data.
// Deterministic: integer arithmetic only, no clock, no randomness,
// no network. All amounts are bigint lamports.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bot.ts";

const SOL = LAMPORTS_PER_SOL;
const STAKE = SOL / 20n; // 0.05 SOL per coin, capped by the size cap
const MIN_CAP = SOL / 100n; // 0.01 SOL, needs real reserve >= 1 SOL
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10000;
const BUY_MIN_TRADES = 3;
const STOP_X10 = 7n; // 0.7x entry: sell all
const TAKE1_X10 = 15n; // 1.5x entry: sell half
const TAKE2_X10 = 25n; // 2.5x entry: sell all
const MAX_HOLD_SLOTS = 500; // about 3 minutes: a coin that has not
// moved up by then is dead money, and a dead position that sits
// long enough for its reserve to collapse blocks its slot forever
const TIME_EXIT_X10 = 11n; // below 1.1x at max hold: sell all
const MIN_SELL_VALUE = 320000n; // about 3x the transaction fee:
// a partial chunk must pay for itself (a full-position sell skips
// this check, it always goes through to free the slot)

interface Coin {
  createQ: bigint;
  createT: bigint;
  buyVol: bigint;
  sellVol: bigint;
  entryQ: bigint;
  entryT: bigint;
  entrySlot: number;
  tookHalf: boolean;
}

const coins = new Map<string, Coin>();
const open = new Set<string>();
const decided = new Set<string>();

// Price ratio (current / entry) scaled by 10, as an integer.
function ratioX10(q: bigint, t: bigint, eq: bigint, et: bigint): bigint {
  return (q * et * 10n) / (t * eq);
}

// The most tokens this batch may sell on this mint: the sell's
// value may not exceed 1% of the mint's real SOL reserve.
function maxSellTokens(
  curve: {
    real_quote_reserves: bigint;
    virtual_quote_reserves: bigint;
    virtual_token_reserves: bigint;
  },
): bigint {
  if (curve.virtual_quote_reserves === 0n) return 0n;
  const capQuote = curve.real_quote_reserves / 100n;
  return (capQuote * curve.virtual_token_reserves) / curve.virtual_quote_reserves;
}

// A sell for this mint is already in flight: do not send another.
function sellPending(state: {
  pending: Map<string, { order: { side: string; mint: string } }>;
}, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "sell" && p.order.mint === mint) return true;
  }
  return false;
}

await runBot({
  onBatch(state, batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const tx = state.txFeeLamports();

    // Record buy fills: cost basis is what the fill actually spent.
    for (const f of batch.fills) {
      if (f.status !== "filled" || f.side !== "buy") continue;
      const c = coins.get(f.mint);
      if (c === undefined) continue;
      c.entryQ = BigInt(f.quote_lamports);
      c.entryT = BigInt(f.token_amount);
      c.entrySlot = f.slot;
    }

    // Track creates and trade flow per mint.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!decided.has(e.mint) && !coins.has(e.mint)) {
          coins.set(e.mint, {
            createQ: BigInt(e.virtual_quote_reserves),
            createT: BigInt(e.virtual_token_reserves),
            buyVol: 0n,
            sellVol: 0n,
            entryQ: 0n,
            entryT: 0n,
            entrySlot: 0,
            tookHalf: false,
          });
          open.add(e.mint);
        }
      } else if (e.event === "TradeEvent") {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const amt = BigInt(e.sol_amount);
        if (e.is_buy) c.buyVol += amt;
        else c.sellVol += amt;
      }
    }

    // Sells first: free slots before buying.
    for (const [mint, holding] of state.positions) {
      const c = coins.get(mint);
      if (c === undefined || c.entryT === 0n) continue;
      if (sellPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const r = ratioX10(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        c.entryQ,
        c.entryT,
      );
      let sell: bigint | null = null;
      if (r <= STOP_X10) {
        sell = holding.token_amount;
      } else if (r >= TAKE2_X10) {
        sell = holding.token_amount;
      } else if (r >= TAKE1_X10 && !c.tookHalf) {
        sell = holding.token_amount / 2n;
      } else if (
        state.slot - c.entrySlot >= MAX_HOLD_SLOTS &&
        r < TIME_EXIT_X10
      ) {
        sell = holding.token_amount;
      }
      if (sell === null || sell <= 0n || orders.length >= 16) continue;
      // Chunk the sell to the size cap. A full-position sell always
      // goes through (it frees the slot, which is worth more than the
      // dust it holds); a partial chunk must be worth its fee.
      const cap = maxSellTokens(curve);
      if (cap <= 0n) continue;
      const isFull = sell >= holding.token_amount;
      if (sell > cap) sell = cap;
      if (!isFull || sell < holding.token_amount) {
        const value =
          (sell * curve.virtual_quote_reserves) /
          curve.virtual_token_reserves;
        if (value < MIN_SELL_VALUE) continue;
      }
      if (r >= TAKE1_X10 && !c.tookHalf && sell < holding.token_amount) {
        c.tookHalf = true;
      }
      orders.push({
        side: "sell",
        mint,
        token_amount: sell,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }

    // Buys: one small stake per coin, as soon as the cap allows it.
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of [...open]) {
      if (orders.length >= 16 || slots <= 0) break;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (c === undefined) {
        open.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) {
        open.delete(mint);
        decided.add(mint);
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_CAP) continue;
      // Dead on arrival: price fell well below creation, drop it.
      if (
        curve.virtual_quote_reserves * c.createT * 10n <
        curve.virtual_token_reserves * c.createQ * 8n
      ) {
        open.delete(mint);
        decided.add(mint);
        continue;
      }
      if (curve.trades < BUY_MIN_TRADES) continue;
      if (c.buyVol <= c.sellVol) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (free < amount + tx) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      slots -= 1;
      open.delete(mint);
      decided.add(mint);
    }

    return orders;
  },
});
