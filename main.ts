// stocks-race-24h bot: session-aware trend following on tokenized stocks.
//
// Protocol: agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout).
// The bot reads hello, then one batch per minute bar, and answers each batch
// with exactly one reply echoing its seq. Orders decided on a batch fill at
// the next bar open.
//
// Strategy shape (all decisions causal, past bars only):
// - Per-asset trend legs: enter on a Donchian breakout (120-bar, or 45-bar
//   near the 240-bar high) inside an EMA20/50 uptrend with 30-minute momentum,
//   ranked by 240-minute momentum across the four assets, gated by market
//   breadth. Staged entries (60% then 40% on confirmation), one pyramid
//   re-add after the first profit take, three staged profit takes, a
//   volatility-scaled hard stop and trailing stop, and a soft EMA exit for
//   failed breakouts.
// - Session risk (bar-clock based): no entries during the US opening burst
//   (14:25-15:05 UTC), no new trend entries after 19:30 UTC, trailing stops
//   tighten after 19:00 UTC, trend positions flatten at the 21:00 UTC US
//   close. The xStocks pools keep trading overnight at DEX prices, but the
//   dev window shows the overnight tape is thin and mean-reverting.
// - Dip scalps only late when fills lag pace; tiny pacing cycles on the two
//   volatile names (NVDAX, TSLAX) from bar 900 if filled orders trail the
//   pace needed for the 20-fill guardrail.
// - Drawdown brake: halve sizes above 6% drawdown, no new entries above
//   12%, flatten everything above 16% (guardrail is 25%).
//
// Costs drive every threshold: a round trip pays roughly 31-42 bps, so
// stops/trails/targets are scaled by each asset's 1-minute volatility and
// low-volatility names (QQQX, SPYX) need stronger momentum to enter and
// trade smaller.

