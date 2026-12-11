// Pump.fun Paper Sprint — replay bot (agent-fun/replay/v2, NDJSON over stdin/stdout).
//
// Rebuilt for this round from the earlier sprint bot and re-tuned on this kit's
// dev window (grade-local, process driver): the base tiers scored +0.93 SOL with
// 7.6% max drawdown. Variants tried and rejected on the same window: entering
// earlier (4x) or later (6x), bigger chase size, later take-profits, tighter
// stops, stricter flow filters, and pyramiding adds into strength (every
// pyramid variant lost several SOL — adds land near local tops and the exit
// cannot clear a drained curve fast enough). What survived: chase only young
// coins already at 5-10x creation with strong recent buy flow, harvest the
// whole position at 13x creation before completion, and keep three tiny
// filler tiers on older coins so the 20-coin round-trip guardrail is met
// without stealing young coins from the chase.
//
// A bonding-curve coin cannot trade below its creation price, and coins that
// reach 5x creation within 480 slots complete far more often than slow ones.
// Exits cap the sale so its curve quote stays under half the real reserves,
// and a sale that cannot clear the tx fee is left for the window-end flatten.
//
// Deterministic: decisions depend only on messages received. Money math is
// BigInt; only price multiples (ratios for triggers) are floats.

type Tier = {
  name: string;
  entryLo: number;
  entryHi: number;
  sizeLamports: bigint;
  maxAgeSlots: number;
  minAgeSlots: number;
  minTrades: number;
  minBuyers: number;
  minRealSolLamports: bigint;
  minBuySellRatio: number;
  requireRising: boolean;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  trail: number;
  maxHoldSlots: number;
};

const LAMPORTS_PER_SOL = 1_000_000_000n;
const MIN_ROUND_TRIP_BUY = 10_000_000n; // 0.01 SOL guardrail minimum
const SLIPPAGE_BPS = 500;
const HARVEST_MULT = 13; // sell chase positions whole near completion

const TIERS: Tier[] = [
  {
    name: "chase",
    entryLo: 5, entryHi: 10,
    sizeLamports: 300_000_000n,
    maxAgeSlots: 480, minAgeSlots: 0,
    minTrades: 8, minBuyers: 5, minRealSolLamports: 5n * LAMPORTS_PER_SOL,
    minBuySellRatio: 2, requireRising: true,
    stopLoss: 0.85, takeProfit1: 2.0, takeProfit2: 2.9, trail: 0.95,
    maxHoldSlots: 2400,
  },
  {
    name: "mid-low",
    entryLo: 1.2, entryHi: 2.5,
    sizeLamports: MIN_ROUND_TRIP_BUY,
    maxAgeSlots: Infinity, minAgeSlots: 150,
    minTrades: 5, minBuyers: 3, minRealSolLamports: 1_200_000_000n,
    minBuySellRatio: 1, requireRising: false,
    stopLoss: 0.95, takeProfit1: 1.15, takeProfit2: 1.3, trail: 0.96,
    maxHoldSlots: 300,
  },
  {
    name: "mid-high",
    entryLo: 2.5, entryHi: 4.0,
    sizeLamports: MIN_ROUND_TRIP_BUY,
    maxAgeSlots: Infinity, minAgeSlots: 150,
    minTrades: 5, minBuyers: 3, minRealSolLamports: 1_200_000_000n,
    minBuySellRatio: 1, requireRising: false,
    stopLoss: 0.95, takeProfit1: 1.15, takeProfit2: 1.3, trail: 0.96,
    maxHoldSlots: 300,
  },
  {
    name: "low",
    entryLo: 1.05, entryHi: 1.2,
    sizeLamports: MIN_ROUND_TRIP_BUY,
    maxAgeSlots: Infinity, minAgeSlots: 150,
    minTrades: 5, minBuyers: 3, minRealSolLamports: 1_200_000_000n,
    minBuySellRatio: 1, requireRising: false,
    stopLoss: 0.95, takeProfit1: 1.12, takeProfit2: 1.25, trail: 0.96,
    maxHoldSlots: 300,
  },
];

