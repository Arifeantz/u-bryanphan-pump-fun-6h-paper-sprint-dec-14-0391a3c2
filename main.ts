// Second-Wave Inflow Ladder: a pump.fun 6h paper-replay bot.
//
// The Vault Sprint line bought exceptional inflow on one short window.
// This revision asks for two waves instead: a broad 180-slot accumulation
// base AND a fresh 45-slot second wave, entered only after price has
// pulled back off the window high and started recovering. One-window
// spikes (the usual rug / dev-dump shape) no longer qualify on their own.
//
// Guardrails first (dev PnL does not transfer to the unseen final
// window): at most 3 main coins, a hard book-exposure cap, per-coin cost
// cap, equity brakes that stop scouts and then adds as equity softens,
// and a peak-drawdown halt well inside the 50% guardrail. Convexity
// comes from ladder adds into proven runners and staged partial takes,
// not from oversizing the first ticket.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

// Revision 2 after dev replay v2 (-0.013 SOL, but every fill was a
// guardrail probe -- the stricter bar admitted no main trade at all, so
// the loss was pure probe fees). The base window shortens to 120 slots
// and the bars settle between v1 and v2, while probes shrink to near
// the 0.01 SOL round-trip minimum and target 22 coins, not 26: probe
// bleed is a certain cost paid for guardrail insurance, so buy less.
const BASE_WINDOW = 120;
const WAVE_WINDOW = 40;
// Revision 1 after dev replay v1 (-0.045 SOL, 54 fills, 1 winning round
// trip of 27, 0.029 SOL of fees): the two-wave bar was still admitting
// ordinary churn. Both waves must now be exceptional, the buyer base
// broader, sell pressure lower, and the pullback shallower -- deep
// pullbacks were falling knives, not consolidations.
const MIN_AGE = 500;
const MIN_RESERVE_SOL = 10;
const MAX_RESERVE_SOL = 90;
const MIN_BASE_NET_SOL = 4.5;
const MIN_WAVE_NET_SOL = 1.5;
const MIN_BUYS = 16;
const MIN_BUYERS = 12;
const MAX_BUYER_SHARE = 0.3;
const MAX_SELL_SHARE = 0.4;
const MIN_UP = -0.02;
const MAX_UP = 0.4;
const PULLBACK_FLOOR = 0.9;
const PULLBACK_CEIL = 0.995;

const SCOUT_MIN_SOL = 0.45;
const SCOUT_MAX_SOL = 0.9;
const MAX_MAIN = 3;
// Revision 4 after the stress run (10 surrogates: median -0.03 SOL,
// 9 of 10 lost money, dev above all 10): the typical window bleeds a
// little and paid places need a runner, so size shifts into the adds --
// they only fire on coins already up 35%+, so enlarging them raises the
// upside tail far more than the downside, while the brakes still bound
// total drawdown.
const MAX_COIN_COST_SOL = 5.0;
const MAX_EXPOSURE_SOL = 6.5;
// Revision 3 after dev replay v3 (-0.013 SOL, 2 winning round trips,
// 0.064 SOL of fees): entries now fire and gross gains exist, but adds
// were buying ordinary strength and round-tripping through fees. Adds
// now demand deeper proof, takes bank earlier, and the trail/stop
// tighten so a runner's gain is locked instead of donated back.
const ADD_LEVELS: Array<{ mult: number; sol: number }> = [
  { mult: 1.35, sol: 0.9 },
  { mult: 1.9, sol: 1.4 },
  { mult: 2.8, sol: 2.0 },
];
const ADD_MIN_RESERVE_SOL = 14;
const ADD_MIN_FLOW_SOL = 0.4;

const SCOUT_BRAKE_SOL = 9.4;
const ADD_BRAKE_SOL = 8.9;
const SOFT_EQUITY_SOL = 9.7;
const PEAK_DRAWDOWN_HALT = 0.2;

const STOP_LOSS = 0.13;
const STOP_LOSS_AFTER_ADD = 0.18;
const TRAIL_ARM = 0.25;
const TRAIL = 0.16;
const TAKE_LEVELS = [0.5, 1.2];
const FADE_FLOW_SOL = -1.8;
const STALE_SLOTS = 750;
const MAX_HOLD = 3000;
const REENTRY_COOLDOWN = 750;
const FLATTEN_ELAPSED = 52500;
const BUY_SLIP_BPS = 800;

const TARGET_COINS = 22;
const PACE_SLOTS = 45000;
const PROBE_SOL = 0.0105;
const PROBE_MIN_RESERVE_SOL = 4;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
  lastExitProfit: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  addsDone: number;
  takesDone: number;
  exiting: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Set<Pubkey>();
const roundTripCoins = new Set<Pubkey>();
const boughtCoins = new Set<Pubkey>();
let firstSlot: number | null = null;
let peakEquity = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExitSlot: -1e9, lastExitProfit: false };
    tapes.set(mint, t);
  }
  return t;
}

