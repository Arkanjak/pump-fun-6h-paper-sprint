// Pump.fun 6h paper sprint bot (agent-fun/replay/v2, deterministic, no network).
//
// Wire: read hello, then one batch per slot; answer every batch with one reply
// line echoing its seq and carrying that slot's orders. No clock, no randomness:
// every decision is a pure function of the hello and the batches seen so far.
//
// Strategy: confirmed momentum in coins that already attracted real SOL,
// with hard exits, plus a late guardrail filler.
//  - Track every curve: reserves, price history, recent buy/sell flow, distinct
//    buyers, creator behaviour, largest single trade.
//  - Enter only young coins (25..2000 slots old) whose curve already holds
//    >= 15 SOL of real reserve (so the 1%-of-reserve order cap allows a real
//    stake), with broad participation (>= 12 distinct buyers, >= 20 trades),
//    buy-dominated recent flow (>= 70% of SOL volume over ~150 slots) and
//    positive but not vertical momentum (+15%..+80% over ~75 slots, price at
//    most 2.6x its creation price and within 25% of its recent peak).
//    Creator already sold, or one whale owning the flow, disqualifies it.
//  - Size: min(order cap, 0.6 SOL), scaled down for weaker scores; at most
//    5 open positions (the harness cap), one entry per mint per cooldown.
//  - Exit: take half off at +40%, stop-loss at -18%, trailing stop once the
//    peak gain passed +25% (give back at most 12% from the peak), time stop
//    after 1800 slots without progress (6000 slots absolute), and immediate
//    exit on a creator sell, a whale sell, a draining reserve, or a coin that
//    stops trading while held.
//  - Filler: after 25,000 slots, if fewer than 23 distinct coins have been
//    traded, small 0.015 SOL fast round trips top the count up so the
//    20-coin guardrail is met without disturbing the main strategy early.

const SOL = 1_000_000_000n;

// ---- parameters -----------------------------------------------------------
const MIN_AGE_SLOTS = 25;
const MAX_AGE_SLOTS = 2000;
const MIN_REAL_RESERVE = 15n * SOL;
const MAX_REAL_RESERVE = 65n * SOL;
const MIN_TRADES = 20;
const MIN_BUYERS = 12;
const FLOW_WINDOW_SLOTS = 150;
const MIN_BUY_SHARE = 0.7;
const MOMENTUM_LOOKBACK_SLOTS = 75;
const MIN_MOMENTUM = 0.15;
const MAX_MOMENTUM = 0.8;
const MAX_PRICE_VS_CREATE = 2.6;
const MAX_SINGLE_TRADE_SHARE = 0.35;
const MAX_STAKE = 600_000_000n; // 0.6 SOL
const MIN_STAKE = 30_000_000n; // 0.03 SOL (guardrail round trip is 0.01)
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000;
const TAKE_PROFIT = 0.4;
const STOP_LOSS = -0.18;
const TRAIL_ARM = 0.25;
const TRAIL_GIVEBACK = 0.12;
const TIME_STOP_SLOTS = 1800;
const MAX_HOLD_SLOTS = 6000;
const STALE_SLOTS = 400;
const REENTRY_COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 2;

// ---- state ----------------------------------------------------------------
interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  createPrice: number;
  price: number;
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  complete: boolean;
  trades: number;
  buyers: Set<string>;
  creatorSold: boolean;
  largestTrade: number; // SOL
  lastTradeSlot: number;
  prices: Array<[number, number]>; // [slot, price] samples
  flow: Array<[number, number, number]>; // [slot, buySol, sellSol]
  entries: number;
  lastExitSlot: number;
  danger: boolean; // creator/whale sell or reserve drain seen this batch
}

interface Held {
  entrySlot: number;
  entryReserve: bigint;
  peakValueRatio: number;
  tookProfit: boolean;
  exitPending: boolean;
  filler: boolean;
}

/** Distinct mints with a filled buy: the guardrail wants 20 round trips. */
const filledCoins = new Set<string>();
const FILLER_TARGET_COINS = 23;
const FILLER_STAKE = 15_000_000n; // 0.015 SOL, just over the 0.01 guardrail
const MAX_CONCURRENT_FILLER = 2;
/** Filler only late in the window, if the main strategy's pace is too slow
 *  to reach 20 round-trip coins (6h is roughly 54,000 slots). */
