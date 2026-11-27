// Drizzle schema for this space.
//
// etf_snapshots: one row per fund per trading day, written by refreshData
// from the Tencent quote feed (qt.gtimg.cn). price is nullable because the
// two user-supplied 2026-11-19 anchor rows carry shares and scale only.
// turnover_yi is the day's full-day traded amount (成交额, 亿元) from the
// same quote; nullable because anchor rows and pre-0006 history have none.
// It feeds only the 5-day average turnover baseline in getDashboard —
// never the share/inflow statistics.
// fetch_meta: single-row bookkeeping for the last fetch attempt.
// intraday_points: one row per fund for the CURRENT trading day only,
// written by refreshIntraday during market hours. Intraday shares are not
// final, so these rows store only the live price and an estimated scale
// (latest final shares × live price). They never feed trends, statistics
// or daily summaries; once the day's final snapshot lands, the dashboard
// stops surfacing them (the estimate is replaced by the final value).
// turnover_yi here is the day's cumulative traded amount so far (亿元) —
// a real traded figure, not an estimate — used only for intraday anomaly
// judgement (vs the 5-day average full-day turnover), never as inflow.
//
// index_daily: CSI 300 index (000300) daily close and change %, backfilled
// from the Tencent kline feed on every refreshData. Only final trade
// dates are stored (same finality gate as snapshots). Feeds the
// 「越跌越买」comparison only; never the fund statistics.
// weekly_summaries: one deterministic row per calendar week (Mon–Sun),
// generated from stored snapshots by refreshData: the week's total
// estimated inflow, its biggest inflow day, the lead fund and the
// large-cap vs mid/small-cap split. Retained so past weeks can be
// re-read; the newest week is recomputed on every refresh.

import {
integer,
real,
sqliteTable,
text,
uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const etfSnapshots = sqliteTable(
  "etf_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    code: text("code").notNull(),
    tradeDate: text("trade_date").notNull(), // YYYY-MM-DD, Asia/Shanghai trading day
    sharesYi: real("shares_yi").notNull(), // total fund shares, 亿份
    price: real("price"), // latest traded price, yuan
    scaleYi: real("scale_yi"), // estimated scale = shares * price, 亿元
    turnoverYi: real("turnover_yi"), // full-day traded amount 成交额, 亿元; null when unknown
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("etf_snapshots_code_date").on(t.code, t.tradeDate)],
);

export const dailySummaries = sqliteTable(
  "daily_summaries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tradeDate: text("trade_date").notNull(),
    headline: text("headline").notNull(),
    body: text("body").notNull(),
    totalScaleYi: real("total_scale_yi"),
    totalInflowYi: real("total_inflow_yi"),
    mainsInflowYi: real("mains_inflow_yi"),
    inflowCount: integer("inflow_count"),
    outflowCount: integer("outflow_count"),
    topCode: text("top_code"),
    topName: text("top_name"),
    topInflowYi: real("top_inflow_yi"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("daily_summaries_date").on(t.tradeDate)],
);

export const intradayPoints = sqliteTable(
  "intraday_points",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    code: text("code").notNull(),
    tradeDate: text("trade_date").notNull(), // YYYY-MM-DD, the live trading day
    price: real("price").notNull(), // latest traded price at capture time
    prevClose: real("prev_close"), // previous close from the quote feed
    turnoverYi: real("turnover_yi"), // cumulative traded amount so far today 成交额, 亿元; null when unknown
    estScaleYi: real("est_scale_yi"), // basis shares × live price, 亿元 (estimate)
    basisSharesYi: real("basis_shares_yi").notNull(), // latest FINAL shares used as basis, 亿份
    basisDate: text("basis_date").notNull(), // trade date of that final snapshot
    capturedAt: integer("captured_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("intraday_points_code_date").on(t.code, t.tradeDate)],
);

export const indexDaily = sqliteTable(
  "index_daily",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    code: text("code").notNull(), // index code, currently only "000300" (沪深300)
    tradeDate: text("trade_date").notNull(), // YYYY-MM-DD
    close: real("close").notNull(), // index close points
    changePct: real("change_pct"), // vs previous close, %; null for the first stored row
    fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("index_daily_code_date").on(t.code, t.tradeDate)],
);

export const weeklySummaries = sqliteTable(
  "weekly_summaries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    weekStart: text("week_start").notNull(), // YYYY-MM-DD, Monday
    weekEnd: text("week_end").notNull(), // YYYY-MM-DD, Sunday
    headline: text("headline").notNull(),
    body: text("body").notNull(),
    tradingDays: integer("trading_days"),
    totalInflowYi: real("total_inflow_yi"),
    bestDate: text("best_date"),
    bestInflowYi: real("best_inflow_yi"),
    topCode: text("top_code"),
    topName: text("top_name"),
    topInflowYi: real("top_inflow_yi"),
    largeInflowYi: real("large_inflow_yi"),
    smallInflowYi: real("small_inflow_yi"),
    largeSharePct: real("large_share_pct"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("weekly_summaries_week").on(t.weekStart)],
);

export const fetchMeta = sqliteTable("fetch_meta", {
  id: integer("id").primaryKey(),
  lastFetchAt: integer("last_fetch_at", { mode: "timestamp_ms" }),
  lastFetchOk: integer("last_fetch_ok"), // 1 ok, 0 failed
  lastMessage: text("last_message"),
});
