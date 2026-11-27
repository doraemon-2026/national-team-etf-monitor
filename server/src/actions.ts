// Actions for 国家队ETF资金监控.
//
// Data source (verified live at build time, see DATA-PLAN.md): Tencent
// quote feed https://qt.gtimg.cn/q=<codes> — GBK text, fields split by "~":
// idx 3 = latest price, idx 30 = quote datetime (YYYYMMDDHHMMSS,
// Asia/Shanghai), idx 35 = "price/volume/turnover" (turnover in yuan),
// idx 37 = turnover in 万元 (cross-check / fallback), idx 44 = total
// market cap (亿元, cross-check only), idx 72 = total shares (份).
// Turnover (成交额, converted to 亿元) is recorded on both final snapshots
// and intraday points: it is a real traded amount (not share-derived), so
// it is the one intraday signal that can flag an abnormal day before the
// close. It never feeds share/inflow statistics.
//
// Progress is computed on SCALE (规模, 亿元), not shares:
//   510300 — lines at 2000亿 (already crossed) and 3000亿;
//            current stage: anchor 2000亿 → target 3000亿.
//   510310 — anchor 1079.19亿 (its 2026-11-19 scale) → target 2000亿.
//
// Beyond daily snapshots, every refresh also derives multi-window
// statistics (今日 / 近5日 / 近10日 / 近20日 / 自首条记录) per fund from
// the stored snapshot series, and writes a deterministic daily summary
// row (daily_summaries) for each trading day that has a previous record
// to compare against, so any past day can be re-read later. Summaries
// are computed from the snapshot numbers only — no model text.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, eq, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const SOURCE_NAME = "腾讯行情 qt.gtimg.cn（总股本口径）";

type FundDef = { code: string; name: string; shortName: string; exchange: string; qq: string };

const FUNDS: FundDef[] = [
  { code: "510300", name: "华泰柏瑞沪深300ETF", shortName: "华泰柏瑞300", exchange: "上交所", qq: "sh510300" },
  { code: "510310", name: "易方达沪深300ETF", shortName: "易方达300", exchange: "上交所", qq: "sh510310" },
  { code: "510050", name: "华夏上证50ETF", shortName: "华夏50", exchange: "上交所", qq: "sh510050" },
  { code: "510330", name: "华夏沪深300ETF", shortName: "华夏300", exchange: "上交所", qq: "sh510330" },
  { code: "159919", name: "嘉实沪深300ETF", shortName: "嘉实300", exchange: "深交所", qq: "sz159919" },
  { code: "510500", name: "南方中证500ETF", shortName: "南方500", exchange: "上交所", qq: "sh510500" },
  { code: "512100", name: "南方中证1000ETF", shortName: "南方1000", exchange: "上交所", qq: "sh512100" },
  { code: "588000", name: "华夏科创50ETF", shortName: "华夏科创50", exchange: "上交所", qq: "sh588000" },
  { code: "563360", name: "华泰柏瑞中证A500ETF", shortName: "华泰柏瑞A500", exchange: "上交所", qq: "sh563360" },
];

const MAIN_CODES = ["510300", "510310"];
const HS300_CODES = ["510300", "510310", "510330", "159919"];
// Size split for the 大小盘结构 dimension: large-cap = 沪深300四只 + 上证50
// + 中证A500 (a large/mid core index); mid/small = 中证500 + 中证1000 + 科创50.
const LARGE_CODES = ["510300", "510310", "510330", "159919", "510050", "563360"];
const SMALL_CODES = ["510500", "512100", "588000"];

type Stage = { anchorScaleYi: number; targetScaleYi: number; label: string };

const PROGRESS_CFG: Record<string, { stages: Stage[]; markLinesYi: number[] }> = {
  "510300": {
    markLinesYi: [2000],
    stages: [{ anchorScaleYi: 2000, targetScaleYi: 3000, label: "第二目标" }],
  },
  "510310": {
    markLinesYi: [],
    stages: [{ anchorScaleYi: 1079.19, targetScaleYi: 2000, label: "目标" }],
  },
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number, digits = 1): string =>
  n.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const fmtSigned = (n: number, digits = 1): string =>
  `${n > 0 ? "+" : n < 0 ? "−" : ""}${fmt(Math.abs(n), digits)}`;

