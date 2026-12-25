// Dip Ladder — pump.fun 6H paper sprint bot (hello / batch / orders / slot protocol).
//
// Idea: most fresh pump.fun curves die, so never chase a launch. Wait until a coin
// has proven real demand (deep real SOL reserve, many distinct buyers, steady
// trade flow), then buy the pullback: when price has retraced a healthy band
// from its peak and buyers step back in, take a first tranche; scale in with
// further tranches only if the dip deepens while demand stays intact. Exits are
// mechanical: partial take-profit, a trailing stop on the rest, a hard stop, a
// time stop for coins that go nowhere, and an instant exit if the creator dumps
// or the real reserve collapses. Everything is deterministic: same batches in,
// same orders out, no clock, no randomness, no network, stdlib only.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters
const LAMPORTS = 1_000_000_000;
const MIN_REAL_SOL = 12; // proven demand: real reserve at least this deep
const MIN_TRADES = 35;
const MIN_BUYERS = 22;
const MIN_AGE_SLOTS = 40; // let the launch scramble settle first
const MAX_AGE_SLOTS = 9_000; // ~1h: older curves are somebody else's exit
const DIP_MIN = 0.16; // retrace from peak at least this much ...
const DIP_MAX = 0.48; // ... but not a collapse
const RECOVERY = 1.035; // price must bounce this far off the post-peak low
const BUY_SHARE_MIN = 0.58;
const BIG_BUY_SOL = 0.5; // a whale stepping into the dip is the trigger
const TRANCHE_SOL = [1.0, 1.0, 1.2]; // ladder: first dip, deeper dip, deepest
const DIP_STEP = 0.13; // each extra tranche needs this much more retrace
const MIN_ORDER_SOL = 0.02; // below this the round trip is not worth the fees
const TAKE_PROFIT = 1.3; // sell half here (value / cost)
const TRAIL = 0.86; // then trail the rest at 80% of the best value seen
const HARD_STOP = 0.8; // value / cost: cut it
const TIME_STOP_SLOTS = 650; // ~4 min with no progress: the bounce failed, leave
const STALE_SLOTS = 450; // no trades at all for ~3 min while held: leave
const RESERVE_COLLAPSE = 0.55; // real reserve vs at entry: liquidity leaving
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1_200;

// ------------------------------------------------------------------- types
interface Curve {
  mint: string;
  createdSlot: number;
  creator: string;
  price: number; // lamports per token unit (virtual quote / virtual token)
  realSol: number;
  trades: number;
  buyers: Set<string>;
  peak: number;
  lowAfterPeak: number;
  lastTradeSlot: number;
  complete: boolean;
  flow: { buy: boolean; sol: number }[]; // last trades, newest last
  bigBuySlot: number; // last slot a >= BIG_BUY_SOL buy landed
}

interface Holding {
  mint: string;
  tranches: number;
  firstSlot: number;
  entryDip: number; // retrace fraction when the first tranche went in
  entryRealSol: number;
  bestRatio: number; // best value/cost seen
  tookProfit: boolean;
  pendingBuy: boolean;
  pendingSell: boolean;
  dead: boolean; // creator dumped / curve complete: never re-enter
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ------------------------------------------------------------------- state
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105_000;
let cash = 0;
let orderSeq = 0;
const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pending = new Map<string, Order>();
const blacklisted = new Set<string>();

function curveOf(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: slot, creator: '', price: 0, realSol: 0, trades: 0,
      buyers: new Set(), peak: 0, lowAfterPeak: 0, lastTradeSlot: slot,
      complete: false, flow: [], bigBuySlot: -1,
    };
    curves.set(mint, c);
  }
  return c;
}

function setReserves(c: Curve, vq: string, vt: string, rq: string): void {
  const vQuote = Number(BigInt(vq));
  const vToken = Number(BigInt(vt));
  if (vToken > 0) c.price = vQuote / vToken;
  c.realSol = Number(BigInt(rq)) / LAMPORTS;
  if (c.price > c.peak) {
    c.peak = c.price;
    c.lowAfterPeak = c.price;
  } else if (c.price > 0 && (c.lowAfterPeak === 0 || c.price < c.lowAfterPeak)) {
    c.lowAfterPeak = c.price;
  }
}

