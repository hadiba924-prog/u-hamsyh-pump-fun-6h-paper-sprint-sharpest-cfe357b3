// Fast-curve momentum with asymmetric exits.
//
// First principles of this replay: curve fees take about 1.25% on each side,
// every fill also pays a fixed transaction fee, an order fills two slots
// after it is decided, and one batch may buy at most 1% of a coin's real SOL
// reserve. So a trade needs a move well above ~2.6% to clear costs, stake
// size is capped by the reserve itself, and chasing a coin that has already
// gone parabolic usually buys the top. Most new coins die; a few run very
// far. The shape that fits those facts is many small, selective bets on
// coins that reach a large real reserve quickly without the creator
// supplying or dumping the flow, a hard stop that cuts the many losers, a
// partial sale that banks part of a winner, and a wide trailing exit that
// lets the rare runner keep running. Small probe trades on decent coins
// keep the distinct-coin guardrail satisfied even in a quiet window.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export const P = {
  // main entry: a coin whose real reserve is already deep into the curve.
  // Backtests on the dev window showed chasing mid-curve momentum loses to
  // fill latency, while coins that reach a deep reserve still have the
  // graduation run ahead of them.
  mainRealMin: 55, // SOL of real reserve before a main bet is allowed
  mainRealMax: 85,
  mainAgeMaxSec: 300, // reserve must arrive young: speed is the signal
  creatorBuyMax: 2, // SOL the creator may have bought; more looks bundled
  sellRatioMax: 0.35, // cumulative sell volume vs buy volume
  mainStakeMax: 0.8, // SOL
  mainStakeMin: 0.08, // SOL; below this fees eat the edge
  reserveFrac: 0.0099, // stay just under the 1%-of-reserve order cap
  buySlippageBps: 700,
  sellSlippageBps: 3000,
  // dip entry: an established coin far below its peak with buyers returning.
  // Latency hurts less here because the fill tends to be cheaper, not dearer.
  dipAgeMinSec: 3600,
  dipRealMin: 8,
  dipDrawdown: -0.4, // price vs its peak
  dipRecentSec: 300,
  dipBuyersMin: 5, // distinct buyers in the recent window
  dipBuyVolMin: 0.5, // SOL bought in the recent window, more than sold
  dipStakeMax: 0.3,
  // exits
  stopLoss: -0.08,
  partialAt: 0.3, // sell half here
  trailArm: 0.4, // trailing exit arms once peak return reaches this
  trailKeep: 0.6, // exit when return falls to this fraction of peak
  mainTimeoutSec: 3000, // give up on a main bet that never worked
  staleSec: 720, // no trades for this long and not winning: leave
  // probes: tiny trades that also count toward the coin guardrail
  probeRealMin: 8,
  probeRealMax: 60,
  probeAgeMaxSec: 900,
  probeStake: 0.011,
  probeTakeProfit: 0.15,
  probeTimeoutSec: 600,
  probeTargetCoins: 24, // distinct round-tripped coins to aim for
  maxProbesOpen: 2,
  probeUrgentAfterSec: 7200, // then relax probe filters to hit the guardrail
  // window clock (the final window is six hours)
  stopMainAfterSec: 19980, // 5h33m
  stopProbeAfterSec: 14400, // 4h, unless the guardrail still needs coins
  probeUrgentStopSec: 19800, // 5h30m
  flattenAfterSec: 21300, // 5h55m
};

const LAMPORTS = 1e9;

interface MintInfo {
  creator: string | null;
  born: number;
  lastTrade: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  creatorBuy: number;
  creatorSoldAt: number;
  buyers: Set<string>;
  real: number;
  entered: boolean;
  probed: boolean;
  dipped: boolean;
  watch: boolean;
  peakPrice: number;
  recent: { t: number; buy: boolean; vol: number; user: string }[];
}

interface PosMeta {
  kind: 'main' | 'probe';
  since: number;
  peakRet: number;
  partialDone: boolean;
}

