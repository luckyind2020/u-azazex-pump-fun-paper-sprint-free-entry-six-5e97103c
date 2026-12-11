// Pump.fun Paper Sprint bot (agent-fun/replay/v2), self-contained, zero imports.
//
// Idea: most pump.fun coins die near creation, but a coin that rockets to
// roughly 5x its creation price within its first few minutes, on dominant buy
// flow, has shown it can attract a crowd. This bot chases only that first
// touch of the 4.5-5.5x band while the coin is still young (entering later in
// the move, or in older coins, tested far worse), in fixed size capped by the
// per-mint reserve limit, and harvests the whole position near 13x (just
// before curve completion), with a hard stop, a trailing exit, a hold timeout
// and a stale-position sweep for the many chases that stall or dump. No
// averaging down and no pyramiding; a mint may be chased again only after a
// filled exit, on fresh flow.
//
// Price on a bonding curve is proportional to virtual_quote / virtual_token
// reserves, so the "multiple" of a coin is that ratio divided by the same ratio
// at creation. Creation reserves are taken from the CreateEvent when seen;
// coins first seen mid-flight fall back to the canonical pump.fun start
// (30 SOL virtual quote against 1.073e9 tokens at 6 decimals).
//
// Deterministic: no clock, no environment, no Math.random. Decisions depend
// only on the hello/batch stream, so two runs produce identical replies.

const LAMPORTS = 1_000_000_000;

// ---- strategy parameters -------------------------------------------------
const ENTRY_MULT_MIN = 4.5; // chase band, lower edge (x creation price)
const ENTRY_MULT_MAX = 5.5; // chase band, upper edge
const HARVEST_MULT = 13; // sell everything at/above this multiple
const HARVEST_GAIN = 3; // ...or when marked value reaches this x cost
const STOP_MULT_FRAC = 0.5; // stop if multiple halves from entry multiple
const STOP_VALUE_FRAC = 0.45; // stop if marked value falls to this x cost
const TRAIL_ARM = 1.35; // trailing exit arms after +35% over entry multiple
const TRAIL_DROP = 0.65; // ...and fires on a 35% fall from the peak multiple
const MAX_AGE_SLOTS = 500; // only chase coins created within ~3 minutes
const MAX_HOLD_SLOTS = 2000; // force-exit after ~13 minutes held
const STALE_SLOTS = 600; // exit if the coin has not traded for ~4 minutes
const FLOW_WINDOW = 200; // recent-flow lookback, in slots
const FLOW_BUY_SOL_MIN = 0.8; // minimum buy volume inside the flow window
const FLOW_BUY_COUNT_MIN = 2; // minimum buy trades inside the flow window
const FLOW_DOMINANCE = 1.1; // buy SOL must be at least this x sell SOL
const PEAK_NEAR = 0.88; // multiple must be within 12% of its all-time peak
const REAL_RESERVE_MIN_SOL = 20; // minimum real SOL reserve to enter
const BASE_SIZE_SOL = 0.3; // fixed ticket size before caps
const MIN_SIZE_SOL = 0.02; // skip entries capped below this
const MAX_BUYS_PER_BATCH = 4;
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 4000;
const CANONICAL_PRICE0 = (30 * LAMPORTS) / 1.073e15; // lamports per raw token

