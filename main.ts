// Pump.fun 6h paper replay bot — bundled-launch ladder.
//
// Studying the dev window's trajectories: the curves that complete are
// usually obvious within their first slots. A handful of wallets buy very
// large clips immediately (real reserve jumps past 12 SOL with at most a
// few distinct buyers, the creator themselves barely buys, and almost
// nothing has been sold), and those curves complete a third to a half of
// the time. Curves that reach the same reserve slowly, through broad
// retail buying and heavy two-way flow, mostly stall and die. So the main
// sleeve only enters that narrow, deep, instant launch shape, and then
// ladders: the per-batch size cap is 1% of the real reserve, so a real
// position is built by buying the cap again each time the reserve makes a
// new high, never by averaging into a stall. Exits are tight — a reserve
// drawdown from the peak, a value stop, or a long stall all cut the
// position and recycle the cash into the next launch. A curve that gets
// near completion is held for the harness close.
//
// A probe sleeve runs tiny 0.012 SOL round trips on liquid young curves
// until 24 distinct mints have completed one, clearing the guardrail
// (20 mints, >=0.01 SOL round trip each) with margin.
//
// Deterministic throughout: no clock, no randomness, ties break on mint.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main sleeve: entry shape ----------------------------------------------
const ENTRY_MIN_REAL = 12; // SOL real reserve, reached almost instantly
const ENTRY_MAX_REAL = 55; // past this even a completer has little left
const ENTRY_MAX_AGE = 40; // slots since creation
const ENTRY_MAX_BUYERS = 9; // distinct buyers so far: a bundle, not a crowd
const ENTRY_MAX_CREATOR_BUY = 0.35; // SOL; creator-led launches dump
const ENTRY_MIN_MAX_BUY = 4; // largest single buy so far, SOL
const ENTRY_MAX_SELL_VOL = 0.6; // SOL sold so far: no distribution yet

// ---- main sleeve: ladder and exits ------------------------------------------
const COIN_BUDGET_BASE = 8; // SOL per coin before profits raise the cap
const ADD_MIN_GAP = 2; // slots between ladder adds on one coin
const ADD_MIN_GROWTH = 1.008; // reserve must be above the last add's reserve
const RESERVE_DROP_EXIT = 0.4; // sell all only on a real break, not a pullback
const STOP_RATIO = 0.45; // sell all if value falls to 45% of cost
const TRAIL_ARM = 1.7;
const TRAIL_KEEP = 0.72;
const STALL_SLOTS = 2200; // no new reserve peak for this long and not winning
const STALL_RATIO = 1.1;
const MAX_HOLD_SLOTS = 4500;
const NEAR_COMPLETE_REAL = 76;
const BUY_SLIPPAGE_BPS = 10000; // bundled launches move >25% inside the 2-slot latency; a tight cap just rejects
const SELL_SLIPPAGE_BPS = 10000;

// ---- probe sleeve ------------------------------------------------------------
const PROBE_TARGET = 24;
const PROBE_SIZE = 0.012;
const PROBE_MIN_REAL = 1.6;
const PROBE_MAX_AGE = 900;
const PROBE_HOLD_SLOTS = 5;

interface Coin {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  creatorBuyVol: number;
  creatorSellVol: number;
  maxBuy: number;
  trades: number;
  peakReal: number;
  peakSlot: number;
  lastReal: number;
  lastTradeSlot: number;
  complete: boolean;
}