interface SymInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface BarMsg {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface FillMsg {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  price: string;
}

interface PosMsg {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface BatchMsg {
  type: string;
  seq: number;
  t: number;
  bars: BarMsg[];
  fills: FillMsg[];
  account: {
    cash_quote_units: string;
    positions: PosMsg[];
    equity_quote_units: string;
  };
}

type Kind = "tr" | "dip" | "pc";

interface AssetState {
  info: SymInfo;
  closes: number[];
  highs: number[];
  flatFlags: boolean[];
  emaF: number;
  emaS: number;
  rsiG: number;
  rsiL: number;
  prevC: number;
  atr: number;
  lastClose: number;
  seen: boolean;
  // position lifecycle
  stage: number;
  kind: Kind;
  entrySeq: number;
  entryPx: number;
  peak: number;
  tpsDone: number;
  lastAddSeq: number;
  belowEs: number;
  pyr: boolean;
  coolUntil: number;
  retryUntil: number;
}

interface Pending {
  symbol: string;
  kind: Kind;
  action: string; // "open" | "add" | "tp" | "exit"
}

const EMA_F = 20;
const EMA_S = 50;
const DON_LONG = 120;
const DON_SHORT = 45;
const NEAR_HIGH_BPS = 30;
const SIZE_HI = 0.46;
const SIZE_QQQ = 0.34;
const SIZE_SPY = 0.15;
const TRANCHE0 = 0.6;
const ADD_GAIN_BPS = 45;
const ADD_MIN_GAP = 10;
const STOP_K = 18;
const STOP_MIN = 35;
const STOP_MAX = 150;
const TRAIL_K = 12;
const TRAIL_MIN = 28;
const TRAIL_MAX = 105;
const TRAIL_ARM_K = 10;
const TRAIL_ARM_MIN = 45;
const TPS: Array<[number, number]> = [
  [2.0, 0.25],
  [3.2, 0.25],
  [4.6, 0.25],
];
const MOM30_MIN = 30;
const COOL = 16;
const MAXHOLD = 520;
const EXPOSURE_CAP = 0.95;
const ASSET_CAP = 0.46;
const DIP_RSI = 32;
const DIP_SIZE = 0.07;
const DIP_TP = 42;
const DIP_STOP = 50;
const DIP_HOLD = 40;
const DIP_DROP = 40;
const PC_SIZE = 0.05;
const PC_TP = 45;
const PC_STOP = 40;
const PC_HOLD = 45;
const PC_START = 900;
const PC_MIN_FILLS = 27;
const PACE_TARGET = 30;
const WINDOW_BARS = 1440;
// session clock (UTC minutes of day, from bar close time)
const OPEN_SKIP_START = 865; // 14:25
const OPEN_SKIP_END = 905; // 15:05
const ENTRY_CUTOFF_MIN = 1170; // 19:30
const TIGHTEN_MIN = 1140; // 19:00
const FLAT_MIN = 1260; // 21:00

let symbols: string[] = [];
const assets = new Map<string, AssetState>();
let quoteScale = 6;
let filledCount = 0;
let peakEq = 0;
let orderCounter = 0;
const pending = new Map<string, Pending>();

function newAsset(info: SymInfo): AssetState {
  return {
    info,
    closes: [],
    highs: [],
    flatFlags: [],
    emaF: 0,
    emaS: 0,
    rsiG: 0,
    rsiL: 0,
    prevC: 0,
    atr: 0,
    lastClose: 0,
    seen: false,
    stage: 0,
    kind: "tr",
    entrySeq: -999,
    entryPx: 0,
    peak: 0,
    tpsDone: 0,
    lastAddSeq: -999,
    belowEs: 0,
    pyr: false,
    coolUntil: -1,
    retryUntil: -1,
  };
}

function px(info: SymInfo, raw: string): number {
  return Number(raw) / Math.pow(10, info.priceScale);
}

function rsiOf(a: AssetState): number {
  if (a.rsiL === 0) return a.rsiG > 0 ? 100 : 50;
  return 100 - 100 / (1 + a.rsiG / a.rsiL);
}

function momBps(a: AssetState, n: number): number {
  const len = a.closes.length;
  if (len <= n) return 0;
  const past = a.closes[len - 1 - n];
  if (past <= 0) return 0;
  return (a.closes[len - 1] / past - 1) * 10000;
}

function donHigh(a: AssetState, n: number): number {
  const len = a.highs.length;
  let m = 0;
  const start = Math.max(0, len - 1 - n);
  for (let i = start; i < len - 1; i++) {
    if (a.highs[i] > m) m = a.highs[i];
  }
  return m;
}

function fullSize(symbol: string, eq: number): number {
  if (symbol === "NVDAX" || symbol === "TSLAX") return eq * SIZE_HI;
  if (symbol === "QQQX") return eq * SIZE_QQQ;
  return eq * SIZE_SPY;
}

interface OrderOut {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function handleBatch(batch: BatchMsg): void {
  const seq = batch.seq;
  const orders: OrderOut[] = [];

  // 1. settle fills of orders decided on earlier batches
  for (const f of batch.fills) {
    const p = pending.get(f.client_id);
    if (p === undefined) continue;
    pending.delete(f.client_id);
    const a = assets.get(f.symbol);
    if (a === undefined) continue;
    if (f.status === "filled") {
      filledCount++;
      if (f.side === "buy") {
        if (p.action === "open") {
          a.stage = 1;
          a.kind = p.kind;
          a.entrySeq = seq;
          a.entryPx = px(a.info, f.price);
          a.peak = a.entryPx;
          a.tpsDone = 0;
          a.lastAddSeq = seq;
          a.belowEs = 0;
          a.pyr = false;
        } else {
          a.stage += 1;
          a.lastAddSeq = seq;
        }
      } else if (p.action === "tp") {
        a.tpsDone += 1;
      }
    } else {
      // rejected: brief retry cooldown so a persistently rejected signal
      // does not spam an order every bar
      a.retryUntil = seq + 5;
      if (p.action === "open") {
        a.stage = 0;
      }
    }
  }

