// Pump.fun 6h Paper Sprint entry: a dip-buy scalper with guardrail probes.
//
// Idea: most launches that never move are noise, and chasing the first vertical
// leg means buying the top from faster wallets. Instead this bot waits for a
// coin that has already proven demand (its curve price index, relative to the
// launch price, reached roughly 4x its launch price), then pulled back at least 20% from
// that peak without collapsing, bounced off the dip low, and buys only when buyers are visibly coming
// back (a fresh buy of decent size, with another buy just before it). The
// position is then managed mechanically: a hard stop, a trailing exit once
// the trade is well in profit, a maximum holding time, and an exit when the
// coin goes quiet. Stake is capped by the harness order-size cap and by a
// fixed 0.45 SOL, so at most five small positions are ever open against the
// 10 SOL paper portfolio and drawdown stays far from the 50% guardrail.
//
// Separately, small "probe" round trips (0.012 SOL, sold again after about 60
// slots) are paced through the window so the minimum bar of a >=0.01 SOL
// round trip on at least 20 distinct coins is met even in a quiet six hours
// where few dip setups appear. Probes only run when the main strategy is
// behind that pace, one at a time, on liquid coins.
//
// Everything is deterministic: decisions use only batch data (slots, events,
// fills, reserves). No clock, no environment, no randomness.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy parameters -------------------------------------------------
const STAKE_LAMPORTS = 450_000_000n; // 0.45 SOL target stake per dip trade (size cap usually binds first)
const MIN_STAKE_LAMPORTS = 70_000_000n; // skip setups the size cap starves
const PEAK_MIN = 3.9; // price index (vs launch) the coin must have reached: only proven runners
const DIP_MAX = 0.8; // enter at or below this fraction of the peak
const DIP_FLOOR = 0.62; // ...but not below this fraction (a collapse)
const INDEX_MIN = 1.0; // still at or above the launch price
const MIN_REAL_RESERVE = 20_000_000_000n; // 20 SOL real reserve: liquid, meaningful size cap
const RECOVER = 1.08; // price must bounce this far off the post-peak trough
const MIN_TRADES = 10;
const TRIGGER_BUY_LAMPORTS = 50_000_000n; // fresh buy that confirms return
const MAX_ENTRIES_PER_MINT = 1;
const REENTRY_COOLDOWN_SLOTS = 1200;

const STOP = 0.88; // exit at -12% from the entry price index
const TRAIL_ARM = 1.4; // trailing exit arms at +40%
const TRAIL_DROP = 0.92; // ...and exits 8% below the post-entry peak
const TAKE_PROFIT = 1.35; // bank a +35% move outright; these coins fade fast
const MAX_HOLD_SLOTS = 300; // a dip bounce that has not worked in ~2 minutes is dead
const QUIET_SLOTS = 600; // exit a held coin with no trades this long

const PROBE_LAMPORTS = 12_000_000n; // 0.012 SOL probe round trips
const PROBE_MIN_REAL = 2_500_000_000n;
const PROBE_HOLD_SLOTS = 60;
const PROBE_GAP_SLOTS = 300;
const ROUND_TRIP_TARGET = 24; // guardrail is 20; keep a small margin
const PACE_SLOTS_PER_TRIP = 2000; // reach the target by ~48k slots (6h)

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 5000;

// Launch reserves of a fresh pump.fun curve; the price index is the current
// virtual-reserve price divided by this launch price.
const LAUNCH_PRICE = 30_000_000_000 / 1_073_000_000_000_000;

interface MintInfo {
  peak: number;
  trough: number;
  index: number;
  trades: number;
  lastTradeSlot: number;
  lastWasBuy: boolean;
  lastBuyLamports: bigint;
  recentBuySlots: number[];
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  kind: 'dip' | 'probe';
  entryIndex: number;
  peakSinceEntry: number;
  decidedSlot: number;
  sellSent: boolean;
}