function todayShanghai(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// ---------- finality gate ----------
//
// The Tencent feed answers with the current calendar date from pre-market
// on, but the total-shares figure it carries is still the previous close's
// until the exchange publishes the day's share counts and the feed picks
// them up. Prices settle at the 15:00 close; share counts do NOT — they
// are republished in the evening, exchange by exchange, hours after the
// close. Measured on live data:
//   - 2026-11-25, fetched 21:12: the SZSE fund (159919) already carried
//     its real 11-25 shares, while all seven SSE funds still carried
//     11-24's share counts exactly (a fake all-zero day for SSE).
//   - 2026-11-27, fetched 16:29 and re-probed 16:33: all nine funds
//     still carried 11-26's share counts exactly, on a day the market
//     rose ~5% — the page showed 当日流入 0.0 for every fund.
// An earlier version of this gate treated "fetched at/after 15:05" as
// final; that is only true for prices. Writing a not-yet-republished
// quote as the day's snapshot fabricates a "today = 0 inflow" day that
// then poisons every trend, chart and statistic.
//
// A trade date's SHARES therefore count as final only when:
//   - the fetch happened on a later calendar day than the trade date
//     (by then the feed's figure for that date is the published one), or
//   - the fetch happened on the trade date itself at/after 15:05 AND
//     the exchange's share batch for that date has actually been
//     republished — detected from the data itself: at least one fund
//     of the exchange shows shares different from the previous final
//     row. Nine (or seven) funds being simultaneously unchanged to the
//     share is the feed's stale carry-over, not a market outcome.
// The write side (doRefresh) additionally requires the stored baseline
// to be the quote date's previous trading day: if a day was missed,
// the feed's carried-over shares belong to the missed day, not to the
// previous stored one, and the batch test would misread them as new.
// Quotes/snapshots that fail these tests are "provisional": refreshData
// does not store them, and loadSeries ignores any that were stored by
// earlier builds, so no chart axis, window statistic or daily summary
// can ever include a day whose share data has not actually arrived.
// (syncIndexHistory keeps the plain time rule: an index close is a
// price, and prices ARE final at the close.)

const FINAL_MINUTES = 15 * 60 + 5; // 15:05 Asia/Shanghai

function shanghaiClock(d: Date): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** Time floor for finality: was `tradeDate` past its close at `at`? */
function isFinalAt(tradeDate: string, at: Date): boolean {
  const c = shanghaiClock(at);
  if (c.date > tradeDate) return true;
  if (c.date < tradeDate) return false;
  return c.minutes >= FINAL_MINUTES;
}

/** Previous weekday (Mon–Fri) before dateStr; holidays are not modelled,
 *  so after a holiday the write-side contiguity check simply defers the
 *  day's write to a later-day fetch instead of risking a stale write. */
function prevWeekday(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  do {
    d.setUTCDate(d.getUTCDate() - 1);
  } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

const batchKey = (tradeDate: string, exchange: string) => `${tradeDate}|${exchange}`;

// ---------- quote fetching ----------

type Quote = {
  code: string;
  tradeDate: string;
  sharesYi: number;
  price: number;
  prevClose: number | null;
  scaleYi: number;
  turnoverYi: number | null; // cumulative traded amount 成交额 for the quote's day, 亿元
};

async function fetchQuotes(): Promise<Quote[]> {
  const url = `https://qt.gtimg.cn/q=${FUNDS.map((f) => f.qq).join(",")}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
  });
  if (!res.ok) throw new Error(`行情接口返回 HTTP ${res.status}`);
  const text = new TextDecoder("gbk").decode(await res.arrayBuffer());
  const byCode = new Map<string, Quote>();
  for (const line of text.split(";")) {
    const m = line.match(/="([^"]*)"/);
    if (!m?.[1]) continue;
    const f = m[1].split("~");
    const code = f[2];
    if (!code || !FUNDS.some((x) => x.code === code)) continue;
    const price = Number(f[3]);
    const prevCloseRaw = Number(f[4]);
    const dt = f[30] ?? "";
    const sharesRaw = Number(f[72]);
    if (!Number.isFinite(price) || !Number.isFinite(sharesRaw) || dt.length < 8) continue;
    const sharesYi = sharesRaw / 1e8;
    // Turnover: idx 35 is "price/volume/amount(yuan)"; idx 37 is the same
    // amount in 万元. Prefer idx 35 (full precision), fall back to idx 37.
    const segAmount = Number((f[35] ?? "").split("/")[2]);
    const wanAmount = Number(f[37]);
    const turnoverYi = Number.isFinite(segAmount) && segAmount >= 0
      ? round2(segAmount / 1e8)
      : Number.isFinite(wanAmount) && wanAmount >= 0
        ? round2(wanAmount / 1e4)
        : null;
    byCode.set(code, {
      code,
      tradeDate: `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}`,
      sharesYi: round2(sharesYi),
      price,
      prevClose: Number.isFinite(prevCloseRaw) && prevCloseRaw > 0 ? prevCloseRaw : null,
      scaleYi: round2(sharesYi * price),
      turnoverYi,
    });
  }
  const quotes = FUNDS.map((f) => byCode.get(f.code)).filter((q): q is Quote => q != null);
  if (quotes.length === 0) throw new Error("行情接口未返回可用数据");
  return quotes;
}

async function recordMeta(ctx: Ctx, ok: boolean, message: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.fetchMeta)
    .values({ id: 1, lastFetchAt: now, lastFetchOk: ok ? 1 : 0, lastMessage: message })
    .onConflictDoUpdate({
      target: schema.fetchMeta.id,
      set: { lastFetchAt: now, lastFetchOk: ok ? 1 : 0, lastMessage: message },
    });
}

// ---------- snapshot series & statistics ----------

type Snap = { date: string; sharesYi: number; price: number | null; scaleYi: number | null; turnoverYi: number | null };

async function loadSeries(ctx: Ctx): Promise<Map<string, Snap[]>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.etfSnapshots).orderBy(asc(schema.etfSnapshots.tradeDate));
  type RawSnap = Snap & { fetchedAt: Date };
  const raw = new Map<string, RawSnap[]>();
  for (const r of rows) {
    const list = raw.get(r.code) ?? [];
    list.push({ date: r.tradeDate, sharesYi: r.sharesYi, price: r.price, scaleYi: r.scaleYi, turnoverYi: r.turnoverYi, fetchedAt: r.fetchedAt });
    raw.set(r.code, list);
  }
  // Batch-republish evidence per (trade date, exchange), computed from
  // the stored rows themselves: did at least one fund of the exchange
  // change shares versus its own previous stored row on that date? A
  // batch in which every fund exactly equals its previous row was
  // captured before the exchange published that date's share counts.
  // A batch with no baseline at all (every fund's first-ever row, e.g.
  // 159919 — the only SZSE fund — on the first recorded day) cannot
  // fabricate a zero-change day, since a first row has nothing to
  // compare against; it falls back to the plain time rule.
  const batchMoved = new Map<string, boolean>();
  const batchHasBaseline = new Map<string, boolean>();
  for (const def of FUNDS) {
    const list = raw.get(def.code) ?? [];
    for (let i = 1; i < list.length; i++) {
      const cur = list[i]!;
      const prev = list[i - 1]!;
      const key = batchKey(cur.date, def.exchange);
      batchHasBaseline.set(key, true);
      if (cur.sharesYi !== prev.sharesYi) batchMoved.set(key, true);
      else if (!batchMoved.has(key)) batchMoved.set(key, false);
    }
  }
  const byCode = new Map<string, Snap[]>();
  for (const def of FUNDS) {
    const kept: Snap[] = [];
    for (const r of raw.get(def.code) ?? []) {
      // Provisional rows are not real data for their date and are
      // excluded from every series, trend and statistic: rows fetched
      // before the close settled, and rows fetched the same day whose
      // exchange batch had not actually been republished yet (the
      // stale-shares write this gate exists to keep out — e.g. the
      // 2026-11-27 rows an earlier build wrote at 16:29 with the
      // previous day's share counts). Price-less rows are the
      // user-supplied anchors, baselines by definition, always kept.
      if (r.price != null) {
        const c = shanghaiClock(r.fetchedAt);
        const key = batchKey(r.date, def.exchange);
        const final =
          c.date > r.date ||
          (c.date === r.date &&
            c.minutes >= FINAL_MINUTES &&
            (batchMoved.get(key) === true || batchHasBaseline.get(key) !== true));
        if (!final) continue;
      }
      kept.push({ date: r.date, sharesYi: r.sharesYi, price: r.price, scaleYi: r.scaleYi, turnoverYi: r.turnoverYi });
    }
    byCode.set(def.code, kept);
  }
  return byCode;
}

/**
 * Mean full-day turnover (亿元) over a fund's most recent `days` final
 * snapshots that carry a turnover figure; null until at least one does.
 * This is the baseline an intraday cumulative turnover is compared
 * against for anomaly judgement — turnover history only exists from the
 * first refresh after the turnover column shipped, so early on the mean
 * covers fewer days and the response reports how many (turnoverDays).
 */
function avgTurnover(list: Snap[], days = 5): { avgYi: number | null; sampleDays: number } {
  const vals = list
    .map((s) => s.turnoverYi)
    .filter((v): v is number => v != null)
    .slice(-days);
  if (vals.length === 0) return { avgYi: null, sampleDays: 0 };
  return { avgYi: round2(vals.reduce((a, b) => a + b, 0) / vals.length), sampleDays: vals.length };
}

type DayPoint = Snap & {
  dayChangeSharesYi: number | null;
  dayInflowYi: number | null;
  // 流入强度: the day's estimated inflow as % of the fund's own scale that
  // day — 100亿 into a 4000亿 fund is routine, into a 300亿 fund it is not.
  dayIntensityPct: number | null;
};

function dayPoints(list: Snap[]): DayPoint[] {
  return list.map((s, i) => {
    const p = i > 0 ? list[i - 1] : undefined;
    const chg = p ? round2(s.sharesYi - p.sharesYi) : null;
    const inflow = chg != null && s.price != null ? chg * s.price : null;
    return {
      ...s,
      dayChangeSharesYi: chg,
      dayInflowYi: inflow != null ? round2(inflow) : null,
      dayIntensityPct:
        inflow != null && s.scaleYi != null && s.scaleYi > 0 ? round2((inflow / s.scaleYi) * 100) : null,
    };
  });
}

type WindowStat = {
  key: string;
  label: string;
  days: number | null;
  baseDate: string | null;
  sharesChangeYi: number | null;
  sharesChangePct: number | null;
  scaleChangeYi: number | null;
  scaleChangePct: number | null;
  priceChangePct: number | null;
  estInflowYi: number | null;
};

function windowStat(list: Snap[], points: DayPoint[], key: string, label: string, days: number | null): WindowStat {
  const empty: WindowStat = {
    key, label, days, baseDate: null, sharesChangeYi: null, sharesChangePct: null,
    scaleChangeYi: null, scaleChangePct: null, priceChangePct: null, estInflowYi: null,
  };
  const latest = list[list.length - 1];
  if (!latest) return empty;
  const baseIdx = days == null ? 0 : list.length - 1 - days;
  const base = baseIdx >= 0 ? list[baseIdx] : undefined;
  if (!base || base === latest) return empty;
  const sharesChange = round2(latest.sharesYi - base.sharesYi);
  let inflowSum = 0;
  let inflowAny = false;
  for (let i = baseIdx + 1; i < points.length; i++) {
    const v = points[i]?.dayInflowYi;
    if (v != null) { inflowSum += v; inflowAny = true; }
  }
  return {
    key,
    label,
    days,
    baseDate: base.date,
    sharesChangeYi: sharesChange,
    sharesChangePct: base.sharesYi !== 0 ? round2((sharesChange / base.sharesYi) * 100) : null,
    scaleChangeYi: latest.scaleYi != null && base.scaleYi != null ? round2(latest.scaleYi - base.scaleYi) : null,
    scaleChangePct:
      latest.scaleYi != null && base.scaleYi != null && base.scaleYi !== 0
        ? round2(((latest.scaleYi - base.scaleYi) / base.scaleYi) * 100)
        : null,
    priceChangePct:
      latest.price != null && base.price != null && base.price !== 0
        ? round2(((latest.price - base.price) / base.price) * 100)
        : null,
    estInflowYi: inflowAny ? round2(inflowSum) : null,
  };
}

type FundStats = {
  windows: WindowStat[];
  streakDays: number;
  maxInflow: { date: string; yi: number } | null;
  maxOutflow: { date: string; yi: number } | null;
  recordDays: number;
  firstDate: string | null;
  // 流入强度 of the latest recorded day (null when not computable).
  latestIntensityPct: number | null;
  // 流入加速度: mean daily estimated inflow of the latest 5 recorded days
  // vs the 5 before them; all null until 10 daily inflow values exist.
  accelRecentAvgYi: number | null;
  accelPrevAvgYi: number | null;
  accelDiffYi: number | null;
};

function fundStats(list: Snap[]): FundStats {
  const points = dayPoints(list);
  const windows = [
    windowStat(list, points, "d1", "今日", 1),
    windowStat(list, points, "d5", "近5条记录", 5),
    windowStat(list, points, "d10", "近10条记录", 10),
    windowStat(list, points, "d20", "近20条记录", 20),
    windowStat(list, points, "all", "自首条记录", null),
  ];
  let streak = 0;
  for (let i = points.length - 1; i >= 1; i--) {
    const v = points[i]?.dayChangeSharesYi;
    if (v == null || v === 0) break;
    if (streak === 0) streak = v > 0 ? 1 : -1;
    else if ((streak > 0 && v > 0) || (streak < 0 && v < 0)) streak += streak > 0 ? 1 : -1;
    else break;
  }
  let maxInflow: FundStats["maxInflow"] = null;
  let maxOutflow: FundStats["maxOutflow"] = null;
  for (const p of points) {
    if (p.dayInflowYi == null) continue;
    if (!maxInflow || p.dayInflowYi > maxInflow.yi) maxInflow = { date: p.date, yi: p.dayInflowYi };
    if (!maxOutflow || p.dayInflowYi < maxOutflow.yi) maxOutflow = { date: p.date, yi: p.dayInflowYi };
  }
  const inflowSeries = points.map((p) => p.dayInflowYi).filter((v): v is number => v != null);
  let accelRecentAvgYi: number | null = null;
  let accelPrevAvgYi: number | null = null;
  let accelDiffYi: number | null = null;
  if (inflowSeries.length >= 10) {
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    accelRecentAvgYi = round2(avg(inflowSeries.slice(-5)));
    accelPrevAvgYi = round2(avg(inflowSeries.slice(-10, -5)));
    accelDiffYi = round2(accelRecentAvgYi - accelPrevAvgYi);
  }
  return {
    windows,
    streakDays: streak,
    maxInflow: maxInflow && maxInflow.yi > 0 ? maxInflow : null,
    maxOutflow: maxOutflow && maxOutflow.yi < 0 ? maxOutflow : null,
    recordDays: list.length,
    firstDate: list[0]?.date ?? null,
    latestIntensityPct: points[points.length - 1]?.dayIntensityPct ?? null,
    accelRecentAvgYi,
    accelPrevAvgYi,
    accelDiffYi,
  };
}

// ---------- daily summaries ----------

type DayAgg = {
  date: string;
  totalScaleYi: number;
  totalInflowYi: number | null;
  mainsInflowYi: number | null;
  hs300InflowYi: number | null;
  largeInflowYi: number | null;
  smallInflowYi: number | null;
  inflowCount: number;
  outflowCount: number;
  flatCount: number;
  top: { code: string; name: string; yi: number } | null;
  bottom: { code: string; name: string; yi: number } | null;
  perFund: { code: string; name: string; inflowYi: number | null; sharesChangeYi: number | null; scaleYi: number | null }[];
};

function aggregateDay(byCode: Map<string, Snap[]>, date: string): DayAgg | null {
  const perFund: DayAgg["perFund"] = [];
  let totalScale = 0;
  let totalInflow = 0;
  let inflowAny = false;
  let mainsInflow = 0;
  let mainsAny = false;
  let hs300Inflow = 0;
  let hs300Any = false;
  let largeInflow = 0;
  let largeAny = false;
  let smallInflow = 0;
  let smallAny = false;
  let inflowCount = 0;
  let outflowCount = 0;
  let flatCount = 0;
  let top: DayAgg["top"] = null;
  let bottom: DayAgg["bottom"] = null;
  for (const def of FUNDS) {
    const list = byCode.get(def.code) ?? [];
    const idx = list.findIndex((s) => s.date === date);
    if (idx === -1) continue;
    const cur = list[idx]!;
    if (cur.scaleYi != null) totalScale += cur.scaleYi;
    const prev = idx > 0 ? list[idx - 1] : undefined;
    const chg = prev ? round2(cur.sharesYi - prev.sharesYi) : null;
    const inflow = chg != null && cur.price != null ? round2(chg * cur.price) : null;
    perFund.push({ code: def.code, name: def.name, inflowYi: inflow, sharesChangeYi: chg, scaleYi: cur.scaleYi });
    if (inflow == null) continue;
    inflowAny = true;
    totalInflow += inflow;
    if (MAIN_CODES.includes(def.code)) { mainsInflow += inflow; mainsAny = true; }
    if (HS300_CODES.includes(def.code)) { hs300Inflow += inflow; hs300Any = true; }
    if (LARGE_CODES.includes(def.code)) { largeInflow += inflow; largeAny = true; }
    if (SMALL_CODES.includes(def.code)) { smallInflow += inflow; smallAny = true; }
    if (inflow > 0.05) inflowCount++;
    else if (inflow < -0.05) outflowCount++;
    else flatCount++;
    if (!top || inflow > top.yi) top = { code: def.code, name: def.name, yi: inflow };
    if (!bottom || inflow < bottom.yi) bottom = { code: def.code, name: def.name, yi: inflow };
  }
  if (perFund.length === 0) return null;
  return {
    date,
    totalScaleYi: round2(totalScale),
    totalInflowYi: inflowAny ? round2(totalInflow) : null,
    mainsInflowYi: mainsAny ? round2(mainsInflow) : null,
    hs300InflowYi: hs300Any ? round2(hs300Inflow) : null,
    largeInflowYi: largeAny ? round2(largeInflow) : null,
    smallInflowYi: smallAny ? round2(smallInflow) : null,
    inflowCount,
    outflowCount,
    flatCount,
    top,
    bottom: bottom && bottom.yi < 0 ? bottom : null,
    perFund,
  };
}

function summaryText(agg: DayAgg): { headline: string; body: string } {
  const total = agg.totalInflowYi;
  const parts: string[] = [];
  let headline: string;
  if (total == null) {
    headline = "当日无可比的上一条记录，仅记录规模与份额";
    parts.push(`${FUNDS.length} 只宽基合计估算规模 ${fmt(agg.totalScaleYi)} 亿元。当日缺少可比的上一条记录，份额变化与估算流入待下一条记录后计算。`);
  } else if (total >= 50) {
    headline = `宽基大幅流入 ${fmtSigned(total)} 亿，${agg.inflowCount} 只净流入`;
  } else if (total > 0.05) {
    headline = `宽基合计净流入 ${fmtSigned(total)} 亿`;
  } else if (total < -50) {
    headline = `宽基大幅流出 ${fmtSigned(total)} 亿，${agg.outflowCount} 只净流出`;
  } else if (total < -0.05) {
    headline = `宽基合计净流出 ${fmtSigned(total)} 亿`;
  } else {
    headline = "宽基资金基本持平";
  }
  if (total != null) {
    parts.push(
      `${FUNDS.length} 只宽基当日估算净流入合计 ${fmtSigned(total)} 亿元，合计估算规模 ${fmt(agg.totalScaleYi)} 亿元；其中 ${agg.inflowCount} 只净流入、${agg.outflowCount} 只净流出${agg.flatCount > 0 ? `、${agg.flatCount} 只基本持平` : ""}。`,
    );
    if (agg.largeInflowYi != null && agg.smallInflowYi != null) {
      parts.push(
        `大小盘结构：大盘类（沪深300、上证50、中证A500）合计 ${fmtSigned(agg.largeInflowYi)} 亿，中小盘类（中证500、中证1000、科创50）合计 ${fmtSigned(agg.smallInflowYi)} 亿。`,
      );
    }
    if (agg.mainsInflowYi != null) {
      const m300 = agg.perFund.find((p) => p.code === "510300");
      const m310 = agg.perFund.find((p) => p.code === "510310");
      const bits: string[] = [];
      if (m300?.inflowYi != null) bits.push(`510300 ${fmtSigned(m300.inflowYi)} 亿`);
      if (m310?.inflowYi != null) bits.push(`510310 ${fmtSigned(m310.inflowYi)} 亿`);
      parts.push(`主监控两只沪深300合计 ${fmtSigned(agg.mainsInflowYi)} 亿（${bits.join("，")}）；四只沪深300ETF合计 ${agg.hs300InflowYi != null ? `${fmtSigned(agg.hs300InflowYi)} 亿` : "—"}。`);
    }
    if (agg.top && agg.top.yi > 0.05) {
      parts.push(`单只流入最多的是 ${agg.top.name}（${agg.top.code}），估算 ${fmtSigned(agg.top.yi)} 亿。`);
    }
    if (agg.bottom && agg.bottom.yi < -0.05) {
      parts.push(`流出最多的是 ${agg.bottom.name}（${agg.bottom.code}），估算 ${fmtSigned(agg.bottom.yi)} 亿。`);
    }
    const movers = agg.perFund
      .filter((p) => p.inflowYi != null && Math.abs(p.inflowYi) >= 10)
      .sort((a, b) => Math.abs(b.inflowYi ?? 0) - Math.abs(a.inflowYi ?? 0));
    if (movers.length >= 3) {
      parts.push(
        `当日变动超过 10 亿的共 ${movers.length} 只：${movers.map((p) => `${p.code} ${fmtSigned(p.inflowYi ?? 0)} 亿`).join("、")}，属于多只宽基同向变动，而非单只异动。`,
      );
    }
  }
  parts.push("以上流入为份额变化 × 当日价格的估算，买方身份无法从份额确认，需等基金定期报告核对。");
  return { headline, body: parts.join("") };
}

async function ensureSummaries(ctx: Ctx, byCode: Map<string, Snap[]>): Promise<void> {
  const db = ctx.db<typeof schema>();
  const dates = new Set<string>();
  for (const list of byCode.values()) for (const s of list) dates.add(s.date);
  const sorted = [...dates].sort();
  if (sorted.length === 0) return;
  const existing = await db.select({ tradeDate: schema.dailySummaries.tradeDate }).from(schema.dailySummaries);
  const have = new Set(existing.map((r) => r.tradeDate));
  const latestDate = sorted[sorted.length - 1]!;
  const now = new Date();
  for (const date of sorted) {
    if (have.has(date) && date !== latestDate) continue;
    const agg = aggregateDay(byCode, date);
    if (!agg) continue;
    const { headline, body } = summaryText(agg);
    await db
      .insert(schema.dailySummaries)
      .values({
        tradeDate: date,
        headline,
        body,
        totalScaleYi: agg.totalScaleYi,
        totalInflowYi: agg.totalInflowYi,
        mainsInflowYi: agg.mainsInflowYi,
        inflowCount: agg.inflowCount,
        outflowCount: agg.outflowCount,
        topCode: agg.top?.code ?? null,
        topName: agg.top?.name ?? null,
        topInflowYi: agg.top?.yi ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.dailySummaries.tradeDate,
        set: {
          headline,
          body,
          totalScaleYi: agg.totalScaleYi,
          totalInflowYi: agg.totalInflowYi,
          mainsInflowYi: agg.mainsInflowYi,
          inflowCount: agg.inflowCount,
          outflowCount: agg.outflowCount,
          topCode: agg.top?.code ?? null,
          topName: agg.top?.name ?? null,
          topInflowYi: agg.top?.yi ?? null,
          updatedAt: now,
        },
      });
  }
}

// ---------- CSI 300 index history (for the 越跌越买 comparison) ----------
//
// The Tencent kline feed returns daily closes for sh000300; the change %
// is derived from consecutive closes. Only final trade dates are stored
// (the kline's last row is the live day, partial until the close). A
// failure here never blocks the fund refresh — the comparison panel just
// has fewer samples.

async function syncIndexHistory(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const res = await fetch("https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh000300,day,,,70,", {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
  });
  if (!res.ok) return;
  const json = (await res.json()) as { data?: { sh000300?: { day?: unknown } } };
  const raw = json?.data?.sh000300?.day;
  if (!Array.isArray(raw)) return;
  const closes: { date: string; close: number }[] = [];
  for (const r of raw) {
    if (!Array.isArray(r)) continue;
    const date = typeof r[0] === "string" ? r[0] : null;
    const close = Number(r[2]);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(close) && close > 0) {
      closes.push({ date, close });
    }
  }
  closes.sort((a, b) => a.date.localeCompare(b.date));
  const now = new Date();
  const stmts: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < closes.length; i++) {
    const c = closes[i]!;
    if (!isFinalAt(c.date, now)) continue;
    const prev = closes[i - 1];
    const changePct = prev && prev.close !== 0 ? round2(((c.close - prev.close) / prev.close) * 100) : null;
    stmts.push(
      db
        .insert(schema.indexDaily)
        .values({ code: "000300", tradeDate: c.date, close: c.close, changePct, fetchedAt: now })
        .onConflictDoUpdate({
          target: [schema.indexDaily.code, schema.indexDaily.tradeDate],
          set: { close: c.close, changePct, fetchedAt: now },
        }),
    );
  }
  const [first, ...rest] = stmts;
  if (first) await db.batch([first, ...rest]);
}

// ---------- weekly summaries ----------

function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday (YYYY-MM-DD) of the week containing dateStr. */
function weekStartOf(dateStr: string): string {
  const dow = new Date(`${dateStr}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(dateStr, -((dow + 6) % 7));
}

type WeekAgg = {
  weekStart: string;
  weekEnd: string;
  tradingDays: number;
  totalInflowYi: number | null;
  bestDate: string | null;
  bestInflowYi: number | null;
  topCode: string | null;
  topName: string | null;
  topInflowYi: number | null;
  largeInflowYi: number | null;
  smallInflowYi: number | null;
  largeSharePct: number | null;
};

function aggregateWeek(byCode: Map<string, Snap[]>, weekStart: string): WeekAgg | null {
  const weekEnd = addDays(weekStart, 6);
  const inWeek = (d: string) => d >= weekStart && d <= weekEnd;
  const dateSet = new Set<string>();
  for (const list of byCode.values()) for (const s of list) if (inWeek(s.date)) dateSet.add(s.date);
  const dates = [...dateSet].sort();
  if (dates.length === 0) return null;
  let total: number | null = null;
  let bestDate: string | null = null;
  let bestInflow: number | null = null;
  let large: number | null = null;
  let small: number | null = null;
  for (const d of dates) {
    const agg = aggregateDay(byCode, d);
    if (!agg) continue;
    if (agg.totalInflowYi != null) {
      total = round2((total ?? 0) + agg.totalInflowYi);
      if (bestInflow == null || agg.totalInflowYi > bestInflow) {
        bestInflow = agg.totalInflowYi;
        bestDate = d;
      }
    }
    if (agg.largeInflowYi != null) large = round2((large ?? 0) + agg.largeInflowYi);
    if (agg.smallInflowYi != null) small = round2((small ?? 0) + agg.smallInflowYi);
  }
  let top: { code: string; name: string; yi: number } | null = null;
  for (const def of FUNDS) {
    const pts = dayPoints(byCode.get(def.code) ?? []).filter((p) => inWeek(p.date) && p.dayInflowYi != null);
    if (pts.length === 0) continue;
    const sum = round2(pts.reduce((a, p) => a + (p.dayInflowYi ?? 0), 0));
    if (!top || sum > top.yi) top = { code: def.code, name: def.name, yi: sum };
  }
  const denom = (large != null ? Math.abs(large) : 0) + (small != null ? Math.abs(small) : 0);
  return {
    weekStart,
    weekEnd,
    tradingDays: dates.length,
    totalInflowYi: total,
    bestDate,
    bestInflowYi: bestInflow,
    topCode: top?.code ?? null,
    topName: top?.name ?? null,
    topInflowYi: top?.yi ?? null,
    largeInflowYi: large,
    smallInflowYi: small,
    largeSharePct: large != null && denom > 0 ? round2((Math.abs(large) / denom) * 100) : null,
  };
}

function weeklyText(agg: WeekAgg): { headline: string; body: string } {
  const total = agg.totalInflowYi;
  const range = `${agg.weekStart} 至 ${agg.weekEnd}`;
  let headline: string;
  if (total == null) {
    headline = `本周（${range}）暂无可比流入数据`;
  } else if (total >= 100) {
    headline = `本周大幅净流入 ${fmtSigned(total)} 亿`;
  } else if (total > 0.05) {
    headline = `本周合计净流入 ${fmtSigned(total)} 亿`;
  } else if (total < -100) {
    headline = `本周大幅净流出 ${fmtSigned(total)} 亿`;
  } else if (total < -0.05) {
    headline = `本周合计净流出 ${fmtSigned(total)} 亿`;
  } else {
    headline = "本周资金基本持平";
  }
  const parts: string[] = [];
  if (total != null) {
    parts.push(
      `本周共 ${agg.tradingDays} 个有数据的交易日，${FUNDS.length} 只宽基估算净流入合计 ${fmtSigned(total)} 亿元。`,
    );
    if (agg.bestDate && agg.bestInflowYi != null) {
      parts.push(`单日流入最大的是 ${agg.bestDate}，当日合计 ${fmtSigned(agg.bestInflowYi)} 亿。`);
    }
    if (agg.topName && agg.topInflowYi != null) {
      parts.push(`本周主力基金是 ${agg.topName}（${agg.topCode}），全周估算净流入 ${fmtSigned(agg.topInflowYi)} 亿。`);
    }
    if (agg.largeInflowYi != null && agg.smallInflowYi != null) {
      parts.push(
        `大小盘结构：大盘类合计 ${fmtSigned(agg.largeInflowYi)} 亿，中小盘类合计 ${fmtSigned(agg.smallInflowYi)} 亿${agg.largeSharePct != null ? `，按金额绝对值计大盘类占 ${fmt(agg.largeSharePct, 0)}%` : ""}。`,
      );
    }
  } else {
    parts.push(`本周（${range}）共记录 ${agg.tradingDays} 个交易日，但缺少可比的上一条记录，周合计流入待数据积累后计算。`);
  }
  parts.push("周合计为逐日估算流入之和，买方身份仍需等基金定期报告核对。");
  return { headline, body: parts.join("") };
}

async function ensureWeeklySummaries(ctx: Ctx, byCode: Map<string, Snap[]>): Promise<void> {
  const db = ctx.db<typeof schema>();
  const weekStarts = new Set<string>();
  for (const list of byCode.values()) for (const s of list) weekStarts.add(weekStartOf(s.date));
  if (weekStarts.size === 0) return;
  const sorted = [...weekStarts].sort();
  const latestWeek = sorted[sorted.length - 1]!;
  const existing = await db.select({ weekStart: schema.weeklySummaries.weekStart }).from(schema.weeklySummaries);
  const have = new Set(existing.map((r) => r.weekStart));
  const now = new Date();
  for (const ws of sorted) {
    if (have.has(ws) && ws !== latestWeek) continue;
    const agg = aggregateWeek(byCode, ws);
    if (!agg) continue;
    const { headline, body } = weeklyText(agg);
    const values = {
      weekStart: agg.weekStart,
      weekEnd: agg.weekEnd,
      headline,
      body,
      tradingDays: agg.tradingDays,
      totalInflowYi: agg.totalInflowYi,
      bestDate: agg.bestDate,
      bestInflowYi: agg.bestInflowYi,
      topCode: agg.topCode,
      topName: agg.topName,
      topInflowYi: agg.topInflowYi,
      largeInflowYi: agg.largeInflowYi,
      smallInflowYi: agg.smallInflowYi,
      largeSharePct: agg.largeSharePct,
    };
    await db
      .insert(schema.weeklySummaries)
      .values({ ...values, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: schema.weeklySummaries.weekStart,
        set: { ...values, updatedAt: now },
      });
  }
}

// ---------- refresh ----------

async function doRefresh(
  ctx: Ctx,
): Promise<{ ok: boolean; updatedCount: number; tradeDate: string | null; message: string; fetchedAt: string }> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  try {
    // Index history sync is best-effort: it only feeds the 越跌越买
    // comparison, so a kline failure must never block the fund refresh.
    try {
      await syncIndexHistory(ctx);
    } catch {
      /* comparison panel simply keeps its previous samples */
    }
    const fetched = await fetchQuotes();
    // Finality gate (see the gate comment above): a quote is written
    // only when its SHARES are final for its trade date — past the time
    // floor, and for same-day fetches only once the exchange's share
    // batch has actually been republished. Prices being final at the
    // close is not enough: on 2026-11-27 the feed still carried the
    // previous day's share counts at 16:29, and writing them produced
    // an all-zero "inflow" day. Blocked quotes are simply not written;
    // a later fetch (this evening once the batch lands, or the next
    // morning while the feed still shows the date) upserts the real
    // figures.
    const before = await loadSeries(ctx);
    const baselineOf = (code: string): Snap | undefined => {
      const list = before.get(code) ?? [];
      return list[list.length - 1];
    };
    const exchangeOf = (code: string): string => FUNDS.find((f) => f.code === code)?.exchange ?? "";
    const batchOk = new Map<string, boolean>();
    const batchQuotes = new Map<string, Quote[]>();
    for (const q of fetched) {
      const key = batchKey(q.tradeDate, exchangeOf(q.code));
      const list = batchQuotes.get(key) ?? [];
      list.push(q);
      batchQuotes.set(key, list);
    }
    for (const [key, qs] of batchQuotes) {
      const date = qs[0]!.tradeDate;
      if (!isFinalAt(date, now)) {
        batchOk.set(key, false);
        continue;
      }
      if (shanghaiClock(now).date > date) {
        // Fetched on a later day: the feed's figure for that date is
        // the published one.
        batchOk.set(key, true);
        continue;
      }
      // Same-day fetch: the batch counts as republished only if the
      // stored baseline is the quote date's previous trading day (no
      // gap — with a gap, the feed's carried-over shares belong to the
      // missed day and would be misread as this date's) and at least
      // one fund of the exchange moved versus that baseline.
      const prevDay = prevWeekday(date);
      const contiguous = qs.every((q) => {
        const b = baselineOf(q.code);
        return b == null || b.date === prevDay;
      });
      const moved = qs.some((q) => {
        const b = baselineOf(q.code);
        return b != null && q.sharesYi !== b.sharesYi;
      });
      batchOk.set(key, contiguous && moved);
    }
    const quotes = fetched.filter((q) => batchOk.get(batchKey(q.tradeDate, exchangeOf(q.code))) === true);
    const heldBack = fetched.length - quotes.length;
    if (quotes.length === 0) {
      const pendingDate = fetched[0]?.tradeDate ?? null;
      const byCode = before;
      // Summaries depend only on stored snapshots, so they are maintained
      // even when today's quote is not final yet.
      await ensureSummaries(ctx, byCode);
      await ensureWeeklySummaries(ctx, byCode);
      let latestFinal: string | null = null;
      for (const list of byCode.values()) {
        const d = list[list.length - 1]?.date;
        if (d && (!latestFinal || d > latestFinal)) latestFinal = d;
      }
      const pastClose = pendingDate != null && isFinalAt(pendingDate, now);
      const message = pendingDate
        ? pastClose
          ? `${pendingDate} 已收盘，但份额尚未发布（行情仍是上一交易日的份额口径），本次未写入；份额定版后自动补写，页面继续显示最近一个有数据的交易日 ${latestFinal ?? "—"}`
          : `${pendingDate} 的份额数据尚未收盘定版，本次未写入；页面继续显示最近一个有数据的交易日 ${latestFinal ?? "—"}`
        : "行情已返回，但没有可定版的数据，本次未写入";
      await recordMeta(ctx, true, message);
      return { ok: true, updatedCount: 0, tradeDate: latestFinal, message, fetchedAt: now.toISOString() };
    }
    const stmts: BatchItem<"sqlite">[] = quotes.map((q) =>
      db
        .insert(schema.etfSnapshots)
        .values({ code: q.code, tradeDate: q.tradeDate, sharesYi: q.sharesYi, price: q.price, scaleYi: q.scaleYi, turnoverYi: q.turnoverYi, fetchedAt: now })
        .onConflictDoUpdate({
          target: [schema.etfSnapshots.code, schema.etfSnapshots.tradeDate],
          set: { sharesYi: q.sharesYi, price: q.price, scaleYi: q.scaleYi, turnoverYi: q.turnoverYi, fetchedAt: now },
        }),
    );
    const [first, ...rest] = stmts;
    if (first) await db.batch([first, ...rest]);

    const all = await db
      .select({ code: schema.etfSnapshots.code, tradeDate: schema.etfSnapshots.tradeDate })
      .from(schema.etfSnapshots)
      .orderBy(asc(schema.etfSnapshots.tradeDate));
    const datesByCode = new Map<string, string[]>();
    for (const r of all) {
      const list = datesByCode.get(r.code) ?? [];
      list.push(r.tradeDate);
      datesByCode.set(r.code, list);
    }
    for (const [code, dates] of datesByCode) {
      if (dates.length <= 90) continue;
      for (const d of dates.slice(0, dates.length - 90)) {
        await db.delete(schema.etfSnapshots).where(and(eq(schema.etfSnapshots.code, code), eq(schema.etfSnapshots.tradeDate, d)));
      }
    }

    const byCode = await loadSeries(ctx);
    await ensureSummaries(ctx, byCode);
    await ensureWeeklySummaries(ctx, byCode);

    const tradeDate = quotes[0]?.tradeDate ?? null;
    const message =
      `已更新 ${quotes.length} 只基金，数据日期 ${tradeDate ?? "—"}` +
      (heldBack > 0 ? `；另有 ${heldBack} 只基金的份额尚未定版，本次未写入，定版后自动补写` : "");
    await recordMeta(ctx, true, message);
    return { ok: true, updatedCount: quotes.length, tradeDate, message, fetchedAt: now.toISOString() };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await recordMeta(ctx, false, message);
    return { ok: false, updatedCount: 0, tradeDate: null, message, fetchedAt: now.toISOString() };
  }
}

