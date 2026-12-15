// Pump.fun 6H Paper Sprint entry.
//
// What the dev window taught, the hard way: chasing a fresh curve's first
// pump is a losing trade after the two-slot fill latency -- by the time a
// momentum buy lands, the price has already jumped and the dump is next.
// Every naive variant of that (buy the reserve crossing, buy the breakout,
// buy at creation) bled several percent per trade in local grading.
//
// The least-bad, most repeatable pattern was the opposite posture: an
// established coin (real reserve already in double digits, so there is a
// crowd and an exit), trading well below its own peak, where buying has
// quietly come back -- recent buy volume ahead of sell volume and the price
// lifting off the dip without going vertical. Buy that bounce once, size it
// by the harness cap with a hard ceiling, bank half on the first strong
// push, trail the rest for the occasional runner, and cut everything else
// on a fixed stop or a time stop. No clock, no randomness, no I/O beyond
// the SDK shim: the two grading executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry: dip-bounce on an established curve ------------------------------
/** Real reserve band: enough crowd to exit into, not so late that the
 *  remaining multiple to completion is gone. */
const REAL_MIN_SOL = 12;
const REAL_MAX_SOL = 55;
/** Skip the create-slot chaos; the coin must have lived a couple of minutes. */
const AGE_MIN_SLOTS = 300;
/** Price must sit at least this far below the highest price seen. */
const DIP_MIN = 0.15;
/** Bounce underway over the last ~150 slots, but not a vertical candle. */
const MOM_MIN = 0.01;
const MOM_MAX = 0.35;
/** Recent flow window for buy/sell volume and unique buyers. */
const FLOW_WINDOW_SLOTS = 450;
const FLOW_MIN_BUYERS = 4;
/** The triggering trade itself must not be one whale pump candle. */
const TRIGGER_MAX_SOL = 0.75;
/** Stake ceiling; the 1%-of-reserve order cap usually binds first. */
const STAKE_CAP_SOL = 0.18;
const STAKE_MIN_SOL = 0.05;
const BUY_SLIPPAGE_BPS = 900;
/** Rest a coin after exiting before it can be bought again; cap repeats. */
const REENTRY_COOLDOWN_SLOTS = 1500;
const MAX_ENTRIES_PER_MINT = 2;

// ---- exit -------------------------------------------------------------------
/** Bank half once estimated proceeds reach this multiple of cost. */
const PARTIAL_AT = 1.2;
/** Sell everything at this multiple rather than round-trip a runner. */
const HARD_TP_AT = 2.2;
/** Trail the remainder: leave on this drawdown from the peak multiple... */
const TRAIL_DRAWDOWN = 0.2;
/** ...or back near breakeven, whichever comes first. */
const TRAIL_FLOOR = 1.02;
/** Fixed stop on estimated proceeds versus cost. */
const STOP_AT = 0.9;
/** Time stop (~24 minutes): a bounce that stalls is not a bounce. */
const MAX_HOLD_SLOTS = 1800;
/** No trades on the curve for this long while held: liquidity has left. */
const STALE_SLOTS = 900;
const SELL_SLIPPAGE_BPS = 2200;

// ---- pacing / guardrail -----------------------------------------------------
// The bar needs round trips of >= 0.01 SOL on >= 20 distinct coins. If the
// window is quiet and the pace is short late, entry filters step down
// rather than failing the bar outright.
const PACE_STEP1_SLOT = 18000; // ~2h in
const PACE_STEP1_NEED = 14;
const PACE_STEP2_SLOT = 36000; // ~4h in
const PACE_STEP2_NEED = 22;

interface FlowTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintWatch {
  createdSlot: number | null;
  peakPrice: number;
  lastTradeSlot: number;
  /** Sparse (slot, price) snapshots for the momentum lookback. */
  snaps: { slot: number; price: number }[];
  flow: FlowTick[];
  entries: number;
  cooldownUntil: number;
  buyInFlight: boolean;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  partialDone: boolean;
}

const watch = new Map<string, MintWatch>();
const held = new Map<string, Held>();
const closedMints = new Set<string>();
let firstSlot: number | null = null;

function watchOf(mint: string): MintWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = {
      createdSlot: null,
      peakPrice: 0,
      lastTradeSlot: -1,
      snaps: [],
      flow: [],
      entries: 0,
      cooldownUntil: 0,
      buyInFlight: false,
    };
    watch.set(mint, w);
  }
  return w;
}

/** Estimated net SOL proceeds of selling `tokens` into the curve now, after
 *  the 95+30 bps curve fees and one transaction fee. Constant-product math
 *  on the virtual reserves, mirroring the harness fill two slots later. */
function sellProceedsSol(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
  txFee: bigint,
): number {
  if (tokens <= 0n || virtualToken <= 0n) return 0;
  const gross = (Number(virtualQuote) * Number(tokens)) / (Number(virtualToken) + Number(tokens));
  return (gross * 0.9875 - Number(txFee)) / SOL;
}

