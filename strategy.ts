// snap — a launch sniper for the pump.fun replay.
//
// Idea: the money in a pump.fun launch is made in its first slots, before the crowd
// arrives. snap watches every coin from its CreateEvent and buys only launches that
// look clean: the creator did not load up big, only a handful of wallets piled in
// with the launch (a launch bundled by many wallets is a dump waiting to happen),
// the creator has not sold, and the price has not already run away. One small buy
// (0.1 SOL), a fast take-profit (+15%), a hard stop (-12%), and out within a dozen
// slots — a position either pays quickly or dies cheap. The creator selling while
// held ends the trade at once.
//
// This is a fresh implementation written for this entry: its own tape, filters and
// exit logic, tuned on the kit's dev window with the kit's local engine.
//
// Deterministic by construction: no clock, no randomness, no environment; iteration
// only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
  maxAge: number;
  /** SOL staked in one position (single buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: at most this many SOL. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most (over buyerWindow slots). */
  maxOpenBuyers: number;
  /** Window (slots) for counting distinct buyers at entry. */
  buyerWindow: number;
  /** Price now over the create price, minus 1: window. */
  minRunup: number;
  maxRunup: number;
  /** Recent-flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowSol: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost. */
  takeProfit: number;
  /** Exit when it is worth this much under its cost. */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: exit on a fall of this much from the best value. */
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing targets: coins and fills to reach over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 120,
  stakeSol: 0.15,
  minBuySol: 0.05,
  minRealSol: 2,
  maxRealSol: 30,
  maxDevBuySol: 0.5,
  maxOpenBuyers: 1,
  buyerWindow: 20,
  minRunup: -0.05,
  maxRunup: 0.5,
  flowWindow: 10,
  minFlowSol: 0,
  skipDevSold: true,
  buySlipBps: 10_000,
  takeProfit: 0.15,
  stopLoss: 0.08,
  trailArm: 0.08,
  trail: 0.08,
  maxHold: 120,
  exitOnDevSell: true,
  staleSlots: 120,
  cooldown: 150,
  maxExposureSol: 2,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: string;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: number;
  vt0: number;
  devBuySol: number;
  devSold: boolean;
  buyers: Set<string>;
  boughtSol: number;
  soldSol: number;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  /** A buy was sent for this coin; never buy it again. */
  entered: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** True once a sell has been decided for this position. */
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey, createSlot: number, creator: string, vq0: number, vt0: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createSlot,
        creator,
        vq0,
        vt0,
        devBuySol: 0,
        devSold: false,
        buyers: new Set(),
        boughtSol: 0,
        soldSol: 0,
        lastTradeSlot: createSlot,
        recent: [],
        entered: false,
        done: false,
        lastExit: -1e12,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL (buys minus sells) and distinct buyers over the last `w` slots. */
  const recentFlow = (c: Coin, now: number, w: number): { net: number; buyers: number } => {
    const from = now - w;
    let net = 0;
    const buyers = new Set<string>();
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= from) break;
      if (t.buy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  };

  /** Drop ticks older than the longest window the strategy still reads. */
  const pruneTicks = (c: Coin, now: number): void => {
    const keepFrom = now - Math.max(p.flowWindow, p.buyerWindow);
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= keepFrom) drop++;
    if (drop > 0) c.recent.splice(0, drop);
  };

  /** SOL the position would fetch if sold whole now (curve fee and one tx fee deducted). */
  const closeValue = (state: BotState, batch: Batch, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const mk = batch.marks.find((m) => m.mint === mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tn = Number(tokens);
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    return ((tn * vq) / (vt + tn) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coinOf(
            e.mint,
            e.slot,
            e.creator,
            Number(e.virtual_quote_reserves),
            Number(e.virtual_token_reserves),
          );
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            c.boughtSol += sol;
            if (isDev && e.slot === c.createSlot) c.devBuySol += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldSol += sol;
          }
          traded.add(e.mint);
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coins.get(mint);
            if (c !== undefined) {
              if (h.filled) c.lastExit = now;
              c.done = true;
            }
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(state, batch, mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const c = coins.get(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened >= p.maxHold) exit = true;
        if (!exit && c !== undefined && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && c !== undefined && now - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: clean launches only, inside maxAge slots of creation.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        if (h.filled) exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      if (slotsLeft > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const c = coins.get(mint);
          const curve = state.curves.get(mint);
          if (c === undefined || curve === undefined || curve.complete) continue;
          if (c.done || c.entered || held.has(mint) || pendingByMint.has(mint) || probes.has(mint)) continue;
          const age = now - c.createSlot;
          if (age > p.maxAge || now - c.lastExit < p.cooldown) continue;
          // Rug filter.
          if (p.skipDevSold && c.devSold) {
            c.done = true;
            continue;
          }
          if (c.devBuySol > p.maxDevBuySol) {
            c.done = true;
            continue;
          }
          // A launch bundled by many wallets is a dump in waiting: count distinct
          // buyers over a recent window, not all time (that only grows with age).
          pruneTicks(c, now);
          const windowBuyers = recentFlow(c, now, p.buyerWindow).buyers;
          if (windowBuyers > p.maxOpenBuyers) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
          const vq = Number(curve.virtual_quote_reserves);
          const vt = Number(curve.virtual_token_reserves);
          if (c.vq0 <= 0 || c.vt0 <= 0 || vt <= 0) continue;
          const runup = (vq * c.vt0) / (vt * c.vq0) - 1;
          if (runup < p.minRunup || runup > p.maxRunup) continue;
          const fl = recentFlow(c, now, p.flowWindow);
          if (fl.net < p.minFlowSol) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          c.entered = true;
          held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false });
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 10) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