// ---------- intraday estimates ----------
//
// During market hours the day's shares are not final yet (the feed still
// carries the previous close's share count), so an hourly capture stores
// ONLY the live price plus an estimated scale = latest final shares ×
// live price, in the separate intraday_points table. These rows never
// enter loadSeries, so trends, window statistics, cumulative inflows and
// daily summaries are untouched. The one real (non-estimated) intraday
// figure stored is the day's cumulative turnover (成交额): it is a
// traded amount published live by the feed, and it exists solely so an
// abnormal-volume day can be flagged before the close — it is never
// presented as, or converted into, a share/inflow number. The dashboard surfaces them only while
// the trade date has no final snapshot; the moment the post-close
// refresh writes the final snapshot, the estimate disappears (replaced).
// Captures run only inside the trading window on an actual trading day:
// the quote's own trade date must be today (Asia/Shanghai), which also
// excludes weekends and holidays, when the feed keeps the last close's
// date.

const INTRADAY_START_MIN = 9 * 60 + 25; // 09:25 — just before the open
const INTRADAY_END_MIN = 15 * 60 + 35; // 15:35 — just after the close

async function doRefreshIntraday(
  ctx: Ctx,
): Promise<{ ok: boolean; skipped: boolean; updatedCount: number; tradeDate: string | null; message: string; capturedAt: string }> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const clock = shanghaiClock(now);
  const skip = (message: string, tradeDate: string | null = null) => ({
    ok: true,
    skipped: true,
    updatedCount: 0,
    tradeDate,
    message,
    capturedAt: now.toISOString(),
  });
  try {
    if (clock.minutes < INTRADAY_START_MIN || clock.minutes > INTRADAY_END_MIN) {
      return skip(`非交易时段（${clock.date}），跳过盘中抓取`);
    }
    const quotes = await fetchQuotes();
    const todays = quotes.filter((q) => q.tradeDate === clock.date);
    if (todays.length === 0) {
      return skip(`行情日期不是今天（${clock.date}），非交易日或数据未更新，跳过盘中抓取`, quotes[0]?.tradeDate ?? null);
    }
    // If today's final snapshot already exists, the estimate is obsolete.
    // The check goes through loadSeries so it uses the same share-
    // finality gate as everything else: a stored row whose exchange
    // batch had not been republished does not count as final here.
    const byCode = await loadSeries(ctx);
    if (FUNDS.some((def) => (byCode.get(def.code) ?? []).some((s) => s.date === clock.date))) {
      return skip(`${clock.date} 的定版数据已写入，盘中估算不再更新`, clock.date);
    }
    const stmts: BatchItem<"sqlite">[] = [];
    for (const q of todays) {
      const list = byCode.get(q.code) ?? [];
      const basis = list[list.length - 1];
      if (!basis) continue;
      stmts.push(
        db
          .insert(schema.intradayPoints)
          .values({
            code: q.code,
            tradeDate: q.tradeDate,
            price: q.price,
            prevClose: q.prevClose,
            turnoverYi: q.turnoverYi,
            estScaleYi: round2(basis.sharesYi * q.price),
            basisSharesYi: basis.sharesYi,
            basisDate: basis.date,
            capturedAt: now,
          })
          .onConflictDoUpdate({
            target: [schema.intradayPoints.code, schema.intradayPoints.tradeDate],
            set: {
              price: q.price,
              prevClose: q.prevClose,
              turnoverYi: q.turnoverYi,
              estScaleYi: round2(basis.sharesYi * q.price),
              basisSharesYi: basis.sharesYi,
              basisDate: basis.date,
              capturedAt: now,
            },
          }),
      );
    }
    if (stmts.length === 0) return skip("没有可用的定版份额作为盘中估算基准，跳过", clock.date);
    const [first, ...rest] = stmts;
    if (first) await db.batch([first, ...rest]);
    // Prune estimates from earlier days — only the live day matters.
    await db.delete(schema.intradayPoints).where(lt(schema.intradayPoints.tradeDate, clock.date));
    return {
      ok: true,
      skipped: false,
      updatedCount: stmts.length,
      tradeDate: clock.date,
      message: `已更新 ${stmts.length} 只基金的盘中估算（${clock.date}）`,
      capturedAt: now.toISOString(),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, skipped: false, updatedCount: 0, tradeDate: null, message, capturedAt: now.toISOString() };
  }
}

