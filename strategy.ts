// Pump.fun 6H Paper Sprint — deterministic trading strategy.
//
// Design (see NOTES.md for the three variants weighed): liquidity-gated
// momentum. Most pump.fun launches die, and every round trip pays roughly
// 2.5% in curve fees plus tx fees and 2-slot latency slippage, so the bot
// only buys coins that have already proven real demand — a meaningful real
// SOL reserve, many distinct buyers, buy volume dominating sell volume over
// the last ~60 slots, and a price that is rising but not yet vertical.
// Winners are pyramided as their reserve (and therefore the 1%-of-reserve
// order cap) grows; losers are cut by a hard stop, winners are protected by
// a trailing stop, and stale positions are recycled by a time stop so the
// 5 position slots keep working. A pacing rule relaxes the entry filter as
// the window ages if the 20-distinct-mint guardrail is not yet met, ending
// in small "probe" buys of the most liquid active coins — the guardrail is
// a hard ranking gate, so it is treated as a deadline, not a hope.
//
// Deterministic: no clock, no environment, no Math.random. All decisions
// derive from batch contents; ties break by mint address.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Entry filter (normal tier).
const MIN_RESERVE_SOL = 20; // real SOL reserve: proven demand, usable size cap
const MAX_RESERVE_SOL = 72; // near migration (~85) the curve life is ending
const MIN_TRADES = 60;
const MIN_BUYERS = 25;
const MIN_RET_60 = 0.55; // +55% over ~60 slots: a real breakout, not noise
const MAX_RET_60 = 2.2; // already vertical: blow-off risk, skip
const MIN_BUY_VOL_60 = 2; // SOL of buy volume in the window
const BUY_DOMINANCE = 2.2; // buy volume >= 2.2x sell volume
const MIN_AGE_SLOTS = 20;
const WINDOW_SLOTS = 60; // momentum lookback for return + buy/sell volume

// Sizing.
const MAX_ENTRY_SOL = 0.55;
const MAX_POSITION_COST_SOL = 1.1; // including pyramid adds
const MIN_ORDER_SOL = 0.03;
const MAX_ADDS = 2;
const ADD_COOLDOWN_SLOTS = 120;

// Exits.
const STOP_LOSS = -0.12;
const TAKE_PROFIT = 0.45;
const TRAIL_ARM_GAIN = 0.3; // peak gain that arms the trailing stop
const TRAIL_DRAWDOWN = 0.15; // sell when price falls 15% from its peak
const TIME_STOP_SLOTS = 700; // stale-position recycle, a few minutes
const TIME_STOP_MAX_GAIN = 0.08;
const PROBE_MAX_HOLD_SLOTS = 400;

const REENTRY_COOLDOWN_SLOTS = 3000;
const MAX_ENTRIES_PER_MINT = 1;
const GUARDRAIL_MINTS = 20;

interface HistPoint {
  slot: number;
  price: number;
  cumBuy: number;
  cumSell: number;
  cumTrades: number;
}

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  cumBuy: number;
  cumSell: number;
  hist: HistPoint[];
  entries: number;
  cooldownUntil: number;
}

interface HeldInfo {
  entrySlot: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  probe: boolean;
}

