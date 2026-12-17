// polar-night-sol-pi: a deterministic hourly-bars momentum bot for the solana-bars-1h replay harness.
//
// Why this shape: the competition ranks paper net PnL and only bots that beat buy-and-hold place, so the
// bot must (a) ride confirmed uptrends with size, (b) cut losers before they compound, and (c) sit in
// cash when nothing is trending up, because a long-only bot that stays invested in a downtrend can never
// beat buy-and-hold. Every decision below is a pure function of the bars seen so far: no clock, no
// environment, no randomness, so the same input always produces the same orders.
import { runBars, BPS, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- tunables

/** Lookback lengths, in bars, of the momentum legs. */
const LOOKBACKS = [4, 12, 24] as const;
/** Weights of the legs; shorter legs react faster, the long leg filters noise. */
const WEIGHTS = [0.5, 0.3, 0.2] as const;
/** Bars used for the volatility estimate (population stdev of one-bar log returns). */
const VOL_WINDOW = 20;
/** Emergency exit when the 6-bar log return drops below ln(0.96) (~ -4%) and momentum is negative. */
const EXIT_LOOKBACK = 6;
const EXIT_LOG_RETURN = Math.log(0.96);
/** Hard stop: a 6-bar log return below ln(0.94) (~ -6%) exits whatever the score says. */
const HARD_EXIT_LOG_RETURN = Math.log(0.94);
/** Rebalance cadence, in batches. */
const REBALANCE_EVERY = 6;
/** Hard ceiling on concurrent positions, independent of the harness caps. */
const MAX_SLOTS = 2;
/** Minimum score a symbol needs to enter, or stay in, the target: weak signals are not worth the fees. */
const MIN_SCORE = 0.4;
/** Bars a position is held before a non-emergency rebalance may sell it. */
const MIN_HOLD_BARS = 6;
/** Ceiling on a single buy as a fraction of cash, so one symbol never eats the whole book. */
const MAX_BUY_FRACTION = 0.4;
/** Slippage tolerance on every order. */
const SLIPPAGE_BPS = 800;

// ---------------------------------------------------------------- bookkeeping

/** Per-symbol close history in human units (quote units / 10^price_scale). */
const history = new Map<string, number[]>();
/** Seq at which each symbol's current position was bought, for the rebalance guard. */
const boughtSeq = new Map<string, number>();
/** Target symbols we could not buy yet because their funding sells were still in flight. */
let pendingBuys: string[] | null = null;
/** Whether a rebalance already happened with scores available. */
let tradedOnce = false;

function pushClose(symbol: string, close: bigint | null, priceScale: number): void {
  const h = history.get(symbol) ?? [];
  if (close !== null) {
    h.push(Number(close) / 10 ** priceScale);
  } else if (h.length > 0) {
    // A momentarily missing bar is not a crash: repeat the last close so indices stay bar-aligned.
    h.push(h[h.length - 1]!);
  } else {
    // Never priced: nothing to record yet, and scoring must not invent a price.
    return;
  }
  history.set(symbol, h);
}

function logReturn(h: number[], lookback: number): number | null {
  // Need the price `lookback` bars ago plus the current one.
  if (h.length <= lookback) return null;
  const last = h[h.length - 1]!;
  const past = h[h.length - 1 - lookback]!;
  if (past <= 0 || last <= 0) return null;
  return Math.log(last / past);
}

function volatility(h: number[]): number {
  const n = Math.min(VOL_WINDOW, h.length - 1);
  if (n <= 0) return 0;
  const rets: number[] = [];
  for (let i = h.length - n; i < h.length; i++) {
    const prev = h[i - 1]!;
    const cur = h[i]!;
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length === 0) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  // Population stdev: the returns are the whole window we observed, not a sample of a larger one.
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/**
 * Volatility-adjusted multi-lookback momentum. Each leg is its log return scaled by
 * vol * sqrt(lookback): a long-horizon move is discounted because it has had more time to drift,
 * so legs of different lengths are comparable. Dividing by the weights actually available keeps
 * the score on the same scale during warm-up. Null while no leg has enough history.
 */
function score(symbol: string): number | null {
  const h = history.get(symbol);
  if (h === undefined || h.length <= LOOKBACKS[0]) return null;
  const vol = volatility(h);
  let sum = 0;
  let weightSum = 0;
  for (let i = 0; i < LOOKBACKS.length; i++) {
    const lookback = LOOKBACKS[i]!;
    const ret = logReturn(h, lookback);
    if (ret === null) continue;
    const weight = WEIGHTS[i]!;
    sum += (weight * ret) / (vol * Math.sqrt(lookback) + 1e-9);
    weightSum += weight;
  }
  return weightSum > 0 ? sum / weightSum : null;
}

/** Trend-quality guard: a symbol only *enters* the target when its 8-bar return is positive too. */
function trendQualityOk(symbol: string): boolean {
  const h = history.get(symbol);
  if (h === undefined) return false;
  const ret8 = logReturn(h, 8);
  return ret8 === null || ret8 > 0; // no 8 bars of history yet: nothing to veto
}

function emergencyExit(symbol: string): boolean {
  const h = history.get(symbol);
  if (h === undefined) return false;
  const ret = logReturn(h, EXIT_LOOKBACK);
  if (ret === null) return false;
  // A -6% six-bar slide is a stop-loss on its own: a sharp drop can leave the score positive (a bounce
  // inside the lookback windows), and holding through it costs more than re-entering later does.
  if (ret < HARD_EXIT_LOG_RETURN) return true;
  const s = score(symbol);
  return ret < EXIT_LOG_RETURN && s !== null && s < 0;
}

// ---------------------------------------------------------------- strategy

function onBatch(state: BarsState, _batch: Batch): OrderInput[] {
  // Record closes for every symbol we know about, warm-up included: the warm-up window is exactly
  // where the history for the first scored decision comes from.
  for (const symbol of state.symbols.keys()) {
    const meta = state.symbols.get(symbol)!;
    pushClose(symbol, state.close(symbol), meta.price_scale);
  }

  // Orders decided during warm-up are rejected by the harness, and the account is still flat.
  if (state.warmingUp) return [];

  const maxOrders = state.hello.caps.max_orders_per_bar;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  const sellsSent = new Set<string>();

  const sell = (symbol: string): void => {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n) return;
    if (orders.length >= maxOrders) return;
    orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    sellsSent.add(symbol);
  };

  // 1. Emergency exits run on every tradable batch, not just rebalances: a -4% slide with negative
  //    momentum (or a -6% slide whatever the score) is the one case where waiting for the next
  //    rebalance can sink equity.
  for (const symbol of state.positions.keys()) {
    if (emergencyExit(symbol)) sell(symbol);
  }

  // 2. Pending buys from the previous rebalance: their funding sells filled at this bar's open, so the
  //    cash is here now. Take the buys and nothing else this batch (keeps sizing honest and the reply
  //    inside caps.max_orders_per_bar).
  if (pendingBuys !== null) {
    const queued = pendingBuys;
    pendingBuys = null;
    const entering = queued.filter((s) => !state.positions.has(s) && state.close(s) !== null);
    if (entering.length > 0) {
      orders.push(...sizeBuys(state, entering, minNotional, maxOrders - orders.length));
    }
    return orders;
  }

  // 3. Rebalance: first tradable batch with scores, then every REBALANCE_EVERY bars.
  const scored = [...state.symbols.keys()]
    .map((symbol) => ({ symbol, s: score(symbol) }))
    .filter((e): e is { symbol: string; s: number } => e.s !== null);
  const shouldRebalance = scored.length > 0 && (!tradedOnce || state.seq % REBALANCE_EVERY === 0);
  if (!shouldRebalance) return orders;
  tradedOnce = true;

  const slots = Math.min(MAX_SLOTS, state.hello.caps.max_open_positions, maxOrders);

  // Rank by score, best first; symbol name ascending breaks ties so the order is deterministic.
  const ranked = scored.sort((a, b) => (b.s - a.s) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

  const target: string[] = [];
  for (const e of ranked) {
    if (target.length >= slots) break;
    // Only scores above MIN_SCORE, and only when the 8-bar trend agrees: a symbol whose short leg is up
    // but whose medium trend is down is a bounce, not an uptrend. Hysteresis (below) still protects held names.
    if (e.s > MIN_SCORE && trendQualityOk(e.symbol)) target.push(e.symbol);
  }

  // Hysteresis: a held symbol ranked just outside the cut stays, so a position is not churned by noise
  // around the rank boundary (each round trip pays fees and slippage). It still needs a score above
  // MIN_SCORE, and replaces the weakest non-held member when the target is full.
  for (const e of ranked.slice(0, slots + 1)) {
    if (!state.positions.has(e.symbol) || e.s <= MIN_SCORE || target.includes(e.symbol)) continue;
    if (target.length < slots) {
      target.push(e.symbol);
    } else {
      let weakest = -1;
      for (let i = 0; i < target.length; i++) {
        if (!state.positions.has(target[i]!)) {
          weakest = i;
          break;
        }
      }
      if (weakest >= 0) target[weakest] = e.symbol;
    }
  }

  // 4. Exit everything not in the target. Guard: a position is held at least MIN_HOLD_BARS bars before a
  //    non-emergency sell (seq - boughtSeq < MIN_HOLD_BARS), because a fresh fill may not have settled into
  //    the account yet and a buy-then-sell flip-flop only burns fees. Emergency exits bypass the guard.
  for (const symbol of state.positions.keys()) {
    if (target.includes(symbol) || sellsSent.has(symbol)) continue;
    const seq = boughtSeq.get(symbol);
    if (seq !== undefined && state.seq - seq < MIN_HOLD_BARS) continue;
    sell(symbol);
  }

  const entering = target.filter((s) => !state.positions.has(s) && !sellsSent.has(s));
  if (orders.length === 0) {
    // Nothing sold: the cash is already here, so the buys can go out in the same reply.
    orders.push(...sizeBuys(state, entering, minNotional, maxOrders));
  } else if (entering.length > 0) {
    // The sells' proceeds only land on the next bar, so queue the entries instead of sizing them on
    // cash that is still tied up in positions.
    pendingBuys = entering;
  }
  return orders;
}

/** Split cash evenly across entries, respecting the per-symbol weight room and a per-buy cash cap. */
function sizeBuys(state: BarsState, entering: string[], minNotional: bigint, room: number): OrderInput[] {
  const buys: OrderInput[] = [];
  if (entering.length === 0 || room <= 0) return buys;
  const perSymbol = state.cash / BigInt(entering.length);
  const cashCap = (state.cash * BigInt(Math.round(MAX_BUY_FRACTION * 10_000))) / BPS;
  for (const symbol of entering) {
    if (buys.length >= room) break;
    let slice = perSymbol < cashCap ? perSymbol : cashCap;
    const weightRoom = state.weightRoom(symbol);
    if (weightRoom < slice) slice = weightRoom;
    if (slice <= 0n || slice < minNotional) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS });
  }
  return buys;
}

// Track when each position was opened so the rebalance guard can skip same-batch flips.
function noteBuys(state: BarsState, orders: OrderInput[]): void {
  for (const o of orders) {
    if (o.side === 'buy') boughtSeq.set(o.symbol, state.seq);
  }
}

await runBars({
  onBatch(state, batch) {
    const orders = onBatch(state, batch);
    noteBuys(state, orders);
    return orders;
  },
});