/** Price about `back` slots ago from the sparse snapshots, or null. */
function priceAgo(w: MintWatch, slot: number, back: number): number | null {
  const target = slot - back;
  for (let i = w.snaps.length - 1; i >= 0; i--) {
    if (w.snaps[i].slot <= target) return w.snaps[i].price;
  }
  return null;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();

    for (const f of batch.fills) {
      const w = watch.get(f.mint);
      if (f.side === 'buy') {
        if (w !== undefined) w.buyInFlight = false;
        if (f.status !== 'filled' && w !== undefined && w.entries > 0) w.entries -= 1;
      }
      if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
        closedMints.add(f.mint);
        held.delete(f.mint);
        if (w !== undefined) w.cooldownUntil = batch.slot + REENTRY_COOLDOWN_SLOTS;
      }
    }

    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, { entrySlot: batch.slot, peakRatio: 1, partialDone: false });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry --------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (curve === undefined || h === undefined || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const ratio =
        sellProceedsSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount, txFee) /
        costSol;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const w = watch.get(mint);
      const lastTrade = w === undefined ? h.entrySlot : w.lastTradeSlot;
      const age = batch.slot - h.entrySlot;

      let sellTokens: bigint | null = null;
      if (ratio >= HARD_TP_AT) {
        sellTokens = pos.token_amount;
      } else if (!h.partialDone && ratio >= PARTIAL_AT) {
        sellTokens = pos.token_amount / 2n;
        h.partialDone = true;
        h.peakRatio = ratio; // trail measures the runner from here
      } else if (h.partialDone && (ratio <= h.peakRatio * (1 - TRAIL_DRAWDOWN) || ratio <= TRAIL_FLOOR)) {
        sellTokens = pos.token_amount;
      } else if (ratio <= STOP_AT) {
        sellTokens = pos.token_amount;
      } else if (age >= MAX_HOLD_SLOTS) {
        sellTokens = pos.token_amount;
      } else if (batch.slot - lastTrade >= STALE_SLOTS && age >= STALE_SLOTS) {
        sellTokens = pos.token_amount;
      }
      if (sellTokens !== null && sellTokens > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: sellTokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entry filters, with pacing relief late in a quiet window ---------
    const done = closedMints.size + state.committedPositionCount();
    let realMin = REAL_MIN_SOL;
    let dipMin = DIP_MIN;
    let stakeMin = STAKE_MIN_SOL;
    if (elapsed >= PACE_STEP2_SLOT && done < PACE_STEP2_NEED) {
      realMin = 4;
      dipMin = 0.05;
      stakeMin = 0.02;
    } else if (elapsed >= PACE_STEP1_SLOT && done < PACE_STEP1_NEED) {
      realMin = 6;
      dipMin = 0.08;
      stakeMin = 0.035;
    }

    const cashSol = Number(state.cash) / SOL;
    const stakeCap = cashSol < 7 ? STAKE_CAP_SOL / 2 : STAKE_CAP_SOL;
    const entriesOpen = cashSol >= 5.5 || realMin < REAL_MIN_SOL;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();

    for (const e of batch.events) {
      const w = watchOf(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;

      const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      if (price > w.peakPrice) w.peakPrice = price;
      w.lastTradeSlot = e.slot;
      const lastSnap = w.snaps[w.snaps.length - 1];
      if (lastSnap === undefined || e.slot - lastSnap.slot >= 15) {
        w.snaps.push({ slot: e.slot, price });
        while (w.snaps.length > 0 && w.snaps[0].slot < e.slot - 900) w.snaps.shift();
      }
      w.flow.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
      });
      while (w.flow.length > 0 && w.flow[0].slot < e.slot - FLOW_WINDOW_SLOTS) w.flow.shift();

      if (!entriesOpen || slotsFree <= 0) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) continue;
      if (!e.is_buy) continue;
      if (w.buyInFlight || w.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (e.slot < w.cooldownUntil) continue;
      if (state.positions.has(e.mint)) continue;
      if (w.createdSlot === null || e.slot - w.createdSlot < AGE_MIN_SLOTS) continue;

      const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (realSol < realMin || realSol > REAL_MAX_SOL) continue;
      if (w.peakPrice <= 0 || price > w.peakPrice * (1 - dipMin)) continue;
      const triggerSol = Number(BigInt(e.quote_amount)) / SOL;
      if (triggerSol > TRIGGER_MAX_SOL) continue;

      const ago = priceAgo(w, e.slot, 150);
      if (ago === null || ago <= 0) continue;
      const mom = price / ago - 1;
      if (mom < MOM_MIN || mom > MOM_MAX) continue;

      let buyVol = 0;
      let sellVol = 0;
      const buyers = new Set<string>();
      for (const t of w.flow) {
        if (t.isBuy) {
          buyVol += t.sol;
          buyers.add(t.user);
        } else {
          sellVol += t.sol;
        }
      }
      if (buyVol <= sellVol || buyers.size < FLOW_MIN_BUYERS) continue;

      const cap = state.maxBuyLamports(e.mint);
      const stake = Math.min(stakeCap, (Number(cap) / SOL) * 0.98);
      if (stake < stakeMin) continue;
      const quote = BigInt(Math.floor(stake * SOL));
      if (quote <= 0n || freeCash < quote + txFee) continue;

      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: quote,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      w.entries += 1;
      w.buyInFlight = true;
      slotsFree -= 1;
      freeCash -= quote + txFee;
    }

    return orders;
  },
});