// ---------- dashboard assembly ----------

const snapZ = z.object({
  date: z.string(),
  sharesYi: z.number(),
  price: z.number().nullable(),
  scaleYi: z.number().nullable(),
});

const progressZ = z.object({
  basis: z.string(),
  stageIndex: z.number(),
  stageLabel: z.string(),
  anchorScaleYi: z.number(),
  targetScaleYi: z.number(),
  progressPct: z.number(),
  remainingYi: z.number(),
  crossedLinesYi: z.array(z.number()),
});

const windowStatZ = z.object({
  key: z.string(),
  label: z.string(),
  days: z.number().nullable(),
  baseDate: z.string().nullable(),
  sharesChangeYi: z.number().nullable(),
  sharesChangePct: z.number().nullable(),
  scaleChangeYi: z.number().nullable(),
  scaleChangePct: z.number().nullable(),
  priceChangePct: z.number().nullable(),
  estInflowYi: z.number().nullable(),
});

const fundStatsZ = z.object({
  windows: z.array(windowStatZ),
  streakDays: z.number(),
  maxInflow: z.object({ date: z.string(), yi: z.number() }).nullable(),
  maxOutflow: z.object({ date: z.string(), yi: z.number() }).nullable(),
  recordDays: z.number(),
  firstDate: z.string().nullable(),
  latestIntensityPct: z.number().nullable(),
  accelRecentAvgYi: z.number().nullable(),
  accelPrevAvgYi: z.number().nullable(),
  accelDiffYi: z.number().nullable(),
});