const mints = new Map<string, MintInfo>();
const open = new Map<string, OpenTrade>();
const boughtMints = new Set<string>(); // mints with a filled buy
const roundTripped = new Set<string>(); // mints with buy + sell fills
let firstSlot = -1;
let lastProbeSlot = -100000;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (m === undefined) {
    m = {
      peak: 0,
      trough: 0,
      index: 0,
      trades: 0,
      lastTradeSlot: -1,
      lastWasBuy: false,
      lastBuyLamports: 0n,
      recentBuySlots: [],
      entries: 0,
      lastExitSlot: -100000,
    };
    mints.set(mint, m);
  }
  return m;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into bookkeeping first.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') open.delete(f.mint);
        else {
          const t = open.get(f.mint);
          if (t !== undefined) t.sellSent = false;
        }
        continue;
      }
      if (f.side === 'buy') {
        boughtMints.add(f.mint);
      } else {
        if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
        const t = open.get(f.mint);
        if (t !== undefined && !state.positions.has(f.mint)) {
          open.delete(f.mint);
          info(f.mint).lastExitSlot = slot;
        }
      }
    }

    // Update per-mint price/volume tracking from this slot's events.
    const touched: string[] = [];
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'TradeEvent') {
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        m.index = price / LAUNCH_PRICE;
        if (m.index > m.peak) {
          m.peak = m.index;
          m.trough = m.index;
        } else if (m.trough === 0 || m.index < m.trough) {
          m.trough = m.index;
        }
        m.trades += 1;
        m.lastTradeSlot = slot;
        m.lastWasBuy = e.is_buy;
        if (e.is_buy) {
          m.lastBuyLamports = BigInt(e.quote_amount);
          m.recentBuySlots.push(slot);
          if (m.recentBuySlots.length > 8) m.recentBuySlots.shift();
        }
        touched.push(e.mint);
      } else if (e.event === 'CreateEvent') {
        m.index = 1;
        if (m.peak < 1) m.peak = 1;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let committed = state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // ---- exits ------------------------------------------------------------
    for (const [mint, trade] of open) {
      if (trade.sellSent || pendingMints.has(mint)) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue; // buy still in flight or closed
      const m = info(mint);
      if (m.index > trade.peakSinceEntry) trade.peakSinceEntry = m.index;
      const held = slot - trade.decidedSlot;
      let exit = false;
      if (trade.kind === 'probe') {
        exit =
          held >= PROBE_HOLD_SLOTS ||
          m.index >= trade.entryIndex * 1.08 ||
          m.index <= trade.entryIndex * 0.94;
      } else {
        exit =
          m.index <= trade.entryIndex * STOP ||
          m.index >= trade.entryIndex * TAKE_PROFIT ||
          (trade.peakSinceEntry >= trade.entryIndex * TRAIL_ARM &&
            m.index <= trade.peakSinceEntry * TRAIL_DROP) ||
          held >= MAX_HOLD_SLOTS ||
          (held >= 200 && slot - m.lastTradeSlot >= QUIET_SLOTS);
      }
      if (exit && orders.length < maxOrders) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        trade.sellSent = true;
        free -= tx;
      }
    }

    // ---- dip entries --------------------------------------------------------
    const seen = new Set<string>();
    for (const mint of touched) {
      if (orders.length >= maxOrders) break;
      if (seen.has(mint) || open.has(mint) || pendingMints.has(mint)) continue;
      seen.add(mint);
      if (committed >= state.hello.caps.max_open_positions) break;
      const m = info(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (m.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - m.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      if (m.trades < MIN_TRADES || m.peak < PEAK_MIN) continue;
      if (m.index > m.peak * DIP_MAX || m.index < m.peak * DIP_FLOOR) continue;
      if (m.index < INDEX_MIN) continue;
      if (m.trough === 0 || m.index < m.trough * RECOVER) continue;
      if (!m.lastWasBuy || m.lastBuyLamports < TRIGGER_BUY_LAMPORTS) continue;
      const recentBuys = m.recentBuySlots.filter((s) => slot - s <= 30).length;
      if (recentBuys < 2) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
      const cap = state.maxBuyLamports(mint);
      let stake = (cap * 95n) / 100n;
      if (stake > STAKE_LAMPORTS) stake = STAKE_LAMPORTS;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      if (free < stake + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      open.set(mint, {
        kind: 'dip',
        entryIndex: m.index,
        peakSinceEntry: m.index,
        decidedSlot: slot,
        sellSent: false,
      });
      m.entries += 1;
      committed += 1;
      free -= stake + tx;
    }

    // ---- guardrail probes ---------------------------------------------------
    // Count round trips done plus distinct mints already on their way (open or
    // pending) that have not round-tripped yet.
    const prospective = new Set<string>(roundTripped);
    for (const mint of open.keys()) prospective.add(mint);
    for (const mint of pendingMints) prospective.add(mint);
    const elapsed = slot - firstSlot;
    const desired = Math.min(ROUND_TRIP_TARGET, Math.floor(elapsed / PACE_SLOTS_PER_TRIP));
    const probeOpen = [...open.values()].some((t) => t.kind === 'probe');
    if (
      prospective.size < desired &&
      !probeOpen &&
      slot - lastProbeSlot >= PROBE_GAP_SLOTS &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < maxOrders &&
      free >= PROBE_LAMPORTS + tx
    ) {
      for (const mint of touched) {
        if (open.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
        const m = info(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (m.trades < 8 || !m.lastWasBuy) continue;
        if (m.index < 0.7 || m.index > 4) continue;
        if (curve.real_quote_reserves < PROBE_MIN_REAL) continue;
        if (state.maxBuyLamports(mint) < PROBE_LAMPORTS * 2n) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: PROBE_LAMPORTS,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        open.set(mint, {
          kind: 'probe',
          entryIndex: m.index,
          peakSinceEntry: m.index,
          decidedSlot: slot,
          sellSent: false,
        });
        lastProbeSlot = slot;
        break;
      }
    }

    return orders;
  },
});
