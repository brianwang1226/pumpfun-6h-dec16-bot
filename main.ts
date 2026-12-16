// Pump.fun 6H paper sprint bot (Dec 16 entry).
//
// Idea: most new bonding curves die quietly; the ones that pay show a short
// burst where many different wallets buy at once and sellers stay a minority.
// This bot waits for that burst, buys a modest slice (never more than the
// per-order reserve cap, never concentrated in one coin), then exits
// mechanically: take profit, trailing give-back, hard stop, or time stop.
// One shot per coin, at most five positions, so a single rug cannot sink
// the 10 SOL bankroll and the round-trip guardrail is met by breadth.

import { createInterface } from 'node:readline';

const SOL = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const STAKE_SOL = 0.36; // target spend per entry
const MIN_STAKE_SOL = 0.03; // below this the fees eat the trade
const MAX_POSITIONS = 5;
const WINDOW_SLOTS = 90; // burst look-back (~90 seconds of slots)
const MIN_BUYERS = 8; // distinct buyers inside the window
const MIN_INFLOW_SOL = 2.5; // gross buy inflow inside the window
const MAX_SELL_SHARE = 0.30; // sell SOL / (buy SOL + sell SOL) in window
const MIN_RISE = 0.10; // price must already be rising across the window
const MAX_EXTENSION = 1.81; // skip coins already up this much from first price
const MIN_REAL_SOL = 3; // curve must hold at least this much real SOL
const MAX_REAL_SOL = 65; // stay clear of near-graduation curves
const TAKE_PROFIT = 0.16;
const TRAIL_ARM = 0.07; // start trailing once up this much
const TRAIL_GIVEBACK = 0.05; // exit if it falls this far below the peak
const STOP_LOSS = -0.08;
const TIME_STOP_SLOTS = 350; // ~17 minutes
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2000;
const ADD_CAP_SOL = 0.3; // pyramid into strength up to this total cost
const ADD_GAP_SLOTS = 120;
const ADD_MIN_RATIO = 0.04;
const EXPECTED_SLOTS = 100_000; // six hours of 400ms slots, roughly

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  creator: string;
  firstPrice: number;
  price: number;
  realSol: number;
  complete: boolean;
  ticks: TradeTick[];
  creatorSoldAt: number; // slot of latest creator sell, -1 if none
  createdSlot: number; // -1 when first seen through a trade
}

interface Holding {
  tokens: bigint;
  costSol: number;
  enteredSlot: number;
  peakRatio: number;
  lastAddSlot: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const attempted = new Set<string>(); // one shot per coin, win or lose
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingSells = new Map<string, string>(); // client_id -> mint
let cashSol = 10;
let firstSlot = -1;
let orderSeq = 0;
let roundTrips = 0;

function priceOf(virtualSol: string, virtualTokens: string): number {
  const vs = Number(BigInt(virtualSol)) / SOL;
  const vt = Number(BigInt(virtualTokens));
  return vt > 0 ? vs / vt : 0;
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: '',
      firstPrice: 0,
      price: 0,
      realSol: 0,
      complete: false,
      ticks: [],
      creatorSoldAt: -1,
      createdSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < c.ticks.length && c.ticks[drop].slot < cutoff) drop++;
  if (drop > 0) c.ticks.splice(0, drop);
}

interface Burst {
  buyers: number;
  inflow: number;
  sellShare: number;
  rise: number;
}

function burstOf(c: Coin): Burst {
  const buyers = new Set<string>();
  let inflow = 0;
  let outflow = 0;
  for (const t of c.ticks) {
    if (t.buy) {
      inflow += t.sol;
      buyers.add(t.user);
    } else {
      outflow += t.sol;
    }
  }
  const total = inflow + outflow;
  const first = c.ticks.length > 0 ? c.ticks[0].price : c.price;
  return {
    buyers: buyers.size,
    inflow,
    sellShare: total > 0 ? outflow / total : 1,
    rise: first > 0 ? c.price / first - 1 : 0,
  };
}