  // 2. ingest bars, update indicators
  const present = new Set<string>();
  for (const b of batch.bars) {
    const a = assets.get(b.symbol);
    if (a === undefined) continue;
    present.add(b.symbol);
    const c = px(a.info, b.c);
    const h = px(a.info, b.h);
    const l = px(a.info, b.l);
    a.closes.push(c);
    a.highs.push(h);
    a.flatFlags.push(h === l);
    if (a.closes.length > 700) {
      a.closes.shift();
      a.highs.shift();
      a.flatFlags.shift();
    }
    const kf = 2 / (EMA_F + 1);
    const ks = 2 / (EMA_S + 1);
    if (!a.seen) {
      a.emaF = c;
      a.emaS = c;
      a.seen = true;
    } else {
      a.emaF += kf * (c - a.emaF);
      a.emaS += ks * (c - a.emaS);
    }
    if (a.prevC > 0) {
      const ch = c - a.prevC;
      a.rsiG = (a.rsiG * 13) / 14 + Math.max(ch, 0) / 14;
      a.rsiL = (a.rsiL * 13) / 14 + Math.max(-ch, 0) / 14;
      a.atr = a.atr * 0.98 + (Math.abs(ch) / c) * 10000 * 0.02;
    }
    a.prevC = c;
    a.lastClose = c;
  }

  // account snapshot
  const qDiv = Math.pow(10, quoteScale);
  const cash = Number(batch.account.cash_quote_units) / qDiv;
  const eq = Number(batch.account.equity_quote_units) / qDiv;
  if (eq > peakEq) peakEq = eq;
  const dd = peakEq > 0 ? (peakEq - eq) / peakEq : 0;

  const posQty = new Map<string, bigint>();
  const posVal = new Map<string, number>();
  let exposureVal = 0;
  for (const p of batch.account.positions) {
    const a = assets.get(p.symbol);
    if (a === undefined) continue;
    const q = BigInt(p.qty);
    posQty.set(p.symbol, q);
    const v = (Number(q) / Math.pow(10, a.info.qtyScale)) * a.lastClose;
    posVal.set(p.symbol, v);
    exposureVal += v;
  }
  let exposure = eq > 0 ? exposureVal / eq : 0;

  // reset lifecycle for positions that are gone
  for (const sym of symbols) {
    const a = assets.get(sym);
    if (a === undefined) continue;
    const q = posQty.get(sym);
    if ((q === undefined || q === 0n) && a.stage > 0) {
      a.stage = 0;
      a.entryPx = 0;
      a.coolUntil = seq + COOL;
    }
  }

  const clockMin = Math.floor(batch.t / 60000) % 1440;
  const inOpenSkip = clockMin >= OPEN_SKIP_START && clockMin < OPEN_SKIP_END;

  // cross-asset momentum ranking and breadth (240-bar)
  const moms240 = new Map<string, number>();
  let breadthSum = 0;
  let breadthN = 0;
  for (const sym of symbols) {
    const a = assets.get(sym);
    if (a === undefined || a.closes.length <= 240) continue;
    const m = momBps(a, 240);
    moms240.set(sym, m);
    breadthSum += m;
    breadthN++;
  }
  const breadth240 = breadthN > 0 ? breadthSum / breadthN : 0;
  const ranked = [...moms240.keys()].sort((x, y) => {
    const d = (moms240.get(y) as number) - (moms240.get(x) as number);
    if (d !== 0) return d;
    return symbols.indexOf(x) - symbols.indexOf(y);
  });

  const sizeMult = dd > 0.06 ? 0.5 : 1.0;
  const expectedFills = (PACE_TARGET * seq) / WINDOW_BARS;
  const behind = expectedFills - filledCount;
  let paceBoost = 0;
  if (seq > 500 && behind > 3) paceBoost = 1;
  if (seq > 950 && filledCount < 26) paceBoost = 2;

  let cashLeft = cash;

  function pushBuy(sym: string, usdc: number, kind: Kind, action: string): boolean {
    if (orders.length >= 16) return false;
    if (usdc < 1 || usdc > cashLeft) return false;
    const micro = Math.floor(usdc * qDiv);
    if (micro < Math.pow(10, quoteScale)) return false;
    orderCounter++;
    const cid = "b" + seq + "x" + orderCounter;
    orders.push({
      side: "buy",
      client_id: cid,
      symbol: sym,
      notional_quote_units: String(micro),
      max_slippage_bps: 80,
    });
    pending.set(cid, { symbol: sym, kind, action });
    cashLeft -= usdc;
    return true;
  }

