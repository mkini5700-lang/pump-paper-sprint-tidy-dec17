// Late-ladder completion runner with scout probes for pumpfun-replay/v2.
//
// Two books in one bot. The scout book buys about 0.2 SOL in
// coins whose real reserve has already climbed past 28 SOL with several
// distinct buyers and buy-dominated flow, and churns them fast: a position
// that has not followed through within a few hundred slots, or that slips
// ~18% under water, is sold. Most scouts lose a little; that is the cost
// of information. The hammer book is where the money is made: when a
// position is up ~45% with the reserve still expanding and flow still
// buy-dominated, the coin is promoted and the bot buys the maximum the
// size cap allows (1% of real reserve per reply) again and again while
// price holds near its highs, skimming a quarter of the position into
// strength every further ~15% leg so cash recycles into the next adds
// and profit is banked before the inevitable round-trip. Promoted
// positions exit on a 28% trail from the peak or on flow reversal.
//
// Sizing is fill-aware: ratios are measured against the actual average
// cost of the filled position, not the decision-time price, because in
// this replay the two slots of latency move price a long way on exactly
// the coins worth trading. Buy slippage limits are tight enough to refuse
// fills that have already run away from the decision price.
//
// Compliance (a round trip with >=0.01 SOL of buys on >=20 distinct
// mints, max drawdown <=50%): every scout is sized above the counting
// floor, so normal churn clears 20 distinct mints with a wide margin. A
// pace schedule still watches projected counted mints against elapsed
// slots; if flow is sparse and the count falls behind, position slots are
// reserved for small capped probes on fresh liquid mints, with the
// reserve threshold relaxing in stages and sub-floor buys accumulating
// across replies (they merge into one round trip) when the cap binds.
// Probe risk is capped at 0.012 SOL each with a short clock exit.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const COUNT_FLOOR = 10_000_000n;
const PROBE_TARGET = 12_000_000n;

export interface Params {
  scoutStake: number; scoutMinReserve: number; scoutMaxAge: number;
  promoteRatio: number; hammerFrac: number; skimFrac: number;
  trail: number; scoutTrail: number; scoutStop: number; scoutClock: number;
  maxMintCost: number; skimLeg: number; scoutBuyers: number; scoutDom: number;
}
export const DEFAULT_PARAMS: Params = {
  scoutStake: 0.2, scoutMinReserve: 28, scoutMaxAge: 6000,
  promoteRatio: 1.45, hammerFrac: 0.04, skimFrac: 0.4,
  trail: 0.72, scoutTrail: 0.88, scoutStop: 0.82, scoutClock: 150,
  maxMintCost: 0.5, skimLeg: 1.06, scoutBuyers: 8, scoutDom: 2.5,
};

interface Track {
  createdSlot: number; creator: string; peakPrice: number; lastPrice: number;
  buyers: Set<string>; creatorBought: number; creatorSold: number;
  recent: { slot: number; buy: number; sell: number }[];
  reserveHist: { slot: number; reserve: number }[];
  scouted: boolean; lastAttempt: number;
}
interface Held {
  kind: 'scout' | 'probe';
  promoted: boolean;
  entrySlot: number; entryReserve: number;
  peakPrice: number; lastSkimPrice: number;
  exitSent: boolean; buysLamports: bigint;
}