// Late in the window, if breadth is short of the guardrail, loosen the gate
// so the entry still qualifies; early on, stay picky.
function gate(slot: number): { buyers: number; inflow: number; sellShare: number } {
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const frac = elapsed / EXPECTED_SLOTS;
  if (frac > 0.82 && roundTrips + holdings.size < 26) {
    return { buyers: 4, inflow: 1.0, sellShare: 0.45 };
  }
  if (frac > 0.62 && roundTrips + holdings.size < 22) {
    return { buyers: 6, inflow: 1.6, sellShare: 0.4 };
  }
  return { buyers: MIN_BUYERS, inflow: MIN_INFLOW_SOL, sellShare: MAX_SELL_SHARE };
}

function maybeEnter(c: Coin, slot: number, orders: unknown[]): void {
  if (c.complete || attempted.has(c.mint) || holdings.has(c.mint)) return;
  if (holdings.size + pendingBuys.size >= MAX_POSITIONS) return;
  if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) return;
  if (c.firstPrice > 0 && c.price / c.firstPrice > MAX_EXTENSION) return;
  if (c.creatorSoldAt >= 0 && slot - c.creatorSoldAt <= WINDOW_SLOTS) return;
  prune(c, slot);
  if (c.ticks.length < 8) return;
  const b = burstOf(c);
  const g = gate(slot);
  if (b.buyers < g.buyers || b.inflow < g.inflow) return;
  if (b.sellShare > g.sellShare || b.rise < MIN_RISE) return;

  // The harness caps one reply's buys on a mint at 1% of its real reserve.
  const capSol = c.realSol * 0.01 * 0.98;
  const stake = Math.min(STAKE_SOL, capSol, cashSol * 0.3);
  if (stake < MIN_STAKE_SOL) return;

  attempted.add(c.mint);
  const id = `b${++orderSeq}`;
  pendingBuys.set(id, c.mint);
  orders.push({
    side: 'buy',
    client_id: id,
    mint: c.mint,
    quote_lamports: String(Math.floor(stake * SOL)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
}

function maybeExit(mint: string, slot: number, orders: unknown[]): void {
  const h = holdings.get(mint);
  const c = coins.get(mint);
  if (!h || !c || c.complete || c.price <= 0) return;
  for (const m of pendingSells.values()) if (m === mint) return;

  const valueSol = (Number(h.tokens) * c.price) / 1; // price is SOL per token unit
  const ratio = h.costSol > 0 ? valueSol / h.costSol - 1 : 0;
  if (ratio > h.peakRatio) h.peakRatio = ratio;

  // Pyramid: a position already working may be topped up toward the cost
  // cap, at most once per gap, while the curve keeps absorbing buys.
  if (
    ratio >= ADD_MIN_RATIO &&
    h.costSol < ADD_CAP_SOL &&
    slot - h.lastAddSlot >= ADD_GAP_SLOTS &&
    ![...pendingBuys.values()].includes(mint)
  ) {
    const stake = Math.min(c.realSol * 0.0098, ADD_CAP_SOL - h.costSol, cashSol * 0.3);
    if (stake >= 0.03) {
      const id = `b${++orderSeq}`;
      pendingBuys.set(id, mint);
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: String(Math.floor(stake * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      h.lastAddSlot = slot;
    }
  }
  const heldSlots = slot - h.enteredSlot;
  const trailing =
    h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio - TRAIL_GIVEBACK;
  const shouldSell =
    ratio >= TAKE_PROFIT ||
    ratio <= STOP_LOSS ||
    trailing ||
    (heldSlots >= TIME_STOP_SLOTS && ratio < 0.1) ||
    heldSlots >= TIME_STOP_SLOTS * 12; // hard cap: never lock a slot forever
  if (!shouldSell) return;

  const id = `s${++orderSeq}`;
  pendingSells.set(id, mint);
  orders.push({
    side: 'sell',
    client_id: id,
    mint,
    token_amount: h.tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
}

function handleBatch(batch: any): unknown[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: unknown[] = [];

  // Fills first: clear pending, stamp entries, count finished round trips.
  for (const f of batch.fills ?? []) {
    if (pendingBuys.delete(f.client_id) && f.status === 'filled') {
      const prev = holdings.get(f.mint);
      if (prev) {
        prev.tokens += BigInt(f.token_amount);
        prev.costSol += Number(BigInt(f.quote_lamports)) / SOL;
        prev.lastAddSlot = slot;
      } else {
        holdings.set(f.mint, {
          tokens: BigInt(f.token_amount),
          costSol: Number(BigInt(f.quote_lamports)) / SOL,
          enteredSlot: slot,
          peakRatio: 0,
          lastAddSlot: slot,
        });
      }
    }
    if (pendingSells.delete(f.client_id) && f.status === 'filled') {
      if (holdings.delete(f.mint)) roundTrips++;
    }
    if (typeof f.client_id === 'string' && f.client_id.startsWith('_')) {
      if (holdings.delete(f.mint)) roundTrips++;
    }
  }

  // Account truth: cash and any position the fills did not explain.
  if (batch.account) {
    cashSol = Number(BigInt(batch.account.cash_lamports)) / SOL;
    const seen = new Set<string>();
    for (const p of batch.account.positions ?? []) {
      seen.add(p.mint);
      const tokens = BigInt(p.token_amount);
      const existing = holdings.get(p.mint);
      if (existing) {
        existing.tokens = tokens;
        existing.costSol = Number(BigInt(p.cost_lamports)) / SOL;
      } else if (tokens > 0n) {
        holdings.set(p.mint, {
          tokens,
          costSol: Number(BigInt(p.cost_lamports)) / SOL,
          enteredSlot: slot,
          peakRatio: 0,
          lastAddSlot: slot,
        });
      }
    }
    for (const mint of [...holdings.keys()]) {
      if (!seen.has(mint) && ![...pendingSells.values()].includes(mint)) {
        holdings.delete(mint);
      }
    }
  }

  // Marks refresh reserves for held coins between their own trades.
  for (const m of batch.marks ?? []) {
    const c = coinFor(m.mint);
    c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    c.realSol = Number(BigInt(m.real_quote_reserves)) / SOL;
    if (c.firstPrice === 0) c.firstPrice = c.price;
  }

  const touched: Coin[] = [];
  for (const ev of batch.events ?? []) {
    if (ev.event === 'CreateEvent') {
      const c = coinFor(ev.mint);
      c.creator = ev.creator ?? '';
      c.createdSlot = ev.slot ?? slot;
      c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      c.firstPrice = c.price;
      c.realSol = 0;
    } else if (ev.event === 'TradeEvent') {
      const c = coinFor(ev.mint);
      if (!c.creator) c.creator = ev.creator ?? '';
      c.price = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      c.realSol = Number(BigInt(ev.real_quote_reserves)) / SOL;
      if (c.firstPrice === 0) c.firstPrice = c.price;
      const sol = Number(BigInt(ev.quote_amount ?? ev.sol_amount)) / SOL;
      c.ticks.push({
        slot: ev.slot ?? slot,
        buy: !!ev.is_buy,
        sol,
        user: ev.user ?? '',
        price: c.price,
      });
      if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
      if (!ev.is_buy && c.creator && ev.user === c.creator) {
        c.creatorSoldAt = ev.slot ?? slot;
      }
      touched.push(c);
    } else if (ev.event === 'CompleteEvent') {
      coinFor(ev.mint).complete = true;
    }
  }

  for (const mint of [...holdings.keys()]) maybeExit(mint, slot, orders);
  // Only coins that just traded can newly qualify; check the freshest first.
  for (let i = touched.length - 1; i >= 0; i--) {
    if (orders.length >= 12) break;
    maybeEnter(touched[i], slot, orders);
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'batch') {
    const orders = handleBatch(msg);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n',
    );
  }
  // hello / done need no reply
}