const trendPointZ = z.object({
  date: z.string(),
  sharesYi: z.number(),
  price: z.number().nullable(),
  scaleYi: z.number().nullable(),
  dayChangeSharesYi: z.number().nullable(),
  dayInflowYi: z.number().nullable(),
  dayIntensityPct: z.number().nullable(),
});

const historyRowZ = z.object({
  date: z.string(),
  prevDate: z.string().nullable(),
  sharesYi: z.number(),
  price: z.number().nullable(),
  scaleYi: z.number().nullable(),
  dayChangeSharesYi: z.number().nullable(),
  estNetInflowYi: z.number().nullable(),
});

const mainFundZ = z.object({
  code: z.string(),
  name: z.string(),
  shortName: z.string(),
  exchange: z.string(),
  latest: snapZ.nullable(),
  prevDate: z.string().nullable(),
  prevIsTradingDay: z.boolean(),
  dayChangeSharesYi: z.number().nullable(),
  dayChangePct: z.number().nullable(),
  estNetInflowYi: z.number().nullable(),
  premiumPct: z.number().nullable(),
  progress: progressZ.nullable(),
  stats: fundStatsZ,
  trend: z.array(trendPointZ),
  history: z.array(historyRowZ),
});

const sideFundZ = z.object({
  code: z.string(),
  name: z.string(),
  shortName: z.string(),
  exchange: z.string(),
  latest: snapZ.nullable(),
  dayChangeSharesYi: z.number().nullable(),
  change5dSharesYi: z.number().nullable(),
  premiumPct: z.number().nullable(),
  stats: fundStatsZ,
  trend: z.array(trendPointZ),
});

const summaryZ = z.object({
  date: z.string(),
  headline: z.string(),
  body: z.string(),
  totalScaleYi: z.number().nullable(),
  totalInflowYi: z.number().nullable(),
  mainsInflowYi: z.number().nullable(),
  inflowCount: z.number().nullable(),
  outflowCount: z.number().nullable(),
  topCode: z.string().nullable(),
  topName: z.string().nullable(),
  topInflowYi: z.number().nullable(),
});

const intradayFundZ = z.object({
  code: z.string(),
  price: z.number(),
  prevClose: z.number().nullable(),
  priceChangePct: z.number().nullable(),
  estScaleYi: z.number().nullable(),
  basisSharesYi: z.number(),
  basisDate: z.string(),
  // 当日盘中累计成交额 (亿元, real traded amount) and the fund's mean
  // full-day turnover over its most recent final days (up to 5) — the
  // pair an intraday anomaly judgement compares. turnoverSampleDays says
  // how many final days the mean actually covers.
  turnoverYi: z.number().nullable(),
  avgTurnover5Yi: z.number().nullable(),
  turnoverSampleDays: z.number(),
});