function px(vq: bigint, vt: bigint): number { return vt === 0n ? 0 : Number(vq) / Number(vt); }

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const tracks = new Map<string, Track>();
  const held = new Map<string, Held>();
  const counted = new Set<string>();
  const tripBuys = new Map<string, bigint>();
  let firstSlot = -1;
  let startCash = 0n;

  function track(mint: string, slot: number): Track {
    let t = tracks.get(mint);
    if (!t) {
      t = { createdSlot: slot, creator: '', peakPrice: 0, lastPrice: 0, buyers: new Set(), creatorBought: 0, creatorSold: 0, recent: [], reserveHist: [], scouted: false, lastAttempt: -1000 };
      tracks.set(mint, t);
    }
    return t;
  }
  function projected(): number {
    const s = new Set(counted);
    for (const [mint, h] of held) if (h.buysLamports >= COUNT_FLOOR) s.add(mint);
    return s.size;
  }
  function paceTarget(elapsed: number): number {
    if (elapsed < 6000) return 8;
    if (elapsed < 12000) return 14;
    if (elapsed < 20000) return 19;
    if (elapsed < 30000) return 24;
    if (elapsed < 40000) return 28;
    return 30;
  }
  function flow(t: Track): { buy: number; sell: number } {
    let buy = 0, sell = 0;
    for (const r of t.recent) { buy += r.buy; sell += r.sell; }
    return { buy, sell };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) { firstSlot = batch.slot; startCash = state.cash; }
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        tripBuys.set(f.mint, (tripBuys.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        const h = held.get(f.mint);
        if (h) h.buysLamports += BigInt(f.quote_lamports);
      } else {
        if ((tripBuys.get(f.mint) ?? 0n) >= COUNT_FLOOR) counted.add(f.mint);
        if (!state.positions.has(f.mint)) { tripBuys.delete(f.mint); held.delete(f.mint); }
      }
    }

    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = track(e.mint, batch.slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot; t.creator = e.creator;
        t.lastPrice = px(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.peakPrice = t.lastPrice;
      } else if (e.event === 'TradeEvent') {
        const p = px(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.lastPrice = p;
        if (p > t.peakPrice) t.peakPrice = p;
        const reserve = Number(BigInt(e.real_quote_reserves)) / 1e9;
        t.reserveHist.push({ slot: e.slot, reserve });
        const amt = Number(BigInt(e.quote_amount)) / 1e9;
        t.recent.push({ slot: e.slot, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt });
        if (e.is_buy) t.buyers.add(e.user);
        if (e.user === t.creator) { if (e.is_buy) t.creatorBought += amt; else t.creatorSold += amt; }
      }
    }
    for (const mint of touched) {
      const t = tracks.get(mint)!;
      while (t.recent.length && t.recent[0]!.slot < batch.slot - 200) t.recent.shift();
      while (t.reserveHist.length > 2 && t.reserveHist[0]!.slot < batch.slot - 200) t.reserveHist.shift();
    }

    // equity approximation for sizing / risk
    let equity = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const t = tracks.get(mint);
      if (t) equity += Number(pos.token_amount) * t.lastPrice / 1e9;
    }
    const riskScale = equity < Number(startCash) / 1e9 * 0.75 ? 0.4 : equity < Number(startCash) / 1e9 * 0.88 ? 0.65 : 1;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let committed = state.committedPositionCount();
    const anyPromoted = [...held.values()].some((h) => h.promoted);

    // --- held positions: promote, hammer, skim, exit ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (!curve || curve.complete || !t) continue;
      let h = held.get(mint);
      if (!h) {
        h = { kind: 'scout', promoted: false, entrySlot: batch.slot, entryReserve: Number(curve.real_quote_reserves) / 1e9, peakPrice: t.lastPrice, lastSkimPrice: 0, exitSent: false, buysLamports: tripBuys.get(mint) ?? 0n };
        held.set(mint, h);
      }
      const p = px(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p > h.peakPrice) h.peakPrice = p;
      if (h.exitSent || pendingMints.has(mint)) continue;
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : p;
      const ratio = avgCost > 0 ? p / avgCost : 1;
      const age = batch.slot - h.entrySlot;
      const { buy, sell } = flow(t);
      const valueSol = Number(pos.token_amount) * p / 1e9;

      if (h.kind === 'probe') {
        if (h.buysLamports < PROBE_TARGET && age < 300 && orders.length < maxOrders) {
          const cap = state.maxBuyLamports(mint);
          const want = PROBE_TARGET - h.buysLamports;
          const amt = cap < want ? cap : want;
          if (amt >= 2_000_000n && free >= amt + tx) {
            orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 1200 });
            free -= amt + tx;
            continue;
          }
        }
        const entryRatio = ratio;
        if ((age >= 300 || entryRatio >= 1.18 || entryRatio <= 0.8) && orders.length < maxOrders && free >= tx) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          free -= tx; h.exitSent = true;
        }
        continue;
      }

      if (!h.promoted && ratio >= P.promoteRatio && reserve >= h.entryReserve * 1.4 && buy >= 1.4 * Math.max(sell, 0.03)) {
        h.promoted = true;
        h.lastSkimPrice = p;
      }

      let exit = false;
      if (h.promoted) {
        if (p <= h.peakPrice * P.trail) exit = true;
        else if (sell > buy * 1.6 && p <= h.peakPrice * 0.9) exit = true;
        else if (age >= 14000) exit = true;
      } else {
        if (ratio <= P.scoutStop) exit = true;
        else if (ratio >= 1.15 && p <= h.peakPrice * P.scoutTrail) exit = true;
        else if (age >= P.scoutClock && ratio < 1.12) exit = true;
        else if (age >= 2500) exit = true;
      }
      if (exit && orders.length < maxOrders && free >= tx) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        free -= tx; h.exitSent = true;
        continue;
      }

      if (h.promoted && orders.length < maxOrders) {
        // skim into strength to recycle cash
        if (valueSol >= 0.5 && h.lastSkimPrice > 0 && p >= h.lastSkimPrice * P.skimLeg && free >= tx) {
          const part = BigInt(Math.floor(Number(pos.token_amount) * P.skimFrac));
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 4000 });
            free -= tx;
            h.lastSkimPrice = p;
            continue;
          }
        }
        // hammer adds near highs while reserve expands
        const reserveThen = t.reserveHist.length ? t.reserveHist[0]!.reserve : reserve;
        if (p >= h.peakPrice * 0.96 && reserve >= reserveThen && buy >= sell) {
          const cap = state.maxBuyLamports(mint);
          const stake = BigInt(Math.floor(Math.max(0.08, equity * P.hammerFrac) * riskScale * 1e9));
          let amt = cap < stake ? cap : stake;
          const cashReserve = 400_000_000n;
          if (free - amt < cashReserve) amt = free - cashReserve;
          if (amt >= COUNT_FLOOR && free >= amt + tx && Number(h.buysLamports) / 1e9 < P.maxMintCost && valueSol < reserve * 0.18) {
            orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 1200 });
            free -= amt + tx;
          }
        }
      }
    }

    // --- scout entries ---
    const behind = paceTarget(elapsed) - projected();
    const scoutSlotCap = behind > 4 ? maxPositions - 1 : maxPositions;
    interface Cand { mint: string; score: number; reserve: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint)!;
      if (!curve || curve.complete || t.scouted) continue;
      const reserve = Number(curve.real_quote_reserves) / 1e9;
      const age = batch.slot - t.createdSlot;
      if (reserve < P.scoutMinReserve || reserve > 65 || age > P.scoutMaxAge) continue;
      if (t.buyers.size < P.scoutBuyers) continue;
      if (t.creatorSold > Math.max(0.5, t.creatorBought)) continue;
      if (t.peakPrice > 0 && t.lastPrice < t.peakPrice * 0.86) continue;
      const { buy, sell } = flow(t);
      if (buy < P.scoutDom * Math.max(sell, 0.03) || buy < 0.3) continue;
      if (batch.slot - t.lastAttempt < 20) continue;
      cands.push({ mint, reserve, score: Math.log(reserve) + Math.min(1.5, buy / Math.max(reserve, 1)) + Math.min(1, t.buyers.size / 15) });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (orders.length >= maxOrders || committed >= scoutSlotCap) break;
      if (anyPromoted && committed >= maxPositions - 1 && behind <= 0) break;
      const cap = state.maxBuyLamports(c.mint);
      const stake = BigInt(Math.floor(P.scoutStake * riskScale * 1e9));
      const amt = cap < stake ? cap : stake;
      if (amt < COUNT_FLOOR || free < amt + tx) continue;
      const t = tracks.get(c.mint)!;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: 800 });
      free -= amt + tx;
      committed += 1;
      t.scouted = true;
      t.lastAttempt = batch.slot;
      held.set(c.mint, { kind: 'scout', promoted: false, entrySlot: batch.slot, entryReserve: c.reserve, peakPrice: t.lastPrice, lastSkimPrice: 0, exitSent: false, buysLamports: 0n });
    }

    // --- compliance probes if behind pace ---
    if (behind > 0 && committed < maxPositions && orders.length < maxOrders) {
      const tier = elapsed > 38000 ? 0.45 : elapsed > 26000 ? 0.8 : behind > 6 ? 0.9 : 1.3;
      const probes: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint) || counted.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint)!;
        if (!curve || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / 1e9;
        if (reserve < tier || reserve > 60 || batch.slot - t.createdSlot > 9000) continue;
        if (t.peakPrice > 0 && t.lastPrice < t.peakPrice * 0.7) continue;
        probes.push({ mint, reserve, score: reserve });
      }
      probes.sort((a, b) => b.score - a.score);
      for (const c of probes) {
        if (orders.length >= maxOrders || committed >= maxPositions) break;
        const cap = state.maxBuyLamports(c.mint);
        const amt = cap < PROBE_TARGET ? cap : PROBE_TARGET;
        if (amt < 3_000_000n || free < amt + tx) continue;
        const t = tracks.get(c.mint)!;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: 1200 });
        free -= amt + tx;
        committed += 1;
        held.set(c.mint, { kind: 'probe', promoted: false, entrySlot: batch.slot, entryReserve: c.reserve, peakPrice: t.lastPrice, lastSkimPrice: 0, exitSent: false, buysLamports: 0n });
        if (projected() + 1 >= paceTarget(elapsed)) break;
      }
    }

    return orders.slice(0, maxOrders);
  }

  return { onBatch };
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const s = createStrategy();
  await runBot({ onBatch: s.onBatch });
}