interface Position {
  kind: 'main' | 'probe';
  entrySlot: number;
  spentFilled: number;
  spentPending: number;
  lastAddReal: number;
  lastAddSlot: number;
  peakRatio: number;
  exiting: boolean;
  rejectCooldownUntil: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const tradedMints = new Set<string>();
const boughtBig = new Set<string>();
const roundTripped = new Set<string>();
const exitedPeak = new Map<string, number>();

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: slot, creator: '', buyers: new Set(), buyVol: 0, sellVol: 0,
      creatorBuyVol: 0, creatorSellVol: 0, maxBuy: 0, trades: 0, peakReal: 0,
      peakSlot: slot, lastReal: 0, lastTradeSlot: slot, complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function valueSol(state: any, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0;
  const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  return (Number(pos.token_amount) * price) / SOL;
}

function costSol(state: any, mint: string): number {
  const pos = state.positions.get(mint);
  return pos ? Number(pos.cost_lamports) / SOL : 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const caps = state.hello.caps;
    const txFee = Number(state.txFeeLamports()) / SOL;
    let freeCash = Number(state.freeCashLamports()) / SOL;
    const orders: OrderInput[] = [];
    const room = () => caps.max_orders_per_batch - orders.length;

    for (const f of batch.fills) {
      const p = positions.get(f.mint);
      if (f.side === 'buy' && p) {
        p.spentPending = Math.max(0, p.spentPending - Number(f.quote_lamports) / SOL);
        if (f.status === 'filled') p.spentFilled += Number(f.quote_lamports) / SOL;
        if (f.status !== 'filled') p.rejectCooldownUntil = slot + 25;
      }
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) / SOL >= 0.01) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }

    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coinFor(e.mint, e.slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        const amount = Number(e.quote_amount) / SOL;
        const real = Number(e.real_quote_reserves) / SOL;
        c.trades += 1;
        c.lastReal = real;
        c.lastTradeSlot = e.slot;
        if (real > c.peakReal) { c.peakReal = real; c.peakSlot = e.slot; }
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buyVol += amount;
          if (amount > c.maxBuy) c.maxBuy = amount;
          if (e.user === c.creator) c.creatorBuyVol += amount;
        } else {
          c.sellVol += amount;
          if (e.user === c.creator) c.creatorSellVol += amount;
        }
      }
    }

    const held = (mint: string) => state.positions.has(mint);
    const hasPending = (mint: string, side: string) => {
      for (const p of state.pending.values()) if (p.order.side === side && p.order.mint === mint) return true;
      return false;
    };
    const committed = () => {
      const mints = new Set<string>(state.positions.keys());
      for (const p of state.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
      for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
      return mints.size;
    };

    const buy = (mint: string, sol: number, kind: 'main' | 'probe'): boolean => {
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      // stay a hair under the cap: it is re-checked at fill against a moved reserve
      const amount = Math.min(sol, cap * 0.97, freeCash - txFee - 0.05); // always keep exit-fee cash
      if (amount < 0.004 || room() <= 0) return false;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= amount + txFee;
      tradedMints.add(mint);
      let p = positions.get(mint);
      if (!p) {
        p = { kind, entrySlot: slot, spentFilled: 0, spentPending: 0, lastAddReal: 0, lastAddSlot: slot, peakRatio: 0, exiting: false, rejectCooldownUntil: 0 };
        positions.set(mint, p);
      }
      p.spentPending += amount;
      p.lastAddReal = coins.get(mint)?.lastReal ?? p.lastAddReal;
      p.lastAddSlot = slot;
      return true;
    };

    const sell = (mint: string, fraction: number): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || room() <= 0 || hasPending(mint, 'sell')) return false;
      const tokens = fraction >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.floor(fraction * 1000))) / 1000n;
      if (tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      freeCash -= txFee;
      return true;
    };

    // ---- exits first ----
    for (const [mint, p] of [...positions.entries()]) {
      if (!held(mint) && !hasPending(mint, 'buy')) { if (p.kind === 'main') exitedPeak.set(mint, coins.get(mint)?.peakReal ?? 0); positions.delete(mint); continue; }
      if (!held(mint) || hasPending(mint, 'sell')) continue;
      if (p.kind === 'probe') {
        if (slot - p.entrySlot >= PROBE_HOLD_SLOTS && sell(mint, 1)) p.exiting = true;
        continue;
      }
      const c = coins.get(mint);
      const value = valueSol(state, mint);
      const cost = costSol(state, mint);
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio > p.peakRatio) p.peakRatio = ratio;
      const nearComplete = (c?.lastReal ?? 0) >= NEAR_COMPLETE_REAL;
      let exitAll = false;
      if (!nearComplete) {
        if (c && c.peakReal > 0 && c.lastReal < c.peakReal * RESERVE_DROP_EXIT) exitAll = true;
        else if (ratio > 0 && ratio < STOP_RATIO) exitAll = true;
        else if (p.peakRatio >= TRAIL_ARM && ratio < p.peakRatio * TRAIL_KEEP) exitAll = true;
        else if (c && slot - c.peakSlot > STALL_SLOTS && ratio < STALL_RATIO) exitAll = true;
        else if (slot - p.entrySlot > MAX_HOLD_SLOTS && ratio < 2) exitAll = true;
      }
      if (exitAll) { if (sell(mint, 1)) p.exiting = true; continue; }
    }

    // ---- ladder adds: only into fresh reserve highs ----
    const adds: { mint: string; real: number }[] = [];
    for (const [mint, p] of positions.entries()) {
      if (p.kind !== 'main' || p.exiting || !held(mint) || hasPending(mint, 'buy')) continue;
      if (slot < p.rejectCooldownUntil) continue;
      const c = coins.get(mint);
      if (!c || c.complete) continue;
      if (slot - p.lastAddSlot < ADD_MIN_GAP) continue;
      if (c.lastReal < c.peakReal * 0.99) continue; // must be at the high
      if (c.lastReal < p.lastAddReal * ADD_MIN_GROWTH && slot - p.lastAddSlot < 12) continue;
      const cost = costSol(state, mint);
      const ratio = cost > 0 ? valueSol(state, mint) / cost : 1;
      const budget = Math.min(14, COIN_BUDGET_BASE + Math.max(0, ratio - 1) * 2);
      if (p.spentFilled + p.spentPending >= budget) continue;
      adds.push({ mint, real: c.lastReal });
    }
    adds.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of adds) {
      const p = positions.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const cost = costSol(state, mint);
      const ratio = cost > 0 ? valueSol(state, mint) / cost : 1;
      const budget = Math.min(14, COIN_BUDGET_BASE + Math.max(0, ratio - 1) * 2);
      buy(mint, Math.min(cap, budget - p.spentFilled - p.spentPending), 'main');
    }

    // ---- new main entries: the bundled-launch shape ----
    const entries: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || held(mint) || hasPending(mint, 'buy')) continue;
      const c = coins.get(mint)!;
      if (c.complete) continue;
      const reentryPeak = exitedPeak.get(mint);
      if (reentryPeak !== undefined) {
        // second chance only on a fresh high well above where we left
        if (c.lastReal < Math.max(18, reentryPeak * 1.08) || c.lastReal > ENTRY_MAX_REAL) continue;
        if (c.lastReal < c.peakReal * 0.99) continue;
        if (c.sellVol > c.buyVol * 0.5) continue;
        entries.push({ mint, score: c.lastReal / 4 });
        continue;
      }
      if (slot - c.createdSlot > ENTRY_MAX_AGE) continue;
      if (c.lastReal < ENTRY_MIN_REAL || c.lastReal > ENTRY_MAX_REAL) continue;
      if (c.buyers.size > ENTRY_MAX_BUYERS) continue;
      if (c.creatorBuyVol > ENTRY_MAX_CREATOR_BUY) continue;
      if (c.maxBuy < ENTRY_MIN_MAX_BUY) continue;
      if (c.sellVol > ENTRY_MAX_SELL_VOL) continue;
      if (c.lastReal < c.peakReal * 0.97) continue;
      entries.push({ mint, score: c.lastReal / Math.max(1, c.buyers.size) });
    }
    entries.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of entries) {
      if (committed() >= caps.max_open_positions) break;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < 0.05) continue;
      buy(mint, cap, 'main');
    }

    // ---- guardrail probes with a leftover slot ----
    const probesOpen = [...positions.values()].filter((p) => p.kind === 'probe' && !p.exiting).length;
    if (roundTripped.size + probesOpen < PROBE_TARGET && probesOpen < 1) {
      const cands: { mint: string; real: number }[] = [];
      for (const mint of touched) {
        if (tradedMints.has(mint) || positions.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.complete || slot - c.createdSlot > PROBE_MAX_AGE) continue;
        if (c.lastReal < PROBE_MIN_REAL || c.lastReal < c.peakReal * 0.92) continue;
        cands.push({ mint, real: c.lastReal });
      }
      cands.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of cands) {
        if (committed() >= caps.max_open_positions) break;
        if (buy(mint, PROBE_SIZE, 'probe')) break;
      }
    }

    if (slot % 2000 === 0) {
      for (const [mint, c] of coins.entries()) {
        if (!positions.has(mint) && slot - c.lastTradeSlot > 6000) coins.delete(mint);
      }
    }
    return orders;
  },
});