const intradayZ = z.object({
  tradeDate: z.string(),
  capturedAt: z.string(),
  funds: z.array(intradayFundZ),
  totalEstScaleYi: z.number().nullable(),
  weightedPriceChangePct: z.number().nullable(),
  // Same turnover caliber for all monitored funds combined: today's
  // cumulative total vs the sum of the per-fund 5-day means.
  totalTurnoverYi: z.number().nullable(),
  totalAvgTurnover5Yi: z.number().nullable(),
});

const overviewZ = z.object({
  totalScaleYi: z.number().nullable(),
  mainsScaleYi: z.number().nullable(),
  hs300ScaleYi: z.number().nullable(),
  todayInflowYi: z.number().nullable(),
  mainsInflowYi: z.number().nullable(),
  hs300InflowYi: z.number().nullable(),
  inflowCount: z.number(),
  outflowCount: z.number(),
  cumInflowYi: z.number().nullable(),
  cumInflow5Yi: z.number().nullable(),
  cumInflow20Yi: z.number().nullable(),
  totalScaleChange20Pct: z.number().nullable(),
  recordDays: z.number(),
  firstDate: z.string().nullable(),
});

const flowDayZ = z.object({
  date: z.string(),
  totalInflowYi: z.number().nullable(),
  largeInflowYi: z.number().nullable(),
  smallInflowYi: z.number().nullable(),
  hs300ChangePct: z.number().nullable(),
});

const analyticsZ = z.object({
  // 大小盘结构 for the selected date.
  structure: z.object({
    largeInflowYi: z.number().nullable(),
    smallInflowYi: z.number().nullable(),
    largeSharePct: z.number().nullable(),
  }),
  // 越跌越买: daily total inflow vs CSI 300 change, ascending by date.
  flowDays: z.array(flowDayZ),
  dipBuy: z.object({
    sampleDays: z.number(),
    downDays: z.number(),
    downAvgInflowYi: z.number().nullable(),
    upDays: z.number(),
    upAvgInflowYi: z.number().nullable(),
  }),
  // 折溢价率 availability: no reliable NAV/IOPV source is reachable from
  // this environment (see DATA-PLAN), so premium is reported unavailable
  // rather than estimated. premiumNote carries the honest explanation.
  premiumAvailable: z.boolean(),
  premiumNote: z.string(),
});

const weeklyZ = z.object({
  weekStart: z.string(),
  weekEnd: z.string(),
  headline: z.string(),
  body: z.string(),
  tradingDays: z.number().nullable(),
  totalInflowYi: z.number().nullable(),
  bestDate: z.string().nullable(),
  bestInflowYi: z.number().nullable(),
  topCode: z.string().nullable(),
  topName: z.string().nullable(),
  topInflowYi: z.number().nullable(),
  largeInflowYi: z.number().nullable(),
  smallInflowYi: z.number().nullable(),
  largeSharePct: z.number().nullable(),
});

const dashboardResponse = z.object({
  sourceName: z.string(),
  latestTradeDate: z.string().nullable(),
  selectedDate: z.string().nullable(),
  availableDates: z.array(z.string()),
  isLatest: z.boolean(),
  lastFetchAt: z.string().nullable(),
  lastFetchOk: z.boolean().nullable(),
  lastFetchMessage: z.string().nullable(),
  dataStatus: z.string(),
  intraday: intradayZ.nullable(),
  overview: overviewZ,
  mains: z.array(mainFundZ),
  sides: z.array(sideFundZ),
  summaries: z.array(summaryZ),
  // Archive index for daily summaries older than the recent list:
  // one entry per month that actually has stored summaries, newest
  // first. days/totalInflowYi cover exactly the archived entries of
  // that month (the ones not in the recent list); getSummariesByMonth
  // loads the entries themselves on demand.
  summaryArchive: z.array(
    z.object({
      month: z.string(), // YYYY-MM
      days: z.number(),
      totalInflowYi: z.number().nullable(),
    }),
  ),
  analytics: analyticsZ,
  weekly: z.array(weeklyZ),
  // Same idea for weekly reports: years beyond the recent list.
  weeklyArchive: z.array(
    z.object({
      year: z.string(), // YYYY
      weeks: z.number(),
      totalInflowYi: z.number().nullable(),
    }),
  ),
});

type SummaryRowT = typeof schema.dailySummaries.$inferSelect;
type WeeklyRowT = typeof schema.weeklySummaries.$inferSelect;

function toSummary(r: SummaryRowT): z.infer<typeof summaryZ> {
  return {
    date: r.tradeDate,
    headline: r.headline,
    body: r.body,
    totalScaleYi: r.totalScaleYi,
    totalInflowYi: r.totalInflowYi,
    mainsInflowYi: r.mainsInflowYi,
    inflowCount: r.inflowCount,
    outflowCount: r.outflowCount,
    topCode: r.topCode,
    topName: r.topName,
    topInflowYi: r.topInflowYi,
  };
}

function toWeekly(r: WeeklyRowT): z.infer<typeof weeklyZ> {
  return {
    weekStart: r.weekStart,
    weekEnd: r.weekEnd,
    headline: r.headline,
    body: r.body,
    tradingDays: r.tradingDays,
    totalInflowYi: r.totalInflowYi,
    bestDate: r.bestDate,
    bestInflowYi: r.bestInflowYi,
    topCode: r.topCode,
    topName: r.topName,
    topInflowYi: r.topInflowYi,
    largeInflowYi: r.largeInflowYi,
    smallInflowYi: r.smallInflowYi,
    largeSharePct: r.largeSharePct,
  };
}

type Dashboard = z.infer<typeof dashboardResponse>;

function computeProgress(code: string, scaleYi: number | null) {
  const cfg = PROGRESS_CFG[code];
  if (!cfg || scaleYi == null) return null;
  let idx = cfg.stages.findIndex((s) => scaleYi < s.targetScaleYi);
  if (idx === -1) idx = cfg.stages.length - 1;
  const stage = cfg.stages[idx];
  if (!stage) return null;
  const pct = ((scaleYi - stage.anchorScaleYi) / (stage.targetScaleYi - stage.anchorScaleYi)) * 100;
  return {
    basis: "scale",
    stageIndex: idx,
    stageLabel: code === "510300" && scaleYi < 2000 ? "尚未越过 2000 亿线" : stage.label,
    anchorScaleYi: stage.anchorScaleYi,
    targetScaleYi: stage.targetScaleYi,
    progressPct: round2(pct),
    remainingYi: round2(Math.max(0, stage.targetScaleYi - scaleYi)),
    crossedLinesYi: cfg.markLinesYi.filter((l) => scaleYi >= l),
  };
}

function sumWindow(byCode: Map<string, Snap[]>, days: number | null): number | null {
  let sum = 0;
  let any = false;
  for (const def of FUNDS) {
    const list = byCode.get(def.code) ?? [];
    const w = windowStat(list, dayPoints(list), "x", "", days);
    if (w.estInflowYi != null) { sum += w.estInflowYi; any = true; }
  }
  return any ? round2(sum) : null;
}