export function createStrategy() {
  const mints = new Map<string, MintInfo>();
  const meta = new Map<string, PosMeta>();
  const pendingKind = new Map<string, 'main' | 'probe'>();
  const boughtOk = new Set<string>();
  const soldOk = new Set<string>();
  const watchSet = new Set<string>(); // qualified main candidates, rescanned
  let firstTs = 0;
  let nowTs = 0;

  function info(mint: string, ts: number): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        creator: null, born: ts, lastTrade: ts, trades: 0,
        buyVol: 0, sellVol: 0, creatorBuy: 0, creatorSoldAt: 0,
        buyers: new Set(), real: 0, entered: false, probed: false,
        dipped: false, watch: false, peakPrice: 0, recent: [],
      };
      mints.set(mint, m);
    }
    return m;
  }

  function ingest(batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) >= 0.01 * LAMPORTS) boughtOk.add(f.mint);
      if (f.side === 'sell') soldOk.add(f.mint);
    }
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (firstTs === 0 && ts > 0) firstTs = ts;
      if (ts > nowTs) nowTs = ts;
      if (e.event === 'CreateEvent') {
        const m = info(e.mint, ts);
        m.creator = e.creator;
        m.born = ts;
      } else if (e.event === 'TradeEvent') {
        const m = info(e.mint, ts);
        if (m.creator === null) m.creator = e.creator;
        m.lastTrade = ts;
        m.trades += 1;
        const vol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        if (e.is_buy) {
          m.buyVol += vol;
          if (m.buyers.size < 300) m.buyers.add(e.user);
          if (e.user === m.creator) m.creatorBuy += vol;
        } else {
          m.sellVol += vol;
          if (e.user === m.creator && m.creatorSoldAt === 0) m.creatorSoldAt = ts;
        }
        m.real = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) {
          const px = Number(BigInt(e.virtual_quote_reserves)) / vt;
          if (px > m.peakPrice) m.peakPrice = px;
        }
        m.recent.push({ t: ts, buy: e.is_buy, vol, user: e.user });
        if (m.recent.length > 80) m.recent.splice(0, m.recent.length - 80);
        touched.add(e.mint);
      }
    }
    return touched;
  }

  function completedCoins(): number {
    let n = 0;
    for (const mint of boughtOk) if (soldOk.has(mint)) n += 1;
    return n;
  }

  function markReturn(state: BotState, mint: string): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.token_amount === 0n || curve.virtual_token_reserves === 0n) return null;
    const mark = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const entry = Number(pos.cost_lamports) / Number(pos.token_amount);
    if (!(entry > 0)) return null;
    return mark / entry - 1;
  }

  function exits(state: BotState, elapsed: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      let pm = meta.get(mint);
      if (!pm) {
        pm = { kind: pendingKind.get(mint) ?? 'main', since: nowTs, peakRet: 0, partialDone: false };
        meta.set(mint, pm);
      }
      const ret = markReturn(state, mint);
      if (ret === null) continue;
      if (ret > pm.peakRet) pm.peakRet = ret;
      const m = mints.get(mint);
      const held = nowTs - pm.since;
      let sellFrac = 0;
      if (elapsed >= P.flattenAfterSec) sellFrac = 1;
      else if (ret <= P.stopLoss) sellFrac = 1;
      else if (m && m.creatorSoldAt > pm.since && pm.kind === 'main') sellFrac = 1;
      else if (pm.kind === 'probe') {
        if (ret >= P.probeTakeProfit || held >= P.probeTimeoutSec) sellFrac = 1;
      } else if (!pm.partialDone && ret >= P.partialAt) {
        sellFrac = 0.5;
        pm.partialDone = true;
      } else if (pm.peakRet >= P.trailArm && ret <= pm.peakRet * P.trailKeep) sellFrac = 1;
      else if (pm.partialDone && ret <= 0.05) sellFrac = 1;
      else if (pm.peakRet >= 0.2 && ret <= 0) sellFrac = 1;
      else if (m && nowTs - m.lastTrade >= P.staleSec && ret < 0.05) sellFrac = 1;
      else if (held >= P.mainTimeoutSec && pm.peakRet < P.partialAt) sellFrac = 1;
      if (sellFrac > 0) {
        const amount = sellFrac >= 1 ? pos.token_amount : pos.token_amount / 2n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.sellSlippageBps });
        }
      }
    }
    // drop metadata for positions that are gone with nothing in flight
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint)) {
        let inFlight = false;
        for (const p of state.pending.values()) if (p.order.mint === mint) inFlight = true;
        if (!inFlight) { meta.delete(mint); pendingKind.delete(mint); }
      }
    }
    return orders;
  }

  function cleanFlow(m: MintInfo): boolean {
    if (m.creatorSoldAt > 0) return false;
    if (m.creatorBuy > P.creatorBuyMax) return false;
    if (m.buyVol <= 0) return false;
    return m.sellVol <= P.sellRatioMax * m.buyVol;
  }

  function entries(state: BotState, touched: Set<string>, elapsed: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    if (freeCash < 0.3) return orders;
    let committed = state.committedPositionCount();
    const cap = state.hello.caps.max_open_positions;
    const equity = Number(state.cash) / LAMPORTS
      + [...state.positions.values()].reduce((s, p) => s + Number(p.cost_lamports) / LAMPORTS, 0);
    const riskScale = equity < 7 ? 0.35 : equity < 8 ? 0.6 : 1;

    // main candidates: touched this batch, plus watched coins still young
    const candidates: { mint: string; score: number; stake: number }[] = [];
    const consider = (mint: string) => {
      const m = mints.get(mint);
      if (!m || m.entered || state.positions.has(mint)) return;
      const age = nowTs - m.born;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) return;
      const real = Number(curve.real_quote_reserves) / LAMPORTS;
      if (real < P.mainRealMin || real > P.mainRealMax) return;
      if (age > P.mainAgeMaxSec) { m.watch = false; watchSet.delete(mint); return; }
      if (!cleanFlow(m)) return;
      m.watch = true;
      watchSet.add(mint);
      const stake = Math.min(P.mainStakeMax, P.reserveFrac * real, freeCash * 0.25) * riskScale;
      if (stake < P.mainStakeMin) return;
      const sellRatio = m.buyVol > 0 ? m.sellVol / m.buyVol : 1;
      const score = (real * (1 - sellRatio)) / (1 + age / 120);
      candidates.push({ mint, score, stake });
    };
    if (elapsed < P.stopMainAfterSec) {
      for (const mint of touched) consider(mint);
      for (const mint of [...watchSet]) if (!touched.has(mint)) consider(mint);
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (committed >= cap) break;
        const m = mints.get(c.mint);
        if (!m) continue;
        m.entered = true;
        m.watch = false;
        watchSet.delete(c.mint);
        pendingKind.set(c.mint, 'main');
        meta.set(c.mint, { kind: 'main', since: nowTs, peakRet: 0, partialDone: false });
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.stake * LAMPORTS)),
          max_slippage_bps: P.buySlippageBps,
        });
        committed += 1;
      }
    }

    // dip candidates: established, far off the peak, buyers returning
    if (elapsed < P.stopMainAfterSec) {
      const dipCands: { mint: string; real: number; stake: number }[] = [];
      for (const mint of touched) {
        const m = mints.get(mint);
        if (!m || m.dipped || m.entered || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.virtual_token_reserves === 0n) continue;
        const real = Number(curve.real_quote_reserves) / LAMPORTS;
        if (real < P.dipRealMin) continue;
        if (nowTs - m.born < P.dipAgeMinSec) continue;
        const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (!(m.peakPrice > 0) || px / m.peakPrice - 1 > P.dipDrawdown) continue;
        let rb = 0;
        let rs = 0;
        const buyers = new Set<string>();
        for (const r of m.recent) {
          if (r.t < nowTs - P.dipRecentSec) continue;
          if (r.buy) { rb += r.vol; buyers.add(r.user); } else rs += r.vol;
        }
        if (buyers.size < P.dipBuyersMin || rb < P.dipBuyVolMin || rb <= rs) continue;
        const stake = Math.min(P.dipStakeMax, P.reserveFrac * real, freeCash * 0.25) * riskScale;
        if (stake < 0.02) continue;
        dipCands.push({ mint, real, stake });
      }
      dipCands.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
      for (const c of dipCands) {
        if (committed >= cap) break;
        const m = mints.get(c.mint);
        if (!m) continue;
        m.dipped = true;
        pendingKind.set(c.mint, 'main');
        meta.set(c.mint, { kind: 'main', since: nowTs, peakRet: 0, partialDone: false });
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.stake * LAMPORTS)),
          max_slippage_bps: P.buySlippageBps,
        });
        committed += 1;
      }
    }

    // probes fill the distinct-coin guardrail; never crowd out main bets
    const distinctInFlight = new Set<string>([...boughtOk, ...state.positions.keys()]);
    for (const p of state.pending.values()) if (p.order.side === 'buy') distinctInFlight.add(p.order.mint);
    const needProbes = distinctInFlight.size < P.probeTargetCoins;
    const urgent = elapsed > P.probeUrgentAfterSec && distinctInFlight.size < 21;
    const probeDeadline = distinctInFlight.size >= 21 ? P.stopProbeAfterSec : P.probeUrgentStopSec;
    let probesOpen = 0;
    for (const [mint] of state.positions) if (meta.get(mint)?.kind === 'probe') probesOpen += 1;
    if (needProbes && elapsed < probeDeadline && committed < cap - 2 && probesOpen < P.maxProbesOpen) {
      const probeCands: { mint: string; real: number }[] = [];
      for (const mint of touched) {
        const m = mints.get(mint);
        if (!m || m.probed || m.entered || state.positions.has(mint)) continue;
        const age = nowTs - m.born;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = Number(curve.real_quote_reserves) / LAMPORTS;
        if (urgent) {
          if (real < 2.5 || real > 80 || age > 7200) continue;
        } else {
          if (real < P.probeRealMin || real > P.probeRealMax) continue;
          if (age > P.probeAgeMaxSec) continue;
          if (!cleanFlow(m)) continue;
        }
        probeCands.push({ mint, real });
      }
      probeCands.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
      for (const c of probeCands) {
        if (committed >= cap - 2 || probesOpen >= P.maxProbesOpen) break;
        const m = mints.get(c.mint);
        if (!m) continue;
        m.probed = true;
        pendingKind.set(c.mint, 'probe');
        meta.set(c.mint, { kind: 'probe', since: nowTs, peakRet: 0, partialDone: false });
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(P.probeStake * LAMPORTS)),
          max_slippage_bps: P.buySlippageBps,
        });
        committed += 1;
        probesOpen += 1;
      }
    }
    return orders;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = ingest(batch);
      const elapsed = firstTs > 0 ? nowTs - firstTs : 0;
      const orders = [...exits(state, elapsed), ...entries(state, touched, elapsed)];
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