  function pushSell(sym: string, qty: bigint, action: string, slip: number): boolean {
    if (orders.length >= 16) return false;
    if (qty <= 0n) return false;
    orderCounter++;
    const cid = "s" + seq + "x" + orderCounter;
    orders.push({
      side: "sell",
      client_id: cid,
      symbol: sym,
      qty: qty.toString(),
      max_slippage_bps: slip,
    });
    pending.set(cid, { symbol: sym, kind: "tr", action });
    return true;
  }

  if (seq >= 130) {
    for (const sym of symbols) {
      const a = assets.get(sym);
      if (a === undefined || !a.seen) continue;
      const c = a.lastClose;
      const q = posQty.get(sym);
      const hasPos = q !== undefined && q > 0n;
      const atr = Math.max(a.atr, 0.3);
      const stopBps = Math.min(STOP_MAX, Math.max(STOP_MIN, STOP_K * atr));
      let trailBps = Math.min(TRAIL_MAX, Math.max(TRAIL_MIN, TRAIL_K * atr));
      if (clockMin >= TIGHTEN_MIN) trailBps *= 0.65;
      const trendUp = a.emaF > a.emaS && c > a.emaS;
      const trendDown = a.emaF < a.emaS && c < a.emaS;

      if (hasPos) {
        if (c > a.peak) a.peak = c;
        const gain = a.entryPx > 0 ? (c / a.entryPx - 1) * 10000 : 0;
        const held = seq - a.entrySeq;
        a.belowEs = c < a.emaS ? a.belowEs + 1 : 0;
        let sellQty: bigint | null = null;
        let sellAction = "exit";
        if (a.kind === "dip") {
          if (gain >= DIP_TP || gain <= -DIP_STOP || held >= DIP_HOLD) sellQty = q;
          else if (c > a.emaF && gain > 20) sellQty = q;
        } else if (a.kind === "pc") {
          if (gain >= PC_TP || gain <= -PC_STOP || held >= PC_HOLD) sellQty = q;
        } else {
          const peakGain = a.entryPx > 0 ? (a.peak / a.entryPx - 1) * 10000 : 0;
          const arm = Math.max(TRAIL_ARM_MIN, TRAIL_ARM_K * atr);
          if (gain <= -stopBps) sellQty = q;
          else if (peakGain >= arm && c < a.peak * (1 - trailBps / 10000)) sellQty = q;
          else if (held >= MAXHOLD) sellQty = q;
          else if (a.belowEs >= 2 && held >= 30 && peakGain < arm && gain < 0) sellQty = q;
          else if (a.tpsDone < TPS.length && gain >= TPS[a.tpsDone][0] * stopBps) {
            sellQty = (q * BigInt(Math.round(TPS[a.tpsDone][1] * 100))) / 100n;
            sellAction = "tp";
          }
        }
        if (dd > 0.16) {
          sellQty = q;
          sellAction = "exit";
        }
        if (a.kind === "tr" && clockMin >= FLAT_MIN) {
          sellQty = q;
          sellAction = "exit";
        }
        if (seq >= 1436) {
          sellQty = q;
          sellAction = "exit";
        }
        if (sellQty !== null && sellQty > 0n) {
          pushSell(sym, sellQty, sellAction, seq >= 1436 ? 400 : 200);
          continue;
        }
        // staged add / pyramid
        if (
          a.kind === "tr" &&
          clockMin < ENTRY_CUTOFF_MIN &&
          !inOpenSkip &&
          dd <= 0.12 &&
          trendUp &&
          present.has(sym)
        ) {
          const donHi = donHigh(a, DON_SHORT);
          const val = posVal.get(sym) ?? 0;
          if (
            a.stage < 2 &&
            a.tpsDone === 0 &&
            held >= ADD_MIN_GAP &&
            seq - a.lastAddSeq >= ADD_MIN_GAP &&
            gain > 0 &&
            (gain >= ADD_GAIN_BPS || c > donHi)
          ) {
            const target = fullSize(sym, eq) * sizeMult;
            const add = Math.min(target - val, eq * ASSET_CAP - val);
            if (add >= 5 && exposure < EXPOSURE_CAP) {
              if (pushBuy(sym, add, "tr", "add")) exposure += add / eq;
            }
          } else if (a.tpsDone >= 1 && !a.pyr && c > donHi && gain > 0) {
            const target = fullSize(sym, eq) * sizeMult;
            const add = Math.min(target - val, eq * ASSET_CAP - val);
            if (add >= 5 && exposure < EXPOSURE_CAP) {
              if (pushBuy(sym, add, "tr", "add")) {
                exposure += add / eq;
                a.pyr = true;
              }
            }
          }
        }
        continue;
      }

      // flat: entries
      if (seq < a.coolUntil || seq < a.retryUntil) continue;
      if (dd > 0.12 || seq >= 1400) continue;
      if (inOpenSkip) continue;
      if (!present.has(sym)) continue;
      const ff = a.flatFlags;
      if (ff.length >= 5 && ff[ff.length - 1] && ff[ff.length - 2] && ff[ff.length - 3] && ff[ff.length - 4] && ff[ff.length - 5]) continue;

      const mom30 = momBps(a, 30);
      const mom60 = momBps(a, 60);
      const hi240 = donHigh(a, 240);
      const nearHigh = hi240 > 0 && c >= hi240 * (1 - NEAR_HIGH_BPS / 10000);
      const boLong = a.highs.length > DON_LONG && c > donHigh(a, DON_LONG);
      const boShort = c > donHigh(a, DON_SHORT) && nearHigh;
      let momOk = mom30 >= MOM30_MIN;
      if (sym === "SPYX") momOk = momOk && mom60 >= 15;
      if (sym === "QQQX") momOk = momOk && mom60 >= 20;
      const rankIdx = ranked.indexOf(sym);

      if (
        clockMin < ENTRY_CUTOFF_MIN &&
        seq < 1080 &&
        trendUp &&
        momOk &&
        (boLong || boShort) &&
        rankIdx >= 0 &&
        rankIdx < 3 &&
        breadth240 >= -20 &&
        a.closes.length > 240
      ) {
        if (exposure < EXPOSURE_CAP) {
          const size = Math.min(fullSize(sym, eq) * sizeMult * TRANCHE0, eq * ASSET_CAP);
          if (size >= 5 && pushBuy(sym, size, "tr", "open")) exposure += size / eq;
        }
        continue;
      }

      // dip scalps: only when fills lag pace late (fill insurance with an edge filter)
      if (paceBoost >= 2 && seq < 1250) {
        const dipRsi = DIP_RSI + 11;
        const drop20 = momBps(a, 20);
        if (rsiOf(a) < dipRsi && drop20 <= -DIP_DROP && !trendDown && c > a.emaS * 0.997) {
          if (exposure < EXPOSURE_CAP) {
            const size = eq * DIP_SIZE * sizeMult;
            if (size >= 5 && pushBuy(sym, size, "dip", "open")) exposure += size / eq;
          }
          continue;
        }
      }

      // pacing cycles: tiny trades on the volatile names if fills trail pace
      if (seq >= PC_START && filledCount < PC_MIN_FILLS && (sym === "NVDAX" || sym === "TSLAX")) {
        const mom10 = momBps(a, 10);
        if (mom10 >= -5 && !trendDown && exposure < EXPOSURE_CAP) {
          const size = eq * PC_SIZE * sizeMult;
          if (size >= 5 && pushBuy(sym, size, "pc", "open")) exposure += size / eq;
        }
      }
    }
  }

  const reply = { type: "reply", seq, orders };
  process.stdout.write(JSON.stringify(reply) + "\n");
}

function handleHello(msg: {
  symbols: Array<{ symbol: string; price_scale: number; qty_scale: number }>;
  capital: { quote_scale: number; quote_units: string };
}): void {
  quoteScale = msg.capital.quote_scale;
  peakEq = Number(msg.capital.quote_units) / Math.pow(10, quoteScale);
  symbols = [];
  for (const s of msg.symbols) {
    symbols.push(s.symbol);
    assets.set(s.symbol, newAsset({ symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale }));
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (line.trim().length === 0) continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === "hello") {
      handleHello(msg as never);
    } else if (msg.type === "batch") {
      handleBatch(msg as BatchMsg);
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