function freeCash(): number {
  let free = cash;
  for (const o of pending.values()) {
    if (o.side === 'buy') free -= Number(BigInt(o.quote_lamports ?? '0')) + txFee;
  }
  return free;
}

function openCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const o of pending.values()) if (o.side === 'buy') mints.add(o.mint);
  return mints.size;
}

function buyShare(c: Curve): number {
  let buy = 0;
  let total = 0;
  for (const f of c.flow) {
    total += f.sol;
    if (f.buy) buy += f.sol;
  }
  return total > 0 ? buy / total : 0;
}

// --------------------------------------------------------------- decisions
function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  const maxOrders = caps.max_orders_per_batch;
  const push = (o: Omit<Order, 'client_id'>): boolean => {
    if (orders.length >= maxOrders) return false;
    const full: Order = { ...o, client_id: `o${++orderSeq}` };
    orders.push(full);
    pending.set(full.client_id, full);
    return true;
  };

  // ---- exits first: free the slots before looking for new dips
  for (const h of [...holdings.values()]) {
    const pos = positions.get(h.mint);
    const c = curves.get(h.mint);
    if (!pos || !c || h.pendingSell) continue;
    const value = Number(pos.tokens) * c.price;
    const cost = Number(pos.cost);
    const ratio = cost > 0 ? value / cost : 1;
    if (ratio > h.bestRatio) h.bestRatio = ratio;

    const creatorDumped = blacklisted.has(h.mint);
    const collapsed = h.entryRealSol > 0 && c.realSol < h.entryRealSol * RESERVE_COLLAPSE;
    const stale = slot - c.lastTradeSlot > STALE_SLOTS;
    const timedOut = slot - h.firstSlot > TIME_STOP_SLOTS && ratio < 1.08;
    const stopped = ratio < HARD_STOP;
    const trailed = h.tookProfit && ratio < h.bestRatio * TRAIL;

    if (creatorDumped || collapsed || stale || timedOut || stopped || trailed || c.complete) {
      if (push({ side: 'sell', mint: h.mint, token_amount: pos.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS })) {
        h.pendingSell = true;
      }
      continue;
    }
    if (!h.tookProfit && ratio >= TAKE_PROFIT) {
      const half = pos.tokens / 2n;
      if (half > 0n && push({ side: 'sell', mint: h.mint, token_amount: half.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS })) {
        h.tookProfit = true;
        h.pendingSell = true;
      }
    }
  }

  // ---- entries / ladder adds, best dip first
  interface Candidate { c: Curve; dip: number; tranche: number }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c || c.complete || blacklisted.has(mint) || c.price <= 0 || c.peak <= 0) continue;
    const age = slot - c.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (c.realSol < MIN_REAL_SOL || c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) continue;
    const dip = 1 - c.price / c.peak;
    if (dip < DIP_MIN || dip > DIP_MAX) continue;
    if (c.lowAfterPeak <= 0 || c.price < c.lowAfterPeak * RECOVERY) continue;
    if (buyShare(c) < BUY_SHARE_MIN) continue;
    if (slot - c.bigBuySlot > 25) continue; // need a fresh big buy into the dip

    const h = holdings.get(mint);
    if (h) {
      if (h.dead || h.pendingBuy || h.pendingSell || h.tookProfit) continue;
      if (h.tranches >= TRANCHE_SOL.length) continue;
      // scale in only on a genuinely deeper dip than the first entry
      if (dip < h.entryDip + DIP_STEP * h.tranches) continue;
      candidates.push({ c, dip, tranche: h.tranches });
    } else {
      candidates.push({ c, dip, tranche: 0 });
    }
  }
  candidates.sort((a, b) => b.dip - a.dip || (a.c.mint < b.c.mint ? -1 : 1));

  for (const { c, dip, tranche } of candidates) {
    const isNew = !holdings.has(c.mint);
    if (isNew && openCount() >= caps.max_open_positions) continue;
    const capSol = (c.realSol * caps.max_order_bps_of_real_reserve) / 10_000;
    const wantSol = TRANCHE_SOL[tranche] ?? 0.3;
    const spendSol = Math.min(wantSol, capSol);
    if (spendSol < MIN_ORDER_SOL) continue;
    const lamports = Math.floor(spendSol * LAMPORTS);
    if (freeCash() < lamports + txFee) continue;
    if (!push({ side: 'buy', mint: c.mint, quote_lamports: String(lamports), max_slippage_bps: BUY_SLIPPAGE_BPS })) break;
    if (isNew) {
      holdings.set(c.mint, {
        mint: c.mint, tranches: 0, firstSlot: slot, entryDip: dip,
        entryRealSol: c.realSol, bestRatio: 1, tookProfit: false,
        pendingBuy: true, pendingSell: false, dead: false,
      });
    } else {
      const h = holdings.get(c.mint)!;
      h.pendingBuy = true;
    }
  }
  return orders;
}