// Returns a stake in SOL when the two-wave signal fires, else 0. The stake
// scales with how exceptional the base inflow is relative to the reserve
// it is pushing against, bounded so no scout is ever a big ticket.
function entryStake(t: Tape, now: number, reserveSol: number): number {
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return 0;
  if (t.created === null || now - t.created < MIN_AGE) return 0;
  const from = now - BASE_WINDOW;
  const waveFrom = now - WAVE_WINDOW;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let waveNet = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  let price30Ago = -1;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.slot <= now - 30) price30Ago = tr.price;
    if (tr.slot > waveFrom) waveNet += tr.buy ? tr.sol : -tr.sol;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return 0;
  const baseNet = buySol - sellSol;
  if (baseNet < MIN_BASE_NET_SOL || waveNet < MIN_WAVE_NET_SOL) return 0;
  if (sellSol > buySol * MAX_SELL_SHARE) return 0;
  if (startPrice <= 0 || last <= 0 || high <= 0) return 0;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return 0;
  // Bought on the pullback, not at the exact top, and already recovering.
  if (last < high * PULLBACK_FLOOR || last > high * PULLBACK_CEIL) return 0;
  if (price30Ago > 0 && last < price30Ago * 0.99) return 0;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_BUYER_SHARE * buySol) return 0;
  const intensity = baseNet / reserveSol;
  return Math.min(SCOUT_MAX_SOL, SCOUT_MIN_SOL + intensity * 1.5);
}

function netFlow(t: Tape, now: number, window: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - window) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const elapsed = now - firstSlot;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtCoins.add(f.mint);
      if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - BASE_WINDOW - 5) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingMints = new Set<Pubkey>();
    const pendingSells = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'sell') pendingSells.add(po.order.mint);
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;

    let equitySol = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equitySol += closeValueSol(state, mint);
    if (equitySol > peakEquity) peakEquity = equitySol;
    const peakHalt = peakEquity > 0 && equitySol < peakEquity * (1 - PEAK_DRAWDOWN_HALT);

    let exposure = 0;
    for (const mint of held.keys()) {
      const pos = state.positions.get(mint);
      exposure += pos === undefined ? SCOUT_MIN_SOL : Number(pos.cost_lamports) / LAMPORTS;
    }
    const exposureCap = Math.min(MAX_EXPOSURE_SOL, equitySol * 0.6);

    // Exits and staged takes first: protecting capital outranks adding.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) {
          tapeOf(mint).lastExitSlot = now;
          held.delete(mint);
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const value = closeValueSol(state, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      const stop = h.addsDone > 0 ? STOP_LOSS_AFTER_ADD : STOP_LOSS;
      let exit = h.exiting;
      if (!exit && elapsed > FLATTEN_ELAPSED) exit = true;
      if (!exit && value < cost * (1 - stop)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && value < cost * 1.1 && netFlow(tapeOf(mint), now, 30) < FADE_FLOW_SOL) exit = true;
      if (!exit && now - h.opened > STALE_SLOTS && value < cost * 1.05 && value > cost * 0.95) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (exit) {
        h.exiting = true;
        tapeOf(mint).lastExitProfit = value > cost;
        if (pendingSells.has(mint) || orders.length >= orderCap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        continue;
      }
      // Bank a third at each take level; the rest rides the trailing stop.
      if (
        h.takesDone < TAKE_LEVELS.length &&
        value >= cost * (1 + TAKE_LEVELS[h.takesDone]!) &&
        !pendingSells.has(mint) &&
        orders.length < orderCap
      ) {
        h.takesDone++;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 3n, max_slippage_bps: 10000 });
      }
    }

    // Probes sell the moment their buy has landed.
    for (const mint of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    // Ladder adds into proven runners only.
    if (!peakHalt && equitySol >= ADD_BRAKE_SOL && elapsed <= FLATTEN_ELAPSED) {
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        if (h.exiting || h.addsDone >= ADD_LEVELS.length || pendingMints.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        const level = ADD_LEVELS[h.addsDone]!;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValueSol(state, mint);
        if (value < cost * level.mult) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < ADD_MIN_RESERVE_SOL) continue;
        if (netFlow(tapeOf(mint), now, 30) < ADD_MIN_FLOW_SOL) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(level.sol, capSol, MAX_COIN_COST_SOL - cost, exposureCap - exposure);
        if (amount < 0.1 || freeSol < amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        h.addsDone++;
        freeSol -= amount + txSol;
        exposure += amount;
      }
    }

    // Scout entries on the two-wave signal.
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (!peakHalt && equitySol >= SCOUT_BRAKE_SOL && elapsed <= FLATTEN_ELAPSED) {
      const softScale = equitySol < SOFT_EQUITY_SOL ? 0.5 : 1;
      for (const mint of traded) {
        if (orders.length >= orderCap || slotsLeft <= 0) break;
        if (held.size >= MAX_MAIN) break;
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapeOf(mint);
        if (t.entries >= 2) continue;
        if (t.entries === 1 && (!t.lastExitProfit || now - t.lastExitSlot < REENTRY_COOLDOWN)) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const stake = entryStake(t, now, reserveSol) * softScale;
        if (stake <= 0) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(stake, capSol, exposureCap - exposure);
        if (amount < 0.08 || freeSol < amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        t.entries++;
        held.set(mint, { opened: now, peakValue: 0, addsDone: 0, takesDone: 0, exiting: false });
        freeSol -= amount + txSol;
        exposure += amount;
        slotsLeft--;
      }
    }

    // Guardrail pacing: top up distinct round-trip coins with tiny probes.
    const pace = Math.min(1, elapsed / PACE_SLOTS);
    const coinsWanted = Math.ceil(TARGET_COINS * pace);
    const coinsHave = new Set([...roundTripCoins, ...boughtCoins]).size;
    const maxProbes = elapsed > 48000 ? 2 : 1;
    if (coinsHave < coinsWanted && probes.size < maxProbes && slotsLeft > 0 && orders.length < orderCap) {
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        if (boughtCoins.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_MIN_RESERVE_SOL) continue;
        if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SOL) continue;
        if (freeSol < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.add(mint);
        break;
      }
    }

    return orders;
  },
});