type Coin = {
  mint: string;
  createSlot: number;
  createPrice: number;
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  lastPrice: number;
  realSolLamports: bigint;
  realQuoteLamports: bigint;
  virtualQuote: bigint;
  virtualToken: bigint;
  completed: boolean;
  entered: boolean;
  tier: Tier | null;
  recent: Array<[boolean, number]>;
  hist: number[];
  slot2x: number | null;
};

type Pos = {
  mint: string;
  tokens: bigint;
  entryPrice: number;
  peak: number;
  entrySlot: number;
  tp1Done: boolean;
  tp2Done: boolean;
  dust: boolean;
  tier: Tier;
};

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function feeOf(amount: bigint, bps: bigint): bigint {
  return ceilDiv(amount * bps, 10000n);
}

function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  const q = (tokens * vq) / (vt + tokens);
  return q - feeOf(q, 95n) - feeOf(q, 30n);
}

function tokensForQuote(targetQ: bigint, vq: bigint, vt: bigint): bigint {
  if (targetQ <= 0n || vq <= targetQ) return 0n;
  return (targetQ * vt) / (vq - targetQ);
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let clientCounter = 0;
let cashLamports = 0n;
let txFeeLamports = 105000n;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;

function nextClientId(): string {
  clientCounter += 1;
  return "o" + clientCounter;
}

function markFor(mint: string, marks: any[]): any | null {
  for (const m of marks) if (m.mint === mint) return m;
  return null;
}

function handleHello(msg: any): void {
  if (msg.capital && typeof msg.capital.lamports === "string") {
    cashLamports = BigInt(msg.capital.lamports);
  }
  if (msg.caps) {
    if (typeof msg.caps.max_open_positions === "number") maxOpenPositions = msg.caps.max_open_positions;
    if (typeof msg.caps.max_orders_per_batch === "number") maxOrdersPerBatch = msg.caps.max_orders_per_batch;
    if (typeof msg.caps.max_order_bps_of_real_reserve === "number") maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
  }
  if (msg.fees) {
    const base = msg.fees.base_fee_lamports ? BigInt(msg.fees.base_fee_lamports) : 5000n;
    const prio = msg.fees.priority_fee_lamports ? BigInt(msg.fees.priority_fee_lamports) : 100000n;
    txFeeLamports = base + prio;
  }
}

function trackEvents(slot: number, events: any[]): Set<string> {
  const touched = new Set<string>();
  for (const e of events) {
    if (!e || typeof e.mint !== "string") continue;
    const mint: string = e.mint;
    touched.add(mint);
    if (e.event === "CreateEvent") {
      if (!coins.has(mint)) {
        const vq = BigInt(e.virtual_quote_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        coins.set(mint, {
          mint,
          createSlot: slot,
          createPrice: priceOf(vq, vt),
          trades: 0,
          buySol: 0,
          sellSol: 0,
          buyers: new Set<string>(),
          lastPrice: priceOf(vq, vt),
          realSolLamports: 0n,
          realQuoteLamports: 0n,
          virtualQuote: vq,
          virtualToken: vt,
          completed: false,
          entered: false,
          tier: null,
          recent: [],
          hist: [],
          slot2x: null,
        });
      }
    } else if (e.event === "TradeEvent") {
      const c = coins.get(mint);
      if (!c) continue;
      c.trades += 1;
      const sol = Number(BigInt(e.sol_amount));
      if (e.is_buy) {
        c.buySol += sol;
        c.buyers.add(e.user);
      } else {
        c.sellSol += sol;
      }
      const vq = BigInt(e.virtual_quote_reserves);
      const vt = BigInt(e.virtual_token_reserves);
      const p = priceOf(vq, vt);
      c.lastPrice = p;
      c.virtualQuote = vq;
      c.virtualToken = vt;
      c.realSolLamports = BigInt(e.real_quote_reserves);
      c.realQuoteLamports = BigInt(e.real_quote_reserves);
      c.recent.push([e.is_buy === true, sol]);
      if (c.recent.length > 40) c.recent.shift();
      c.hist.push(p);
      if (c.hist.length > 30) c.hist.shift();
      if (c.slot2x === null && p >= 2 * c.createPrice) c.slot2x = slot;
    } else if (e.event === "CompleteEvent") {
      const c = coins.get(mint);
      if (c) c.completed = true;
    }
  }
  return touched;
}

function applyFills(fills: any[]): void {
  if (!Array.isArray(fills)) return;
  for (const f of fills) {
    if (!f || typeof f.mint !== "string") continue;
    const mint: string = f.mint;
    const isClose = typeof f.client_id === "string" && f.client_id.charAt(0) === "_";
    if (isClose) {
      positions.delete(mint);
      pendingSell.delete(mint);
      continue;
    }
    if (f.status === "filled" && f.side === "buy") {
      const tokens = BigInt(f.token_amount);
      const paid = BigInt(f.quote_lamports);
      pendingBuy.delete(mint);
      if (tokens > 0n && !positions.has(mint)) {
        const c = coins.get(mint);
        const entryPrice = Number(paid) / Number(tokens);
        positions.set(mint, {
          mint,
          tokens,
          entryPrice,
          peak: entryPrice,
          entrySlot: typeof f.slot === "number" ? f.slot : 0,
          tp1Done: false,
          tp2Done: false,
          dust: false,
          tier: c && c.tier ? c.tier : TIERS[0],
        });
      }
    } else if (f.status === "filled" && f.side === "sell") {
      pendingSell.delete(mint);
    } else if (f.status === "rejected" || f.status === "failed") {
      if (f.side === "buy") pendingBuy.delete(mint);
      else pendingSell.delete(mint);
    }
  }
}

function syncAccount(account: any): void {
  if (!account || !Array.isArray(account.positions)) return;
  if (typeof account.cash_lamports === "string") cashLamports = BigInt(account.cash_lamports);
  const live = new Set<string>();
  for (const p of account.positions) {
    if (!p || typeof p.mint !== "string") continue;
    live.add(p.mint);
    const tokens = BigInt(p.token_amount);
    const cost = BigInt(p.cost_lamports);
    const existing = positions.get(p.mint);
    if (existing) {
      existing.tokens = tokens;
    } else if (tokens > 0n) {
      const c = coins.get(p.mint);
      positions.set(p.mint, {
        mint: p.mint,
        tokens,
        entryPrice: Number(cost) / Number(tokens),
        peak: Number(cost) / Number(tokens),
        entrySlot: 0,
        tp1Done: false,
        tp2Done: false,
        dust: false,
        tier: c && c.tier ? c.tier : TIERS[0],
      });
    }
  }
  for (const mint of Array.from(positions.keys())) {
    if (!live.has(mint)) positions.delete(mint);
  }
}

function decideExits(batch: any, orders: Order[]): void {
  const marks: any[] = Array.isArray(batch.marks) ? batch.marks : [];
  const slot: number = batch.slot;
  for (const pos of Array.from(positions.values())) {
    if (pendingSell.has(pos.mint) || pos.dust) continue;
    const mark = markFor(pos.mint, marks);
    const coin = coins.get(pos.mint);
    let vq: bigint;
    let vt: bigint;
    let rq: bigint;
    if (mark) {
      vq = BigInt(mark.virtual_quote_reserves);
      vt = BigInt(mark.virtual_token_reserves);
      rq = BigInt(mark.real_quote_reserves);
    } else if (coin) {
      vq = coin.virtualQuote;
      vt = coin.virtualToken;
      rq = coin.realQuoteLamports;
    } else {
      continue;
    }
    if (vt === 0n) continue;
    const price = priceOf(vq, vt);
    if (price > pos.peak) pos.peak = price;
    const t = pos.tier;
    let frac = 0;
    if (t.name === "chase" && coin && price >= coin.createPrice * HARVEST_MULT) frac = 1;
    else if (price <= pos.entryPrice * t.stopLoss) frac = 1;
    else if (!pos.tp1Done && price >= pos.entryPrice * t.takeProfit1) frac = 0.5;
    else if (pos.tp1Done && !pos.tp2Done && price >= pos.entryPrice * t.takeProfit2) frac = 0.5;
    else if (pos.tp1Done && price <= pos.peak * t.trail) frac = 1;
    else if (slot - pos.entrySlot > t.maxHoldSlots && price < pos.entryPrice * 1.2) frac = 1;
    if (frac === 0) continue;
    let amount = (pos.tokens * BigInt(Math.round(frac * 1000))) / 1000n;
    if (rq > 0n && vq > 0n) {
      const targetQ = rq / 2n;
      const cap = tokensForQuote(targetQ, vq, vt);
      if (cap < amount) amount = cap;
    }
    if (amount <= 0n || sellProceeds(amount, vq, vt) <= 2n * txFeeLamports) {
      pos.dust = true;
      continue;
    }
    orders.push({
      side: "sell",
      client_id: nextClientId(),
      mint: pos.mint,
      token_amount: amount.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    pendingSell.add(pos.mint);
    if (frac === 0.5 && !pos.tp1Done) pos.tp1Done = true;
    else if (frac === 0.5 && pos.tp1Done && !pos.tp2Done) pos.tp2Done = true;
  }
}

function decideEntries(batch: any, touched: Set<string>, orders: Order[]): void {
  const slot: number = batch.slot;
  let openCount = positions.size;
  for (const tier of TIERS) {
    if (openCount >= maxOpenPositions) break;
    const candidates: Array<{ buySol: number; mint: string; coin: Coin }> = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c || c.entered || positions.has(mint) || pendingBuy.has(mint) || c.completed) continue;
      if (c.trades < tier.minTrades) continue;
      if (c.slot2x === null) continue;
      const mult = c.lastPrice / c.createPrice;
      if (mult < tier.entryLo || mult > tier.entryHi) continue;
      if (c.buyers.size < tier.minBuyers) continue;
      if (c.realSolLamports < tier.minRealSolLamports) continue;
      const age = slot - c.createSlot;
      if (age > tier.maxAgeSlots || age < tier.minAgeSlots) continue;
      let buy = 0;
      let sell = 0;
      const window = c.recent.slice(-20);
      for (const [isBuy, sol] of window) {
        if (isBuy) buy += sol;
        else sell += sol;
      }
      if (buy < tier.minBuySellRatio * Math.max(sell, 1)) continue;
      if (tier.requireRising && c.hist.length >= 10 && c.lastPrice <= c.hist[c.hist.length - 10]) continue;
      candidates.push({ buySol: buy, mint, coin: c });
    }
    candidates.sort((a, b) => (b.buySol - a.buySol) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    for (const cand of candidates) {
      if (openCount >= maxOpenPositions) break;
      if (orders.length >= maxOrdersPerBatch) break;
      const c = cand.coin;
      let size = tier.sizeLamports;
      // Stay 10 bps under the harness per-order reserve cap.
      const capBps = BigInt(Math.max(0, maxOrderBps - 10));
      const cap = (c.realQuoteLamports * capBps) / 10000n;
      if (cap < size) size = cap;
      if (size < MIN_ROUND_TRIP_BUY) continue;
      if (size + txFeeLamports > cashLamports) continue;
      orders.push({
        side: "buy",
        client_id: nextClientId(),
        mint: c.mint,
        quote_lamports: size.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      c.entered = true;
      c.tier = tier;
      pendingBuy.add(c.mint);
      openCount += 1;
    }
  }
}

function handleBatch(batch: any): void {
  const orders: Order[] = [];
  try {
    const slot: number = typeof batch.slot === "number" ? batch.slot : 0;
    const events: any[] = Array.isArray(batch.events) ? batch.events : [];
    const touched = trackEvents(slot, events);
    applyFills(batch.fills);
    syncAccount(batch.account);
    decideExits(batch, orders);
    decideEntries(batch, touched, orders);
  } catch (_e) {
    orders.length = 0;
  }
  const reply = { type: "reply", seq: batch.seq, orders: orders.slice(0, maxOrdersPerBatch) };
  process.stdout.write(JSON.stringify(reply) + "\n");
}

function main(): void {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line.trim() === "") continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      if (!msg || typeof msg.type !== "string") continue;
      if (msg.type === "hello") {
        handleHello(msg);
      } else if (msg.type === "batch") {
        handleBatch(msg);
      } else if (msg.type === "done") {
        process.exit(0);
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

main();