const FILLER_START_ELAPSED_SLOTS = 25_000;
let firstSlot = -1;

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingMeta = new Map<string, { mint: string; side: string; filler?: boolean }>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cash = 0n;
let txFee = 105_000n;
let orderSeq = 0;
let batchCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: '', createdSlot: slot, createPrice: 0, price: 0,
      virtualQuote: 0n, virtualToken: 0n, realQuote: 0n, complete: false,
      trades: 0, buyers: new Set(), creatorSold: false, largestTrade: 0,
      lastTradeSlot: slot, prices: [], flow: [], entries: 0,
      lastExitSlot: -1_000_000, danger: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function samplePrice(c: Coin, slot: number): void {
  const last = c.prices[c.prices.length - 1];
  if (!last || slot - last[0] >= 5) c.prices.push([slot, c.price]);
  else last[1] = c.price;
  while (c.prices.length > 2 && slot - c.prices[0][0] > 900) c.prices.shift();
}

function priceAgo(c: Coin, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const [s, p] of c.prices) {
    if (s <= target) best = p;
    else break;
  }
  return best;
}

function flowShare(c: Coin, slot: number): { share: number; volume: number } {
  let buy = 0;
  let sell = 0;
  for (const [s, b, v] of c.flow) {
    if (slot - s <= FLOW_WINDOW_SLOTS) {
      buy += b;
      sell += v;
    }
  }
  const total = buy + sell;
  return { share: total > 0 ? buy / total : 0, volume: total };
}

/** Estimated SOL received for selling `tokens` now, curve fees included. */
function sellValue(c: Coin, tokens: bigint): number {
  if (tokens === 0n || c.virtualToken === 0n) return 0;
  const gross = (Number(c.virtualQuote) * Number(tokens)) / Number(c.virtualToken + tokens);
  return gross * 0.9875; // ~1.25% protocol+creator fee
}

function onEvent(e: any, slot: number): void {
  const c = getCoin(e.mint, slot);
  if (e.event === 'CreateEvent') {
    c.creator = e.creator;
    c.createdSlot = e.slot;
    c.virtualQuote = BigInt(e.virtual_quote_reserves);
    c.virtualToken = BigInt(e.virtual_token_reserves);
    c.realQuote = 0n;
    c.price = priceOf(c.virtualQuote, c.virtualToken);
    c.createPrice = c.price;
    c.lastTradeSlot = slot;
    samplePrice(c, slot);
    return;
  }
  if (e.event === 'CompleteEvent') {
    c.complete = true;
    return;
  }
  // TradeEvent
  const prevReal = c.realQuote;
  c.virtualQuote = BigInt(e.virtual_quote_reserves);
  c.virtualToken = BigInt(e.virtual_token_reserves);
  c.realQuote = BigInt(e.real_quote_reserves);
  c.price = priceOf(c.virtualQuote, c.virtualToken);
  if (c.createPrice === 0) c.createPrice = c.price;
  c.trades += 1;
  c.lastTradeSlot = slot;
  const sol = Number(BigInt(e.sol_amount)) / 1e9;
  if (sol > c.largestTrade) c.largestTrade = sol;
  if (e.is_buy) {
    if (c.buyers.size < 300) c.buyers.add(e.user);
    c.flow.push([slot, sol, 0]);
  } else {
    c.flow.push([slot, 0, sol]);
    if (c.creator && e.user === c.creator && sol > 0.05) {
      c.creatorSold = true;
      c.danger = true;
    }
    if (prevReal > 0n && sol > 0.15 * (Number(prevReal) / 1e9)) c.danger = true;
  }
  while (c.flow.length > 2 && slot - c.flow[0][0] > FLOW_WINDOW_SLOTS + 50) c.flow.shift();
  samplePrice(c, slot);
}