async function loadDashboard(ctx: Ctx, asOf?: string | null): Promise<Dashboard> {
  const db = ctx.db<typeof schema>();
  const fullByCode = await loadSeries(ctx);
  const metaRows = await db.select().from(schema.fetchMeta);
  const meta = metaRows[0];

  // Date locking: the page is anchored to a trading day that actually has
  // data — never to the calendar "today". selectedDate defaults to the
  // newest stored date; an asOf date is honoured only when it exists in
  // the stored series. Every per-fund series is sliced to <= selectedDate
  // so overview, stats, trends, progress and history all describe that
  // day, exactly as the page looked at that day's close.
  const allDateSet = new Set<string>();
  for (const list of fullByCode.values()) for (const s of list) allDateSet.add(s.date);
  const allDates = [...allDateSet].sort();
  const latestTradeDate = allDates[allDates.length - 1] ?? null;
  const selectedDate = asOf && allDates.includes(asOf) ? asOf : latestTradeDate;
  const byCode = new Map<string, Snap[]>();
  for (const [code, list] of fullByCode) {
    byCode.set(code, selectedDate ? list.filter((s) => s.date <= selectedDate) : list);
  }

  const latestOf = (code: string): Snap | null => {
    const list = byCode.get(code) ?? [];
    return list[list.length - 1] ?? null;
  };
  const prevOf = (code: string, back: number): Snap | null => {
    const list = byCode.get(code) ?? [];
    return list[list.length - 1 - back] ?? null;
  };
  const dayChange = (code: string): number | null => {
    const cur = latestOf(code);
    const prev = prevOf(code, 1);
    if (!cur || !prev) return null;
    return round2(cur.sharesYi - prev.sharesYi);
  };
  const trendOf = (code: string) =>
    dayPoints(byCode.get(code) ?? []).map((p) => ({
      date: p.date,
      sharesYi: p.sharesYi,
      price: p.price,
      scaleYi: p.scaleYi,
      dayChangeSharesYi: p.dayChangeSharesYi,
      dayInflowYi: p.dayInflowYi,
      dayIntensityPct: p.dayIntensityPct,
    }));

  const mains = MAIN_CODES.map((code) => {
    const def = FUNDS.find((f) => f.code === code)!;
    const list = byCode.get(code) ?? [];
    const latest = latestOf(code);
    const dc = dayChange(code);
    const prev = prevOf(code, 1);
    const history = [...list]
      .slice(-20)
      .reverse()
      .map((s) => {
        const i = list.indexOf(s);
        const p = i > 0 ? list[i - 1] : undefined;
        const chg = p ? round2(s.sharesYi - p.sharesYi) : null;
        return {
          date: s.date,
          prevDate: p?.date ?? null,
          sharesYi: s.sharesYi,
          price: s.price,
          scaleYi: s.scaleYi,
          dayChangeSharesYi: chg,
          estNetInflowYi: chg != null && s.price != null ? round2(chg * s.price) : null,
        };
      });
    return {
      code: def.code,
      name: def.name,
      shortName: def.shortName,
      exchange: def.exchange,
      latest,
      prevDate: prev?.date ?? null,
      prevIsTradingDay: latest != null && prev != null && prevWeekday(latest.date) === prev.date,
      dayChangeSharesYi: dc,
      dayChangePct: dc != null && prev != null && prev.sharesYi !== 0 ? round2((dc / prev.sharesYi) * 100) : null,
      estNetInflowYi: dc != null && latest?.price != null ? round2(dc * latest.price) : null,
      premiumPct: null,
      progress: computeProgress(code, latest?.scaleYi ?? null),
      stats: fundStats(list),
      trend: trendOf(code),
      history,
    };
  });

  const sides = FUNDS.filter((f) => !MAIN_CODES.includes(f.code)).map((def) => {
    const list = byCode.get(def.code) ?? [];
    const latest = latestOf(def.code);
    const back5 = prevOf(def.code, 5);
    return {
      code: def.code,
      name: def.name,
      shortName: def.shortName,
      exchange: def.exchange,
      latest,
      dayChangeSharesYi: dayChange(def.code),
      change5dSharesYi: latest && back5 ? round2(latest.sharesYi - back5.sharesYi) : null,
      premiumPct: null,
      stats: fundStats(list),
      trend: trendOf(def.code),
    };
  });

  const viewDates = selectedDate ? allDates.filter((d) => d <= selectedDate) : allDates;
  const firstDate = viewDates[0] ?? null;
  const agg = selectedDate ? aggregateDay(byCode, selectedDate) : null;
  const scaleOf = (codes: string[]): number | null => {
    let sum = 0;
    let any = false;
    for (const c of codes) {
      const l = latestOf(c);
      if (l?.scaleYi != null) { sum += l.scaleYi; any = true; }
    }
    return any ? round2(sum) : null;
  };
  let scaleNow = 0;
  let scaleBase = 0;
  let scalePairs = 0;
  for (const def of FUNDS) {
    const list = byCode.get(def.code) ?? [];
    const cur = list[list.length - 1];
    const base = list[list.length - 1 - 20];
    if (cur?.scaleYi != null && base?.scaleYi != null) {
      scaleNow += cur.scaleYi;
      scaleBase += base.scaleYi;
      scalePairs++;
    }
  }
  const overview = {
    totalScaleYi: scaleOf(FUNDS.map((f) => f.code)),
    mainsScaleYi: scaleOf(MAIN_CODES),
    hs300ScaleYi: scaleOf(HS300_CODES),
    todayInflowYi: agg?.totalInflowYi ?? null,
    mainsInflowYi: agg?.mainsInflowYi ?? null,
    hs300InflowYi: agg?.hs300InflowYi ?? null,
    inflowCount: agg?.inflowCount ?? 0,
    outflowCount: agg?.outflowCount ?? 0,
    cumInflowYi: sumWindow(byCode, null),
    cumInflow5Yi: sumWindow(byCode, 5),
    cumInflow20Yi: sumWindow(byCode, 20),
    totalScaleChange20Pct: scalePairs > 0 && scaleBase !== 0 ? round2(((scaleNow - scaleBase) / scaleBase) * 100) : null,
    recordDays: viewDates.length,
    firstDate,
  };

  const summaryRows = await db.select().from(schema.dailySummaries).orderBy(asc(schema.dailySummaries.tradeDate));
  // Only days that exist in the final snapshot series may surface — a
  // summary written for a not-yet-final date (provisional zero day) stays
  // hidden until that date's real data lands and the summary is recomputed.
  // The page shows the newest ~14 directly (recent list); everything older
  // is reachable through the per-month archive (summaryArchive index here,
  // entries via getSummariesByMonth). Nothing stored is dropped.
  const allSummaries = [...summaryRows]
    .filter((r) => allDateSet.has(r.tradeDate))
    .reverse()
    .map(toSummary);
  const summaries = allSummaries.slice(0, 14);
  const summaryArchiveMap = new Map<string, { month: string; days: number; totalInflowYi: number | null }>();
  for (const s of allSummaries.slice(14)) {
    const month = s.date.slice(0, 7);
    const g = summaryArchiveMap.get(month) ?? { month, days: 0, totalInflowYi: null };
    g.days += 1;
    if (s.totalInflowYi != null) g.totalInflowYi = round2((g.totalInflowYi ?? 0) + s.totalInflowYi);
    summaryArchiveMap.set(month, g);
  }
  const summaryArchive = [...summaryArchiveMap.values()];

  // Intraday estimates surface only on the latest view and only while
  // their trade date has no final snapshot — once the day's final data
  // lands, the estimate is replaced and disappears from the response.
  let intraday: z.infer<typeof intradayZ> | null = null;
  if (selectedDate != null && selectedDate === latestTradeDate) {
    const intraRows = await db.select().from(schema.intradayPoints);
    const liveDates = [...new Set(intraRows.map((r) => r.tradeDate))]
      .filter((d) => !allDateSet.has(d))
      .sort();
    const liveDate = liveDates[liveDates.length - 1];
    if (liveDate) {
      const rows = intraRows.filter((r) => r.tradeDate === liveDate);
      const funds = FUNDS.map((def) => {
        const r = rows.find((x) => x.code === def.code);
        if (!r) return null;
        const tAvg = avgTurnover(fullByCode.get(def.code) ?? []);
        return {
          code: r.code,
          price: r.price,
          prevClose: r.prevClose,
          priceChangePct:
            r.prevClose != null && r.prevClose !== 0 ? round2(((r.price - r.prevClose) / r.prevClose) * 100) : null,
          estScaleYi: r.estScaleYi,
          basisSharesYi: r.basisSharesYi,
          basisDate: r.basisDate,
          turnoverYi: r.turnoverYi,
          avgTurnover5Yi: tAvg.avgYi,
          turnoverSampleDays: tAvg.sampleDays,
        };
      }).filter((f): f is NonNullable<typeof f> => f != null);
      let totalEst = 0;
      let totalAny = false;
      let wNum = 0;
      let wDen = 0;
      let totalTurnover = 0;
      let turnoverAny = false;
      let totalAvgTurnover = 0;
      let avgTurnoverAny = false;
      for (const f of funds) {
        if (f.estScaleYi != null) {
          totalEst += f.estScaleYi;
          totalAny = true;
          if (f.priceChangePct != null) {
            wNum += f.priceChangePct * f.estScaleYi;
            wDen += f.estScaleYi;
          }
        }
        if (f.turnoverYi != null) {
          totalTurnover += f.turnoverYi;
          turnoverAny = true;
        }
        if (f.avgTurnover5Yi != null) {
          totalAvgTurnover += f.avgTurnover5Yi;
          avgTurnoverAny = true;
        }
      }
      const capturedAt = rows.reduce<Date | null>(
        (acc, r) => (acc == null || r.capturedAt > acc ? r.capturedAt : acc),
        null,
      );
      if (funds.length > 0) {
        intraday = {
          tradeDate: liveDate,
          capturedAt: capturedAt ? capturedAt.toISOString() : new Date().toISOString(),
          funds,
          totalEstScaleYi: totalAny ? round2(totalEst) : null,
          weightedPriceChangePct: wDen > 0 ? round2(wNum / wDen) : null,
          totalTurnoverYi: turnoverAny ? round2(totalTurnover) : null,
          totalAvgTurnover5Yi: avgTurnoverAny ? round2(totalAvgTurnover) : null,
        };
      }
    }
  }

  // ---------- extra dimensions (secondary layer) ----------
  const idxRows = await db.select().from(schema.indexDaily);
  const idxMap = new Map(idxRows.map((r) => [r.tradeDate, r.changePct]));
  const flowDays = viewDates
    .map((d) => {
      const a = aggregateDay(byCode, d);
      if (!a) return null;
      return {
        date: d,
        totalInflowYi: a.totalInflowYi,
        largeInflowYi: a.largeInflowYi,
        smallInflowYi: a.smallInflowYi,
        hs300ChangePct: idxMap.get(d) ?? null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x != null);
  const dipRows = flowDays.filter((d) => d.totalInflowYi != null && d.hs300ChangePct != null);
  const avgOf = (xs: number[]): number | null =>
    xs.length === 0 ? null : round2(xs.reduce((a, b) => a + b, 0) / xs.length);
  const downRows = dipRows.filter((d) => (d.hs300ChangePct ?? 0) < 0);
  const upRows = dipRows.filter((d) => (d.hs300ChangePct ?? 0) > 0);
  const structDenom =
    (agg?.largeInflowYi != null ? Math.abs(agg.largeInflowYi) : 0) +
    (agg?.smallInflowYi != null ? Math.abs(agg.smallInflowYi) : 0);
  const analytics = {
    structure: {
      largeInflowYi: agg?.largeInflowYi ?? null,
      smallInflowYi: agg?.smallInflowYi ?? null,
      largeSharePct:
        agg?.largeInflowYi != null && structDenom > 0
          ? round2((Math.abs(agg.largeInflowYi) / structDenom) * 100)
          : null,
    },
    flowDays: flowDays.slice(-30),
    dipBuy: {
      sampleDays: dipRows.length,
      downDays: downRows.length,
      downAvgInflowYi: avgOf(downRows.map((d) => d.totalInflowYi ?? 0)),
      upDays: upRows.length,
      upAvgInflowYi: avgOf(upRows.map((d) => d.totalInflowYi ?? 0)),
    },
    premiumAvailable: false,
    premiumNote:
      "折溢价率暂不可用：需要基金净值或 IOPV 才能计算，本环境能直连的净值源（天天基金估值接口、东方财富行情）均不可达，不用估算值冒充。",
  };

  const weeklyRows = await db.select().from(schema.weeklySummaries).orderBy(asc(schema.weeklySummaries.weekStart));
  // Recent weekly reports (newest 12) list directly; older ones fold into
  // a per-year archive (weeklyArchive index, entries via getWeeklyByYear).
  const allWeekly = [...weeklyRows]
    .filter((r) => selectedDate == null || r.weekStart <= selectedDate)
    .reverse()
    .map(toWeekly);
  const weekly = allWeekly.slice(0, 12);
  const weeklyArchiveMap = new Map<string, { year: string; weeks: number; totalInflowYi: number | null }>();
  for (const w of allWeekly.slice(12)) {
    const year = w.weekStart.slice(0, 4);
    const g = weeklyArchiveMap.get(year) ?? { year, weeks: 0, totalInflowYi: null };
    g.weeks += 1;
    if (w.totalInflowYi != null) g.totalInflowYi = round2((g.totalInflowYi ?? 0) + w.totalInflowYi);
    weeklyArchiveMap.set(year, g);
  }
  const weeklyArchive = [...weeklyArchiveMap.values()];

  const hasMain = mains.some((m) => m.latest != null);
  return {
    sourceName: SOURCE_NAME,
    latestTradeDate,
    selectedDate,
    availableDates: [...allDates].reverse(),
    isLatest: selectedDate != null && selectedDate === latestTradeDate,
    lastFetchAt: meta?.lastFetchAt ? meta.lastFetchAt.toISOString() : null,
    lastFetchOk: meta?.lastFetchOk == null ? null : meta.lastFetchOk === 1,
    lastFetchMessage: meta?.lastMessage ?? null,
    dataStatus: hasMain ? "ok" : "unavailable",
    intraday,
    overview,
    mains,
    sides,
    summaries,
    summaryArchive,
    analytics,
    weekly,
    weeklyArchive,
  };
}

const refreshResponse = z.object({
  ok: z.boolean(),
  updatedCount: z.number(),
  tradeDate: z.string().nullable(),
  message: z.string(),
  fetchedAt: z.string(),
});

const intradayRefreshResponse = z.object({
  ok: z.boolean(),
  skipped: z.boolean(),
  updatedCount: z.number(),
  tradeDate: z.string().nullable(),
  message: z.string(),
  capturedAt: z.string(),
});

const summariesByMonthResponse = z.object({
  month: z.string(),
  summaries: z.array(summaryZ),
});

const weeklyByYearResponse = z.object({
  year: z.string(),
  weekly: z.array(weeklyZ),
});

const backfillResponse = z.object({
  ok: z.literal(true),
  weeklyCount: z.number(),
  weeks: z.array(
    z.object({
      weekStart: z.string(),
      weekEnd: z.string(),
      totalInflowYi: z.number().nullable(),
      headline: z.string(),
    }),
  ),
});

export const Actions = {
  refreshData: defineAction({
    description:
      "抓取全部9只宽基ETF的最新份额、价格与成交额（腾讯行情），存入当日快照（含全天成交额 turnoverYi，供近5日日均成交额基线）、更新每日小结与周报，并回补沪深300指数日线（腾讯K线）供越跌越买对照。563360（华泰柏瑞中证A500）为普通监控对象，不设目标进度。份额定版门槛：价格收盘即定版，但份额要等交易所晚间发布后行情源才更新（实测收盘后数小时仍是上一交易日口径，上交所比深交所更晚）；当日抓到的行情只有在对应交易所的份额批次确已更新（该所至少一只基金份额与上一交易日不同、且记录无缺日）时才写入，未定版的批次不落库，避免把份额还没发布的日子记成 0 流入；次日抓到该日期数据时按已发布口径补写。",
    request: z.object({}),
    response: refreshResponse,
    async handler(ctx): Promise<z.infer<typeof refreshResponse>> {
      const result = await doRefresh(ctx);
      ctx.invalidateQueries();
      return result;
    },
  }),

  refreshIntraday: defineAction({
    description:
      "交易日盘中抓取一次动态估算：仅在 09:25–15:35（Asia/Shanghai）且行情日期为当天时执行，用最新价格 × 最近一个定版份额估算当日规模与价格涨跌，存入独立的盘中估算表，并同时记录当日累计成交额（亿元，行情源实时发布的真实成交金额，非估算）。盘中估算绝不写入正式快照，不参与趋势、统计、累计流入与每日小结；成交额只用于盘中异动判断，绝不换算成份额或流入。当天定版数据写入后自动被替换。非交易时段、非交易日或定版已写入时跳过并说明原因。",
    request: z.object({}),
    response: intradayRefreshResponse,
    async handler(ctx): Promise<z.infer<typeof intradayRefreshResponse>> {
      const result = await doRefreshIntraday(ctx);
      if (!result.skipped && result.updatedCount > 0) ctx.invalidateQueries();
      return result;
    },
  }),

  backfillWeeklySummaries: defineAction({
    description:
      "按已存的定版快照重新生成每日小结与周报并写入数据库（不抓取新行情）：缺失的历史周自动补写、最新一周按当前数据重算，全部 upsert 落库。用途是把周报生成真正落到正式持久存储——发布时对正式库执行一次即可补齐全部历史周报；之后每日 18:30 的 refreshData 定时刷新（space_action，作用于正式库）每次都会调用同一生成逻辑，新一周的周报持续写入正式库，不会因发布或重启丢失。返回当前库中全部周报的周起始日与合计流入，供核对落库结果。",
    request: z.object({}),
    response: backfillResponse,
    async handler(ctx): Promise<z.infer<typeof backfillResponse>> {
      const db = ctx.db<typeof schema>();
      const byCode = await loadSeries(ctx);
      await ensureSummaries(ctx, byCode);
      await ensureWeeklySummaries(ctx, byCode);
      const rows = await db
        .select()
        .from(schema.weeklySummaries)
        .orderBy(asc(schema.weeklySummaries.weekStart));
      ctx.invalidateQueries();
      return {
        ok: true,
        weeklyCount: rows.length,
        weeks: rows.map((r) => ({
          weekStart: r.weekStart,
          weekEnd: r.weekEnd,
          totalInflowYi: r.totalInflowYi,
          headline: r.headline,
        })),
      };
    },
  }),

  getSummariesByMonth: defineAction({
    description:
      "按月读取已存的每日小结（归档展开时调用）：month 为 YYYY-MM，返回该月全部已存小结（新→旧），与 getDashboard 相同的定版过滤——只有在定版快照序列中存在的日期才返回，未定版日期的小结不出现。数据来自 daily_summaries 表，不生成、不补写任何月份。",
    request: z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }),
    response: summariesByMonthResponse,
    async handler(ctx, args): Promise<z.infer<typeof summariesByMonthResponse>> {
      const db = ctx.db<typeof schema>();
      const byCode = await loadSeries(ctx);
      const dateSet = new Set<string>();
      for (const list of byCode.values()) for (const s of list) dateSet.add(s.date);
      const rows = await db
        .select()
        .from(schema.dailySummaries)
        .orderBy(asc(schema.dailySummaries.tradeDate));
      const summaries = rows
        .filter((r) => r.tradeDate.startsWith(args.month) && dateSet.has(r.tradeDate))
        .reverse()
        .map(toSummary);
      return { month: args.month, summaries };
    },
  }),

  getWeeklyByYear: defineAction({
    description:
      "按年读取已存的周报（归档展开时调用）：year 为 YYYY，返回该年全部已存周报（新→旧），数据来自 weekly_summaries 表，不生成、不补写任何年份。",
    request: z.object({ year: z.string().regex(/^\d{4}$/) }),
    response: weeklyByYearResponse,
    async handler(ctx, args): Promise<z.infer<typeof weeklyByYearResponse>> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.weeklySummaries)
        .orderBy(asc(schema.weeklySummaries.weekStart));
      const weekly = rows
        .filter((r) => r.weekStart.startsWith(args.year))
        .reverse()
        .map(toWeekly);
      return { year: args.year, weekly };
    },
  }),

  getDashboard: defineAction({
    description:
      "返回监控页全部数据：总览多维统计、两只主监控基金的最新值/目标进度/多窗口统计/趋势序列/历史、七只旁证基金（含新增的华泰柏瑞中证A500 563360）的统计与趋势、最近14条每日小结（更早的按月归档：summaryArchive 给月份索引——月份、归档天数、该月归档合计流入，条目用 getSummariesByMonth 按月拉取）、最近12条周报（更早的按年归档：weeklyArchive 给年份索引，条目用 getWeeklyByYear 按年拉取），以及次级维度 analytics（所选日大小盘结构、逐日合计流入与沪深300涨跌对照及越跌越买统计、折溢价可用性说明）和数据来源与抓取时间。每只基金的统计含流入强度（当日流入占自身规模%）与流入加速度（近5日均值 vs 此前5日均值，样本不足为 null）；折溢价率因无可靠净值源可达，premiumPct 恒为 null 并在 analytics.premiumNote 中说明，绝不估算。所有趋势与统计只使用已收盘定版的交易日：未定版的当日盘中快照（份额仍是上一收盘口径）一律排除，绝不合成 0 点，「今日」口径即最近一个有数据的交易日。可传 date（YYYY-MM-DD）回看某个已有数据的交易日：整页按该日收盘口径计算（selectedDate/availableDates/isLatest 供前端做日期切换）。不传 date 时默认锁定最近一个有数据的交易日，数据过期时自动先抓取一次，并为缺失日期补写每日小结与周报。响应另含 intraday 字段：仅在查看最新日且当天尚无定版数据时给出盘中估算（最新价、较昨收涨跌、按最近定版份额估算的规模），与定版数据严格分离。intraday 每只基金另带 turnoverYi（当日盘中累计成交额，亿元）、avgTurnover5Yi（近最多 5 个定版交易日的日均全天成交额，亿元）与 turnoverSampleDays（该均值实际覆盖的定版天数，成交额自上线后才积累，初期小于 5），合计层带 totalTurnoverYi 与 totalAvgTurnover5Yi（9 只同口径），供盘中异动判断（放量对照）使用；成交额是真实成交金额，不产生任何盘中份额或流入数字。",
    request: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
    response: dashboardResponse,
    async handler(ctx, args): Promise<Dashboard> {
      if (args.date) {
        return await loadDashboard(ctx, args.date);
      }
      let data = await loadDashboard(ctx);
      if (data.latestTradeDate == null || data.latestTradeDate < todayShanghai()) {
        await doRefresh(ctx);
        data = await loadDashboard(ctx);
      }
      if ((data.summaries.length === 0 || data.weekly.length === 0) && data.latestTradeDate != null) {
        const byCode = await loadSeries(ctx);
        await ensureSummaries(ctx, byCode);
        await ensureWeeklySummaries(ctx, byCode);
        data = await loadDashboard(ctx);
      }
      // During market hours, keep the intraday estimate fresh on open:
      // capture one if today's estimate is missing or over ~50 min old.
      const clock = shanghaiClock(new Date());
      if (clock.minutes >= INTRADAY_START_MIN && clock.minutes <= INTRADAY_END_MIN) {
        const cur = data.intraday;
        const stale =
          !cur ||
          cur.tradeDate !== clock.date ||
          Date.now() - new Date(cur.capturedAt).getTime() > 50 * 60 * 1000;
        if (stale) {
          const r = await doRefreshIntraday(ctx);
          if (r.ok && !r.skipped) data = await loadDashboard(ctx);
        }
      }
      return data;
    },
  }),
} satisfies ActionsModule;