export class Strategy {
  private stats = new Map<string, MintStats>();
  private held = new Map<string, HeldInfo>();
  private probeMints = new Set<string>();
  private distinctBought = new Set<string>();
  private firstSlot = -1;
  private batches = 0;
  private initialCapitalSol = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot < 0) {
      this.firstSlot = slot;
      this.initialCapitalSol = Number(state.hello.capital.lamports) / LAMPORTS;
    }
    this.batches++;

    this.ingest(batch);
    this.syncHeld(state, batch);

    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // 1) Exits first: freeing a slot and stopping a bleed beats any entry.
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      if (this.shouldExit(state, mint, pos.token_amount, pos.cost_lamports, slot)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 2000,
        });
        pendingMints.add(mint);
      }
    }

    const equitySol = this.equitySol(state);
    const drawdown = this.initialCapitalSol > 0
      ? 1 - equitySol / this.initialCapitalSol
      : 0;
    const elapsed = slot - this.firstSlot;
    const guardrailShort = this.distinctBought.size < GUARDRAIL_MINTS;

    // 2) Pyramid into proven winners still showing buy dominance.
    if (drawdown < 0.3) {
      for (const [mint, pos] of state.positions) {
        if (pendingMints.has(mint) || orders.length >= 8) continue;
        const add = this.pyramidOrder(state, mint, pos.cost_lamports, slot);
        if (add) {
          orders.push(add);
          pendingMints.add(mint);
        }
      }
    }

    // 3) New entries, only among mints that traded in this very batch
    //    (momentum must be live, and the scan stays O(batch), not O(universe)).
    const committed = state.committedPositionCount()
      + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    const maxPositions = state.hello.caps.max_open_positions;
    if (committed < maxPositions && drawdown < 0.45) {
      const tier = this.entryTier(elapsed, guardrailShort);
      // Full-filter candidates always come first at full size; the relaxed /
      // probe tier only fills slots the full filter left empty, so guardrail
      // pacing never downgrades a genuine breakout to a probe.
      const candidates = this.candidates(state, batch, slot, 0, pendingMints)
        .map((c) => ({ ...c, tier: 0 }));
      if (tier > 0) {
        const chosen = new Set(candidates.map((c) => c.mint));
        for (const c of this.candidates(state, batch, slot, tier, pendingMints)) {
          if (!chosen.has(c.mint)) candidates.push({ ...c, tier });
        }
      }
      let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
      for (const o of orders) {
        if (o.side === 'buy') freeCashSol -= Number(o.quote_lamports) / LAMPORTS;
      }
      let slotsLeft = maxPositions - committed;
      for (const cand of candidates) {
        if (slotsLeft <= 0 || orders.length >= 8) break;
        const sizeSol = Math.min(
          cand.maxBuySol * 0.95,
          cand.tier === 2 ? 0.12 : MAX_ENTRY_SOL,
          freeCashSol * 0.3,
        );
        if (sizeSol < (cand.tier === 2 ? 0.02 : MIN_ORDER_SOL)) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
          max_slippage_bps: 1000,
        });
        if (cand.tier === 2) this.probeMints.add(cand.mint);
        const st = this.stats.get(cand.mint);
        if (st) st.entries++;
        freeCashSol -= sizeSol;
        slotsLeft--;
      }
    }

    if (this.batches % 2000 === 0) this.prune(slot);
    return orders;
  }

  // ------------------------------------------------------------- ingestion

  private ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.stats.has(e.mint)) {
          this.stats.set(e.mint, {
            firstSlot: e.slot, lastSlot: e.slot, trades: 0,
            buyers: new Set(), cumBuy: 0, cumSell: 0,
            hist: [], entries: 0, cooldownUntil: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let st = this.stats.get(e.mint);
        if (!st) {
          st = {
            firstSlot: e.slot, lastSlot: e.slot, trades: 0,
            buyers: new Set(), cumBuy: 0, cumSell: 0,
            hist: [], entries: 0, cooldownUntil: 0,
          };
          this.stats.set(e.mint, st);
        }
        const sol = Number(e.quote_amount) / LAMPORTS;
        st.lastSlot = e.slot;
        st.trades++;
        if (e.is_buy) {
          st.cumBuy += sol;
          if (st.buyers.size < 96) st.buyers.add(e.user);
        } else {
          st.cumSell += sol;
        }
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : 0;
        const last = st.hist[st.hist.length - 1];
        if (!last || e.slot - last.slot >= 4) {
          st.hist.push({
            slot: e.slot, price,
            cumBuy: st.cumBuy, cumSell: st.cumSell, cumTrades: st.trades,
          });
          if (st.hist.length > 600) {
            st.hist = st.hist.filter((h) => h.slot >= e.slot - 2400);
          }
        }
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled'
        && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
        this.distinctBought.add(f.mint);
      }
    }
  }

  private syncHeld(state: BotState, batch: Batch): void {
    for (const mint of state.positions.keys()) {
      if (!this.held.has(mint)) {
        this.held.set(mint, {
          entrySlot: batch.slot,
          peakPrice: this.priceOf(state, mint),
          adds: 0,
          lastAddSlot: batch.slot,
          probe: this.probeMints.has(mint),
        });
      }
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) {
        this.held.delete(mint);
        this.probeMints.delete(mint);
        const st = this.stats.get(mint);
        if (st) st.cooldownUntil = batch.slot + REENTRY_COOLDOWN_SLOTS;
      }
    }
  }

  private priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  /** Approximate SOL proceeds of selling the whole position now, fees in. */
  private sellValueSol(state: BotState, mint: string, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c) return 0;
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    const vt = Number(c.virtual_token_reserves);
    const t = Number(tokens);
    if (vt <= 0 || t <= 0) return 0;
    return (vq * t) / (vt + t) * 0.9875;
  }

  private equitySol(state: BotState): number {
    let eq = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      eq += this.sellValueSol(state, mint, pos.token_amount);
    }
    return eq;
  }

  // ----------------------------------------------------------------- exits

  private shouldExit(
    state: BotState, mint: string, tokens: bigint, costLamports: bigint, slot: number,
  ): boolean {
    const info = this.held.get(mint);
    const curve = state.curves.get(mint);
    if (curve?.complete) return false; // harness closes it; ordering only rejects
    const costSol = Number(costLamports) / LAMPORTS;
    const valueSol = this.sellValueSol(state, mint, tokens);
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    const price = this.priceOf(state, mint);
    const heldSlots = info ? slot - info.entrySlot : 0;

    if (info && price > info.peakPrice) info.peakPrice = price;

    if (pnl <= STOP_LOSS) return true;
    if (pnl >= TAKE_PROFIT) return true;
    if (info && info.peakPrice > 0 && price > 0) {
      // Trailing stop, armed only once the position has really run: peak
      // price vs the average entry implied by cost/value is approximated by
      // requiring current pnl to have been strong — use peak/current ratio
      // plus a positive pnl so a flat position is not trailed out early.
      const offPeak = 1 - price / info.peakPrice;
      if (pnl > 0.1 && offPeak >= TRAIL_DRAWDOWN) return true;
      if (pnl > TRAIL_ARM_GAIN && offPeak >= TRAIL_DRAWDOWN * 0.7) return true;
    }
    if (info?.probe && heldSlots >= PROBE_MAX_HOLD_SLOTS && pnl < 0.25) return true;
    if (heldSlots >= TIME_STOP_SLOTS && pnl < TIME_STOP_MAX_GAIN) return true;
    // Momentum death: sellers dominating the recent window while underwater.
    if (heldSlots >= 300 && pnl < -0.08) {
      const w = this.window(mint, slot);
      if (w && w.sellVol > w.buyVol * 1.5 && w.sellVol > 0.3) return true;
    }
    // Liquidity drained: get out while a fill is still possible.
    if (curve && Number(curve.real_quote_reserves) / LAMPORTS < 1.2 && pnl < 0) {
      return true;
    }
    return false;
  }

  private pyramidOrder(
    state: BotState, mint: string, costLamports: bigint, slot: number,
  ): OrderInput | null {
    const info = this.held.get(mint);
    if (!info || info.probe || info.adds >= MAX_ADDS) return null;
    if (slot - info.lastAddSlot < ADD_COOLDOWN_SLOTS) return null;
    const costSol = Number(costLamports) / LAMPORTS;
    if (costSol >= MAX_POSITION_COST_SOL) return null;
    const pos = state.positions.get(mint);
    if (!pos) return null;
    const pnl = costSol > 0
      ? this.sellValueSol(state, mint, pos.token_amount) / costSol - 1
      : 0;
    if (pnl < 0.25 || pnl > 0.9) return null;
    const w = this.window(mint, slot);
    if (!w || w.buyVol < w.sellVol * 1.5 || w.ret < 0.05) return null;
    const curve = state.curves.get(mint);
    if (!curve || Number(curve.real_quote_reserves) / LAMPORTS < 10) return null;
    const maxBuySol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
    const sizeSol = Math.min(
      maxBuySol * 0.95,
      MAX_POSITION_COST_SOL - costSol,
      freeCashSol * 0.25,
    );
    if (sizeSol < MIN_ORDER_SOL) return null;
    info.adds++;
    info.lastAddSlot = slot;
    return {
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: 1000,
    };
  }

  // --------------------------------------------------------------- entries

  /**
   * Tier 0: full filter. Tier 1: relaxed, when the window is ageing and the
   * 20-mint guardrail is still short. Tier 2: small probes of liquid active
   * coins — guardrail insurance, sized so a total loss is a rounding error.
   * Elapsed is in slots; a 6h window is roughly 54,000 slots.
   */
  private entryTier(elapsed: number, guardrailShort: boolean): number {
    if (!guardrailShort) return 0;
    if (elapsed > 14000) return 2;
    if (elapsed > 5000) return 1;
    return 0;
  }

  private candidates(
    state: BotState, batch: Batch, slot: number, tier: number,
    pendingMints: Set<string>,
  ): { mint: string; maxBuySol: number; score: number }[] {
    const seen = new Set<string>();
    const out: { mint: string; maxBuySol: number; score: number }[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const mint = e.mint;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const st = this.stats.get(mint);
      const curve = state.curves.get(mint);
      if (!st || !curve || curve.complete) continue;
      if (st.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot < st.cooldownUntil) continue;
      if (slot - st.firstSlot < MIN_AGE_SLOTS) continue;

      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const maxBuySol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const w = this.window(mint, slot);
      if (!w) continue;

      let ok: boolean;
      if (tier === 0) {
        ok = reserveSol >= MIN_RESERVE_SOL && reserveSol <= MAX_RESERVE_SOL
          && st.trades >= MIN_TRADES && st.buyers.size >= MIN_BUYERS
          && w.ret >= MIN_RET_60 && w.ret <= MAX_RET_60
          && w.buyVol >= MIN_BUY_VOL_60
          && w.buyVol >= w.sellVol * BUY_DOMINANCE;
      } else if (tier === 1) {
        ok = reserveSol >= 3.5 && reserveSol <= MAX_RESERVE_SOL
          && st.trades >= 18 && st.buyers.size >= 8
          && w.ret >= 0.08 && w.ret <= MAX_RET_60
          && w.buyVol >= 0.4
          && w.buyVol >= w.sellVol * 1.3;
      } else {
        ok = reserveSol >= 2.5 && reserveSol <= MAX_RESERVE_SOL
          && st.trades >= 12
          && w.ret >= -0.05 && w.ret <= MAX_RET_60
          && w.buyVol >= 0.3
          && w.buyVol >= w.sellVol;
      }
      if (!ok) continue;

      const score = Math.log1p(w.buyVol) * 2
        + Math.min(w.ret, 1.5)
        + Math.log1p(reserveSol) * 0.5
        + Math.min(st.buyers.size, 60) / 60;
      out.push({ mint, maxBuySol, score });
    }
    out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return out;
  }

  /** Price return and buy/sell volume over the last WINDOW_SLOTS slots. */
  private window(
    mint: string, slot: number,
  ): { ret: number; buyVol: number; sellVol: number } | null {
    const st = this.stats.get(mint);
    if (!st || st.hist.length === 0) return null;
    const now = st.hist[st.hist.length - 1];
    let then = st.hist[0];
    for (let i = st.hist.length - 1; i >= 0; i--) {
      if (st.hist[i].slot <= slot - WINDOW_SLOTS) { then = st.hist[i]; break; }
      then = st.hist[i];
    }
    if (then.price <= 0 || now.price <= 0) return null;
    return {
      ret: now.price / then.price - 1,
      buyVol: Math.max(0, st.cumBuy - then.cumBuy),
      sellVol: Math.max(0, st.cumSell - then.cumSell),
    };
  }

  private prune(slot: number): void {
    for (const [mint, st] of this.stats) {
      if (st.lastSlot < slot - 8000 && !this.held.has(mint)) {
        this.stats.delete(mint);
      }
    }
  }
}