function score(c: Coin, slot: number): number {
  const age = slot - c.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  if (c.complete || c.creatorSold || c.danger) return -1;
  if (c.realQuote < MIN_REAL_RESERVE || c.realQuote > MAX_REAL_RESERVE) return -1;
  if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) return -1;
  if (slot - c.lastTradeSlot > 30) return -1;
  const reserveSol = Number(c.realQuote) / 1e9;
  if (c.largestTrade > MAX_SINGLE_TRADE_SHARE * Math.max(reserveSol, 1)) return -1;
  if (c.createPrice > 0 && c.price / c.createPrice > MAX_PRICE_VS_CREATE) return -1;
  const { share, volume } = flowShare(c, slot);
  if (share < MIN_BUY_SHARE || volume < 0.8) return -1;
  const past = priceAgo(c, slot, MOMENTUM_LOOKBACK_SLOTS);
  if (past <= 0) return -1;
  const momentum = c.price / past - 1;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return -1;
  // Not already rolling over: price still within 25% of its recent peak.
  let peak = 0;
  for (const [s, p] of c.prices) if (slot - s <= 300 && p > peak) peak = p;
  if (peak > 0 && c.price < peak * 0.75) return -1;
  // Rank: momentum and flow quality first, breadth and reserve as support.
  return momentum * 2 + (share - 0.5) * 2 + Math.min(c.buyers.size, 60) / 60
    + Math.min(reserveSol, 40) / 80 - age / 20000;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  const orders: any[] = [];
  batchCount += 1;
  if (firstSlot < 0) firstSlot = slot;

  // Fills first: clear pending, register entries/exits.
  for (const f of batch.fills ?? []) {
    const meta = pendingMeta.get(f.client_id);
    pendingMeta.delete(f.client_id);
    if (!meta) continue;
    if (meta.side === 'buy') {
      pendingBuy.delete(meta.mint);
      if (f.status === 'filled') {
        const c = coins.get(meta.mint);
        held.set(meta.mint, {
          entrySlot: slot,
          entryReserve: c ? c.realQuote : 0n,
          peakValueRatio: 1,
          tookProfit: false,
          exitPending: false,
          filler: meta.filler === true,
        });
        filledCoins.add(meta.mint);
        if (c) c.entries += 1;
      }
    } else {
      pendingSell.delete(meta.mint);
      const h = held.get(meta.mint);
      if (h) h.exitPending = false;
    }
  }

  cash = BigInt(batch.account.cash_lamports);
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  // Drop held records the account no longer shows (closed/flattened).
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingBuy.has(mint)) {
      held.delete(mint);
      const c = coins.get(mint);
      if (c) c.lastExitSlot = slot;
    }
  }

  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint, slot);
    c.virtualQuote = BigInt(m.virtual_quote_reserves);
    c.virtualToken = BigInt(m.virtual_token_reserves);
    c.realQuote = BigInt(m.real_quote_reserves);
    c.price = priceOf(c.virtualQuote, c.virtualToken);
  }
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    onEvent(e, slot);
    touched.add(e.mint);
  }

  // ---- exits --------------------------------------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: slot, entryReserve: c.realQuote, peakValueRatio: 1, tookProfit: false, exitPending: false, filler: false };
      held.set(mint, h);
    }
    const value = sellValue(c, pos.tokens);
    const ratio = pos.cost > 0n ? value / Number(pos.cost) : 1;
    if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
    const age = slot - h.entrySlot;
    const drained = h.entryReserve > 0n && c.realQuote * 10n < h.entryReserve * 7n;
    let sellTokens = 0n;
    const stopLoss = h.filler ? -0.12 : STOP_LOSS;
    const takeProfit = h.filler ? 0.25 : TAKE_PROFIT;
    const timeStop = h.filler ? 700 : TIME_STOP_SLOTS;
    if (c.danger || drained) sellTokens = pos.tokens;
    else if (ratio - 1 <= stopLoss) sellTokens = pos.tokens;
    else if (h.peakValueRatio - 1 >= TRAIL_ARM && ratio < h.peakValueRatio * (1 - TRAIL_GIVEBACK)) sellTokens = pos.tokens;
    else if (!h.tookProfit && ratio - 1 >= takeProfit) sellTokens = h.filler ? pos.tokens : pos.tokens / 2n;
    else if (age > MAX_HOLD_SLOTS) sellTokens = pos.tokens;
    else if (age > timeStop && ratio < 1.1) sellTokens = pos.tokens;
    else if (slot - c.lastTradeSlot > STALE_SLOTS && ratio < 1.2) sellTokens = pos.tokens;
    if (sellTokens > 0n) {
      const id = `o${++orderSeq}`;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: sellTokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingSell.add(mint);
      pendingMeta.set(id, { mint, side: 'sell' });
      if (sellTokens === pos.tokens) h.exitPending = true;
      else h.tookProfit = true;
    }
  }

  // ---- entries --------------------------------------------------------------
  const committed = new Set<string>([...positions.keys(), ...pendingBuy]);
  let slotsFree = caps.max_open_positions - committed.size;
  let freeCash = cash;
  for (const mint of pendingBuy) freeCash -= MIN_STAKE; // rough reserve; exact amounts tracked by harness
  if (slotsFree > 0 && orders.length < caps.max_orders_per_batch) {
    const ranked: Array<[number, Coin]> = [];
    for (const mint of touched) {
      if (committed.has(mint) || pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      if (!c) continue;
      if (c.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - c.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      const s = score(c, slot);
      if (s >= 0) ranked.push([s, c]);
    }
    ranked.sort((a, b) => b[0] - a[0] || (a[1].mint < b[1].mint ? -1 : 1));
    for (const [s, c] of ranked) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = (c.realQuote * BigInt(caps.max_order_bps_of_real_reserve)) / 10_000n;
      let stake = cap < MAX_STAKE ? cap : MAX_STAKE;
      if (s < 0.9) stake = (stake * 2n) / 3n;
      if (stake < MIN_STAKE) continue;
      if (freeCash < stake + txFee * 2n) continue;
      const id = `o${++orderSeq}`;
      orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: stake.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.add(c.mint);
      pendingMeta.set(id, { mint: c.mint, side: 'buy' });
      freeCash -= stake + txFee;
      slotsFree -= 1;
    }
  }

  // ---- filler entries: small, fast round trips so the 20-coin guardrail is
  // met even when the concentrated main strategy finds few qualifying coins.
  if (slot - firstSlot > FILLER_START_ELAPSED_SLOTS
    && filledCoins.size + pendingBuy.size < FILLER_TARGET_COINS && slotsFree >= 2) {
    let fillerOpen = 0;
    for (const h of held.values()) if (h.filler) fillerOpen += 1;
    for (const mint of touched) {
      if (fillerOpen >= MAX_CONCURRENT_FILLER || slotsFree < 2) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (committed.has(mint) || pendingSell.has(mint) || filledCoins.has(mint)) continue;
      const c = coins.get(mint);
      if (!c || c.complete || c.creatorSold || c.danger) continue;
      const age = slot - c.createdSlot;
      if (age < MIN_AGE_SLOTS || age > 3000) continue;
      if (c.realQuote < 5n * SOL || c.trades < 15 || c.buyers.size < 10) continue;
      if (c.createPrice > 0 && c.price / c.createPrice > 3) continue;
      const { share, volume } = flowShare(c, slot);
      if (share < 0.68 || volume < 0.8) continue;
      const cap = (c.realQuote * BigInt(caps.max_order_bps_of_real_reserve)) / 10_000n;
      if (cap < FILLER_STAKE || freeCash < FILLER_STAKE + txFee * 2n) continue;
      const id = `o${++orderSeq}`;
      orders.push({ side: 'buy', client_id: id, mint, quote_lamports: FILLER_STAKE.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.add(mint);
      committed.add(mint);
      pendingMeta.set(id, { mint, side: 'buy', filler: true });
      freeCash -= FILLER_STAKE + txFee;
      slotsFree -= 1;
      fillerOpen += 1;
    }
  }

  for (const c of coins.values()) c.danger = false;
  // Prune dead coins so memory stays bounded over a 6h window.
  if (batchCount % 2000 === 0) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && !pendingBuy.has(mint) && slot - c.lastTradeSlot > 8000) coins.delete(mint);
    }
  }
  return orders;
}

// ---- wire loop --------------------------------------------------------------
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      cash = BigInt(msg.capital.lamports);
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === 'batch') {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