// ---- wire types (subset of agent-fun/replay/v2 we actually read) ---------
interface Hello {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

interface ChainEvent {
  event: string;
  mint: string;
  slot: number;
  is_buy?: boolean;
  sol_amount?: string;
  virtual_sol_reserves?: string;
  virtual_token_reserves?: string;
  virtual_quote_reserves?: string;
  real_sol_reserves?: string;
  real_quote_reserves?: string;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}

interface Fill {
  client_id: string;
  mint: string;
  side: string;
  status: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: string;
    positions: { mint: string; token_amount: string; cost_lamports: string }[];
  };
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---- per-coin state --------------------------------------------------------
interface FlowTick {
  slot: number;
  sol: number; // signed: buys positive, sells negative (in SOL)
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  price0: number; // creation price, lamports per raw token
  vQuote: number; // latest virtual quote reserves, lamports
  vToken: number; // latest virtual token reserves, raw
  realQuote: number; // latest real quote reserves, lamports
  mult: number; // latest multiple of creation price
  peakMult: number;
  lastTradeSlot: number;
  trades: number;
  complete: boolean;
  flow: FlowTick[];
  // our involvement
  attempted: boolean; // a buy was sent at some point; never chase twice
  entryMult: number;
  entrySlot: number;
  peakSinceEntry: number;
}

const coins = new Map<string, Coin>();
const pending = new Map<string, { mint: string; side: string }>(); // client_id -> order
const pendingMints = new Set<string>();
let hello: Hello | null = null;
let orderSeq = 0;
let peakEquity = 0; // lamports, marked
let entriesHalted = false;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      price0: CANONICAL_PRICE0,
      vQuote: 0,
      vToken: 0,
      realQuote: 0,
      mult: 0,
      peakMult: 0,
      lastTradeSlot: -1,
      trades: 0,
      complete: false,
      flow: [],
      attempted: false,
      entryMult: 0,
      entrySlot: -1,
      peakSinceEntry: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function refreshMult(c: Coin): void {
  if (c.vToken > 0 && c.vQuote > 0 && c.price0 > 0) {
    c.mult = c.vQuote / c.vToken / c.price0;
    if (c.mult > c.peakMult) c.peakMult = c.mult;
    if (c.entrySlot >= 0 && c.mult > c.peakSinceEntry) c.peakSinceEntry = c.mult;
  }
}

function applyEvent(e: ChainEvent, touched: Set<string>): void {
  const c = coinFor(e.mint);
  if (e.event === 'CreateEvent') {
    c.createdSlot = e.slot;
    const vq = Number(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    const vt = Number(e.virtual_token_reserves ?? '0');
    if (vq > 0 && vt > 0) c.price0 = vq / vt;
    c.vQuote = vq;
    c.vToken = vt;
    c.realQuote = 0;
    c.lastTradeSlot = e.slot;
    refreshMult(c);
  } else if (e.event === 'TradeEvent') {
    c.vQuote = Number(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? '0');
    c.vToken = Number(e.virtual_token_reserves ?? '0');
    c.realQuote = Number(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
    c.lastTradeSlot = e.slot;
    c.trades += 1;
    const sol = Number(e.sol_amount ?? '0') / LAMPORTS;
    c.flow.push({ slot: e.slot, sol: e.is_buy ? sol : -sol });
    if (c.flow.length > 512) c.flow.splice(0, c.flow.length - 512);
    refreshMult(c);
    touched.add(e.mint);
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function applyMark(m: Mark): void {
  const c = coinFor(m.mint);
  c.vQuote = Number(m.virtual_quote_reserves);
  c.vToken = Number(m.virtual_token_reserves);
  c.realQuote = Number(m.real_quote_reserves);
  refreshMult(c);
}

// Recent buy/sell flow inside the lookback window ending at `slot`.
function recentFlow(c: Coin, slot: number): { buySol: number; sellSol: number; buyCount: number } {
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  const from = slot - FLOW_WINDOW;
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const t = c.flow[i];
    if (t.slot < from) break;
    if (t.sol > 0) {
      buySol += t.sol;
      buyCount += 1;
    } else {
      sellSol -= t.sol;
    }
  }
  return { buySol, sellSol, buyCount };
}

function nextClientId(): string {
  orderSeq += 1;
  return `p${orderSeq}`;
}

function decide(batch: Batch, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  if (hello === null) return orders;
  const slot = batch.slot;
  const cash = Number(batch.account.cash_lamports);
  const maxOrders = hello.caps.max_orders_per_batch;

  // Mark equity (cash + positions at curve price) for drawdown control.
  let equity = cash;
  const held = new Map<string, { tokens: number; cost: number }>();
  for (const p of batch.account.positions) {
    const tokens = Number(p.token_amount);
    if (tokens <= 0) continue;
    held.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
    const c = coins.get(p.mint);
    if (c !== undefined && c.vToken > 0) equity += (tokens * c.vQuote) / c.vToken;
  }
  if (equity > peakEquity) peakEquity = equity;
  // Guardrail is drawdown <= 50%: stop opening new risk well before that.
  if (peakEquity > 0 && equity < peakEquity * 0.55) entriesHalted = true;

  // ---- exits first: harvest, stop, trail, timeout, stale -----------------
  for (const [mint, pos] of held) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const c = coins.get(mint);
    if (c === undefined || c.complete) continue;
    const value = c.vToken > 0 ? (pos.tokens * c.vQuote) / c.vToken : 0;
    const gain = pos.cost > 0 ? value / pos.cost : 0;
    const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    let exit = false;
    if (c.mult >= HARVEST_MULT || gain >= HARVEST_GAIN) exit = true;
    else if (c.entryMult > 0 && c.mult <= c.entryMult * STOP_MULT_FRAC) exit = true;
    else if (gain > 0 && gain <= STOP_VALUE_FRAC) exit = true;
    else if (
      c.entryMult > 0 &&
      c.peakSinceEntry >= c.entryMult * TRAIL_ARM &&
      c.mult <= c.peakSinceEntry * TRAIL_DROP
    )
      exit = true;
    else if (heldSlots >= MAX_HOLD_SLOTS) exit = true;
    else if (heldSlots >= 300 && slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
    if (!exit) continue;
    const id = nextClientId();
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: String(Math.floor(pos.tokens)),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { mint, side: 'sell' });
    pendingMints.add(mint);
  }

  // ---- entries: young coins in the 5-10x band with dominant buy flow -----
  if (entriesHalted) return orders;
  const committed = new Set<string>(held.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let slotsLeft = hello.caps.max_open_positions - committed.size;
  if (slotsLeft <= 0) return orders;

  // Cash available after reserving pending buys (approximated by ticket size).
  let pendingBuys = 0;
  for (const p of pending.values()) if (p.side === 'buy') pendingBuys += 1;
  let freeCash = cash - pendingBuys * BASE_SIZE_SOL * LAMPORTS;

  // Drawdown-aware ticket: halve size once equity is 25% under its peak.
  const sizeSol =
    peakEquity > 0 && equity < peakEquity * 0.75 ? BASE_SIZE_SOL / 2 : BASE_SIZE_SOL;

  interface Candidate {
    coin: Coin;
    score: number;
  }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const c = coins.get(mint);
    if (c === undefined || c.complete || c.attempted) continue;
    if (held.has(mint) || pendingMints.has(mint)) continue;
    if (c.mult < ENTRY_MULT_MIN || c.mult > ENTRY_MULT_MAX) continue;
    if (c.createdSlot !== null && slot - c.createdSlot > MAX_AGE_SLOTS) continue;
    if (c.realQuote < REAL_RESERVE_MIN_SOL * LAMPORTS) continue;
    if (c.peakMult > 0 && c.mult < c.peakMult * PEAK_NEAR) continue;
    const flow = recentFlow(c, slot);
    if (flow.buySol < FLOW_BUY_SOL_MIN) continue;
    if (flow.buyCount < FLOW_BUY_COUNT_MIN) continue;
    if (flow.buySol < flow.sellSol * FLOW_DOMINANCE) continue;
    // Score: net inflow speed, mildly favouring the lower half of the band
    // (more room left before the 13x harvest).
    const score = (flow.buySol - flow.sellSol) / (1 + Math.max(0, c.mult - ENTRY_MULT_MIN));
    candidates.push({ coin: c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));

  let buysSent = 0;
  for (const { coin: c } of candidates) {
    if (orders.length >= maxOrders || buysSent >= MAX_BUYS_PER_BATCH || slotsLeft <= 0) break;
    // Respect the per-mint size cap: bps of the coin's real SOL reserve.
    const capLamports = (c.realQuote * hello.caps.max_order_bps_of_real_reserve) / 10_000;
    let size = Math.min(sizeSol * LAMPORTS, capLamports * 0.9, freeCash * 0.25);
    size = Math.floor(size);
    if (size < MIN_SIZE_SOL * LAMPORTS) continue;
    if (size > freeCash) continue;
    const id = nextClientId();
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: String(size),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: c.mint, side: 'buy' });
    pendingMints.add(c.mint);
    c.attempted = true;
    c.entryMult = c.mult;
    c.entrySlot = slot;
    c.peakSinceEntry = c.mult;
    freeCash -= size;
    slotsLeft -= 1;
    buysSent += 1;
  }
  return orders;
}

function onBatch(batch: Batch): Order[] {
  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    if (p !== undefined) {
      pending.delete(f.client_id);
      pendingMints.delete(p.mint);
      // A rejected/failed buy never became a position: allow a later retry
      // by clearing the attempt mark. A filled sell also re-arms the coin:
      // a mint still in the chase band after we harvested/stopped may be
      // chased again on fresh flow.
      if ((p.side === 'buy' && f.status !== 'filled') || (p.side === 'sell' && f.status === 'filled')) {
        const c = coins.get(p.mint);
        if (c !== undefined) {
          c.attempted = false;
          c.entrySlot = -1;
          c.entryMult = 0;
          c.peakSinceEntry = 0;
        }
      }
    }
  }
  for (const m of batch.marks) applyMark(m);
  const touched = new Set<string>();
  for (const e of batch.events) applyEvent(e, touched);
  return decide(batch, touched);
}

// ---- stdin line loop -------------------------------------------------------
async function main(): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (line === '') continue;
      const msg = JSON.parse(line) as { type: string };
      if (msg.type === 'hello') {
        hello = msg as Hello;
        peakEquity = Number(hello.capital.lamports);
      } else if (msg.type === 'batch') {
        const batch = msg as Batch;
        const orders = onBatch(batch);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