// ------------------------------------------------------------------ intake
function onHello(msg: any): void {
  caps = msg.caps ?? caps;
  txFee = Number(BigInt(msg.fees?.base_fee_lamports ?? '5000')) + Number(BigInt(msg.fees?.priority_fee_lamports ?? '100000'));
  cash = Number(BigInt(msg.capital?.lamports ?? '0'));
}

function onBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  // fills resolve pending orders and update ladder bookkeeping
  for (const f of msg.fills ?? []) {
    const o = pending.get(f.client_id);
    if (o) pending.delete(f.client_id);
    const h = holdings.get(f.mint);
    if (!h) continue;
    if (f.side === 'buy') {
      h.pendingBuy = false;
      if (f.status === 'filled') h.tranches += 1;
      else if (h.tranches === 0 && !positions.has(f.mint)) holdings.delete(f.mint);
    } else {
      h.pendingSell = false;
    }
  }
  // account snapshot is the truth for cash and positions
  cash = Number(BigInt(msg.account?.cash_lamports ?? '0'));
  positions.clear();
  for (const p of msg.account?.positions ?? []) {
    positions.set(p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) });
  }
  // a holding with no position and nothing pending is finished; free the slot
  for (const h of [...holdings.values()]) {
    if (!positions.has(h.mint) && !h.pendingBuy && !h.pendingSell) {
      if (h.tranches > 0) blacklisted.add(h.mint); // one ladder per coin, no re-entry churn
      holdings.delete(h.mint);
    }
  }
  for (const m of msg.marks ?? []) {
    const c = curveOf(m.mint, slot);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  const touched = new Set<string>();
  for (const e of msg.events ?? []) {
    touched.add(e.mint);
    const c = curveOf(e.mint, e.slot ?? slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot ?? slot;
      c.creator = e.creator ?? '';
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'TradeEvent') {
      c.trades += 1;
      c.lastTradeSlot = e.slot ?? slot;
      if (e.is_buy) c.buyers.add(e.user);
      const flowSol = Number(BigInt(e.quote_amount ?? '0')) / LAMPORTS;
      if (e.is_buy && flowSol >= BIG_BUY_SOL) c.bigBuySlot = e.slot ?? slot;
      c.flow.push({ buy: !!e.is_buy, sol: flowSol });
      if (c.flow.length > 24) c.flow.shift();
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      // creator selling into strength is the classic rug tell
      const sol = Number(BigInt(e.quote_amount ?? '0')) / LAMPORTS;
      if (!e.is_buy && c.creator && e.user === c.creator && sol >= 0.5) {
        blacklisted.add(e.mint);
        const h = holdings.get(e.mint);
        if (h) h.dead = true;
      }
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  return decide(slot, touched);
}

// -------------------------------------------------------------------- main
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    onHello(msg);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
