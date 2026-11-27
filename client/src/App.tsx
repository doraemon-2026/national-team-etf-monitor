import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api, type ApiResponse } from "./api";

type Dashboard = ApiResponse<typeof api, "getDashboard">;
type MainFund = Dashboard["mains"][number];
type SideFund = Dashboard["sides"][number];
type AnyFund = MainFund | SideFund;
type Summary = Dashboard["summaries"][number];
type SummaryArchiveMonth = Dashboard["summaryArchive"][number];
type Weekly = Dashboard["weekly"][number];
type WeeklyArchiveYear = Dashboard["weeklyArchive"][number];
type Analytics = Dashboard["analytics"];
type Intraday = NonNullable<Dashboard["intraday"]>;
type TrendPoint = AnyFund["trend"][number];

const FUND_COLORS: Record<string, string> = {
  "510300": "#0c8a6d",
  "510310": "#c4502f",
  "510050": "#3a6ea5",
  "510330": "#b07d10",
  "159919": "#7a5ea8",
  "510500": "#b04a6e",
  "512100": "#5b7d2a",
  "588000": "#2a7d8a",
  "563360": "#8a5a2a",
};

const num = (n: number | null | undefined, digits = 2): string =>
  n == null ? "—" : n.toFixed(digits);

const signed = (n: number | null | undefined, digits = 2): string => {
  if (n == null) return "—";
  if (n > 0) return `+${n.toFixed(digits)}`;
  if (n < 0) return `−${Math.abs(n).toFixed(digits)}`;
  return n.toFixed(digits);
};

const signed1 = (n: number | null | undefined): string => signed(n, 1);

const pct = (n: number | null | undefined): string =>
  n == null ? "—" : `${signed(n)}%`;

function tone(n: number | null | undefined): string {
  if (n == null || n === 0) return "text-[var(--dim)]";
  return n > 0 ? "text-[var(--accent)]" : "text-[var(--neg)]";
}

function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { hour12: false });
}

function shortDate(d: string): string {
  return d.slice(5);
}

/** "2026-11-26" → "11月26日" */
function dateLabel(d: string | null): string {
  if (!d) return "—";
  const parts = d.split("-");
  const m = Number(parts[1]);
  const day = Number(parts[2]);
  if (!m || !day) return d;
  return `${m}月${day}日`;
}

/** "2026-11" → "2026年11月" */
function monthLabel(month: string): string {
  const [y, m] = month.split("-");
  return `${y}年${Number(m)}月`;
}

function win(f: AnyFund, key: string) {
  return f.stats.windows.find((x) => x.key === key);
}

/* ---------- verdict wording (weather-style: one word for the day) ---------- */

function verdictWord(total: number | null): string {
  if (total == null) return "暂无可比数据";
  const a = Math.abs(total);
  if (a <= 0.05) return "基本持平";
  if (total > 0) return a >= 100 ? "大幅净买入" : a >= 30 ? "明显净买入" : "小幅净买入";
  return a >= 100 ? "大幅净卖出" : a >= 30 ? "明显净卖出" : "小幅净卖出";
}

/* ---------- tiny two-sided bar strip (daily flows at a glance) ---------- */

function FlowBars({
  values,
  heightClass,
  highlightLast = false,
  titles,
}: {
  values: (number | null)[];
  heightClass: string;
  highlightLast?: boolean;
  titles?: string[];
}) {
  const nums = values.filter((v): v is number => v != null);
  if (nums.length < 2) return null;
  const maxAbs = Math.max(...nums.map((v) => Math.abs(v)), 0.01);
  return (
    <div className={`flex items-stretch gap-[3px] ${heightClass}`} aria-hidden="true">
      {values.map((v, i) => {
        const h = v == null ? 0 : Math.max(6, (Math.abs(v) / maxAbs) * 46);
        const isLast = i === values.length - 1;
        return (
          <div key={i} className="relative min-w-[3px] flex-1" title={titles?.[i]}>
            <div className="absolute right-0 left-0 top-1/2 h-px bg-[var(--border)]" />
            {v != null ? (
              <div
                className="absolute right-[12%] left-[12%] rounded-[2px]"
                style={
                  v >= 0
                    ? { bottom: "50%", height: `${h}%`, background: "var(--accent)", opacity: highlightLast && !isLast ? 0.45 : 1 }
                    : { top: "50%", height: `${h}%`, background: "var(--neg)", opacity: highlightLast && !isLast ? 0.45 : 1 }
                }
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/* ---------- progress bar (target tracking) ---------- */

function ProgressBar({ value }: { value: number }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div className="relative h-2 flex-1 rounded-full bg-[var(--track)]" role="img" aria-label={`进度 ${value.toFixed(1)}%`}>
      <div className="absolute inset-y-0 left-0 rounded-full bg-[var(--accent)]" style={{ width: `${clamped}%` }} />
      {[10, 20, 30, 40, 50, 60, 70, 80, 90].map((t) => (
        <span key={t} className="absolute -top-[3px] -bottom-[3px] w-px" style={{ left: `${t}%`, backgroundColor: "var(--tick)" }} />
      ))}
    </div>
  );
}

/* ---------- hero: today's verdict ---------- */

function VerdictHero({
  data,
  onSelectDate,
}: {
  data: Dashboard;
  onSelectDate: (date: string | null) => void;
}) {
  const ov = data.overview;
  const fundCount = data.mains.length + data.sides.length;
  const selected = data.selectedDate;
  const isLatest = data.isLatest;
  const s = data.summaries.find((x) => x.date === selected) ?? null;
  const total = ov.todayInflowYi;
  const word = verdictWord(total);

  // availableDates is newest-first: index+1 is the previous trading day.
  const idx = selected ? data.availableDates.indexOf(selected) : -1;
  const prevDate = idx >= 0 ? (data.availableDates[idx + 1] ?? null) : null;
  const nextDate = idx > 0 ? (data.availableDates[idx - 1] ?? null) : null;

  const days = useMemo(() => {
    const asc = [...data.summaries]
      .filter((x) => !selected || x.date <= selected)
      .reverse()
      .slice(-14);
    return asc.map((x) => ({ date: x.date, v: x.totalInflowYi }));
  }, [data.summaries, selected]);

  const miniStats: { label: string; value: string; sub: string; valueClass?: string }[] = [
    {
      label: "主监控两只当日",
      value: `${signed1(ov.mainsInflowYi)} 亿`,
      sub: `沪深300四只 ${signed1(ov.hs300InflowYi)} 亿`,
      valueClass: tone(ov.mainsInflowYi),
    },
    {
      label: "累计估算流入",
      value: `${signed1(ov.cumInflowYi)} 亿`,
      sub:
        [
          ov.cumInflow5Yi != null ? `近5条 ${signed1(ov.cumInflow5Yi)}` : null,
          ov.cumInflow20Yi != null ? `近20条 ${signed1(ov.cumInflow20Yi)}` : null,
        ]
          .filter(Boolean)
          .join(" · ") || "自首条记录起",
      valueClass: tone(ov.cumInflowYi),
    },
    {
      label: `${fundCount} 只合计规模`,
      value: `${num(ov.totalScaleYi, 0)} 亿`,
      sub: `已积累 ${ov.recordDays} 天 · 自 ${ov.firstDate ?? "—"} 起`,
    },
  ];

  return (
    <section className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--accent-soft)] p-5 sm:p-7">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base font-medium text-[var(--text)]">
          {dateLabel(selected)} · 收盘定版
          {!isLatest ? (
            <span className="ml-2 rounded-full border border-[var(--border)] px-2 py-0.5 align-middle text-xs font-normal text-[var(--dim)]">历史回看</span>
          ) : null}
        </p>
        <span
          className={`rounded-full px-3 py-1 text-sm font-medium text-white ${
            total != null && total < -0.05 ? "bg-[var(--neg)]" : total != null && total > 0.05 ? "bg-[var(--accent)]" : "bg-[var(--dim)]"
          }`}
        >
          {word}
        </span>
      </div>

      <p className="mt-1.5 text-xs text-[var(--dim)]">
        {isLatest
          ? "今日份额今晚发布后自动替换（收盘价已定版，份额以交易所晚间发布为准）"
          : `正在回看 ${dateLabel(selected)}；最新数据为 ${dateLabel(data.latestTradeDate)}，今日份额今晚发布后更新`}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => prevDate && onSelectDate(prevDate)}
          disabled={!prevDate}
          aria-label="上一天"
          className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          ‹ 上一天
        </button>
        <span className="num px-1 text-sm text-[var(--dim)]">{selected ?? "—"}</span>
        <button
          type="button"
          onClick={() => nextDate && onSelectDate(nextDate)}
          disabled={!nextDate}
          aria-label="下一天"
          className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-sm text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          下一天 ›
        </button>
        {!isLatest ? (
          <button
            type="button"
            onClick={() => onSelectDate(null)}
            className="px-2 py-1.5 text-sm text-[var(--accent)]"
          >
            回到最新
          </button>
        ) : null}
      </div>

      <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className={`num text-[56px] leading-none font-medium sm:text-[64px] ${tone(total)}`}>{signed1(total)}</span>
        <span className="text-base text-[var(--dim)]">亿元 · {fundCount} 只宽基当日合计估算净流入</span>
      </div>

      {s ? (
        <p className="num mt-3 text-sm text-[var(--text)]">
          {s.inflowCount ?? "—"} 只净流入 · {s.outflowCount ?? "—"} 只净流出
          {s.topName ? (
            <>
              {" "}· 流入最多 <span className="font-medium">{s.topName}</span>{" "}
              <span className={tone(s.topInflowYi)}>{signed1(s.topInflowYi)} 亿</span>
            </>
          ) : null}
        </p>
      ) : null}

      <div className="mt-6 grid grid-cols-1 gap-4 border-t border-[var(--border)] pt-5 sm:grid-cols-3">
        {miniStats.map((m) => (
          <div key={m.label}>
            <p className="text-xs text-[var(--dim)]">{m.label}</p>
            <p className={`num mt-1 text-2xl font-medium ${m.valueClass ?? "text-[var(--text)]"}`}>{m.value}</p>
            <p className="num mt-0.5 text-xs text-[var(--dim)]">{m.sub}</p>
          </div>
        ))}
      </div>

      {days.length >= 2 ? (
        <div className="mt-6 border-t border-[var(--border)] pt-4">
          <FlowBars
            values={days.map((d) => d.v)}
            titles={days.map((d) => `${d.date} 合计 ${signed1(d.v)} 亿`)}
            heightClass="h-16"
            highlightLast
          />
          <div className="num mt-1.5 flex justify-between text-xs text-[var(--dim)]">
            <span>近 {days.length} 日每日合计流入 · {days[0]?.date ?? ""}</span>
            <span>{days[days.length - 1]?.date ?? ""}（高亮）</span>
          </div>
        </div>
      ) : null}

      <div className="mt-5 flex flex-col gap-3 border-t border-[var(--border)] pt-4">
        {data.mains.map((m) => {
          const p = m.progress;
          if (!p || !m.latest) return null;
          return (
            <div key={m.code} className="flex items-center gap-3">
              <span className="w-28 shrink-0 truncate text-sm text-[var(--text)]">
                {m.shortName} <span className="num text-xs text-[var(--dim)]">{m.code}</span>
              </span>
              <ProgressBar value={p.progressPct} />
              <span className="num w-44 shrink-0 text-right text-sm text-[var(--dim)]">
                <span className="text-[var(--text)]">{num(p.progressPct, 1)}%</span> · 距 {p.targetScaleYi.toFixed(0)} 亿还差 {num(p.remainingYi, 0)} 亿
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* ---------- intraday estimate strip (live day, not final) ---------- */

function IntradayStrip({ intraday, funds }: { intraday: Intraday; funds: AnyFund[] }) {
  const nameOf = (code: string) => funds.find((f) => f.code === code)?.shortName ?? code;
  const captured = new Date(intraday.capturedAt);
  const timeStr = Number.isNaN(captured.getTime())
    ? "—"
    : captured.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const basisDate = intraday.funds[0]?.basisDate ?? null;
  return (
    <section
      className="rounded-[var(--radius)] border border-dashed p-5 sm:p-6"
      style={{ borderColor: "var(--est)", background: "var(--est-soft)" }}
      aria-label="今日盘中估算"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          className="rounded-full px-2.5 py-0.5 text-xs font-medium text-white"
          style={{ background: "var(--est)" }}
        >
          盘中估算
        </span>
        <p className="text-sm text-[var(--text)]">
          {dateLabel(intraday.tradeDate)} · 截至 {timeStr} 的最新价 · 每小时更新
        </p>
        <p className="num ml-auto text-sm text-[var(--dim)]">
          {intraday.funds.length} 只估算规模合计 <span className="text-base text-[var(--text)]">{num(intraday.totalEstScaleYi, 0)} 亿</span>
          {" "}· 按规模加权涨跌 <span className={tone(intraday.weightedPriceChangePct)}>{pct(intraday.weightedPriceChangePct)}</span>
          {intraday.totalTurnoverYi != null ? (
            <>
              {" "}· 累计成交 <span className="text-base text-[var(--text)]">{num(intraday.totalTurnoverYi, 0)} 亿</span>
              {intraday.totalAvgTurnover5Yi != null ? (
                <span>（近5日日均 {num(intraday.totalAvgTurnover5Yi, 0)} 亿）</span>
              ) : null}
            </>
          ) : null}
        </p>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
        {intraday.funds.map((f) => (
          <div key={f.code}>
            <p className="truncate text-xs text-[var(--dim)]">
              {nameOf(f.code)} <span className="num">{f.code}</span>
            </p>
            <p className="num mt-0.5 text-base text-[var(--text)]">
              {num(f.price, 3)} <span className={`text-sm ${tone(f.priceChangePct)}`}>{pct(f.priceChangePct)}</span>
            </p>
            <p className="num text-xs text-[var(--dim)]">估算规模 {num(f.estScaleYi, 0)} 亿</p>
            {f.turnoverYi != null ? (
              <p className="num text-xs text-[var(--dim)]">
                成交 {num(f.turnoverYi, 1)} 亿
                {f.avgTurnover5Yi != null ? <span> · 近5日均 {num(f.avgTurnover5Yi, 1)} 亿</span> : null}
              </p>
            ) : null}
          </div>
        ))}
      </div>
      <p className="mt-4 text-xs leading-5 text-[var(--dim)]">
        今日份额尚未定版：估算规模 = 最近定版份额{basisDate ? `（${basisDate}）` : ""} × 当前价，只反映价格涨跌，不含今日申购赎回，因此不计入上方结论、趋势统计与每日小结。成交额是盘中累计的真实成交金额，与近 5 个定版交易日的日均全天成交额对照可看放量程度；它不是流入，今晚定版数据写入后，本条自动被定版值替换。
      </p>
    </section>
  );
}

/* ---------- per-fund trend chart (inside expanded rows) ---------- */

function FundTrendChart({
  fund,
  estPoint,
}: {
  fund: AnyFund;
  estPoint?: { date: string; scaleYi: number } | null;
}) {
  const finals = fund.trend.filter((p) => p.scaleYi != null);
  if (finals.length < 2) {
    return <p className="py-6 text-center text-sm text-[var(--dim)]">记录还太少，积累两个以上交易日后显示趋势图。</p>;
  }
  const color = FUND_COLORS[fund.code] ?? "#0c8a6d";
  type Row = TrendPoint & { estScaleYi: number | null };
  const data: Row[] = finals.map((p, i) => ({
    ...p,
    estScaleYi: estPoint && i === finals.length - 1 ? p.scaleYi : null,
  }));
  if (estPoint) {
    const last = finals[finals.length - 1]!;
    data.push({
      date: estPoint.date,
      sharesYi: last.sharesYi,
      price: null,
      scaleYi: null,
      dayChangeSharesYi: null,
      dayInflowYi: null,
      dayIntensityPct: null,
      estScaleYi: estPoint.scaleYi,
    });
  }
  return (
    <div>
      <ResponsiveContainer width="100%" height={180}>
        <ComposedChart data={data} margin={{ top: 6, right: 4, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--chart-grid)" strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="date" tickFormatter={shortDate} tick={{ fontSize: 11, fill: "var(--dim)" }} tickLine={false} axisLine={false} minTickGap={28} />
          <YAxis
            yAxisId="scale"
            orientation="left"
            domain={["auto", "auto"]}
            tick={{ fontSize: 11, fill: "var(--dim)" }}
            tickLine={false}
            axisLine={false}
            width={52}
            tickFormatter={(v: number) => `${Math.round(v)}`}
          />
          <YAxis yAxisId="flow" orientation="right" hide domain={["auto", "auto"]} />
          <Tooltip
            contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
            labelFormatter={(d: string) => `日期 ${d}`}
            formatter={(value: number, name: string) =>
              name === "估算规模" || name === "盘中估算规模"
                ? [`${num(value)} 亿元`, name]
                : [`${signed(value)} 亿元`, name]
            }
          />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          <Bar yAxisId="flow" dataKey="dayInflowYi" name="单日估算流入" maxBarSize={14}>
            {data.map((p) => (
              <Cell key={p.date} fill={(p.dayInflowYi ?? 0) >= 0 ? "var(--accent)" : "var(--neg)"} fillOpacity={0.55} />
            ))}
          </Bar>
          <Line yAxisId="scale" type="monotone" dataKey="scaleYi" name="估算规模" stroke={color} strokeWidth={2} dot={false} connectNulls />
          {estPoint ? (
            <Line
              yAxisId="scale"
              type="monotone"
              dataKey="estScaleYi"
              name="盘中估算规模"
              stroke={color}
              strokeWidth={2}
              strokeDasharray="5 4"
              strokeOpacity={0.55}
              dot={false}
              connectNulls
            />
          ) : null}
        </ComposedChart>
      </ResponsiveContainer>
      <p className="mt-1 text-xs text-[var(--dim)]">
        线：估算规模（亿元）；柱：单日估算流入，绿入红出。规模轴自动缩放，涨幅看下方统计。
        {estPoint ? "虚线为今日盘中估算（份额未定版，不计入统计）。" : ""}
      </p>
    </div>
  );
}

/* ---------- multi-window stats (inside expanded rows) ---------- */

function StatsTable({ fund }: { fund: AnyFund }) {
  const w = fund.stats.windows.filter((x) => x.baseDate != null);
  if (w.length === 0) return null;
  return (
    <div>
      <div className="overflow-x-auto">
        <table className="num w-full min-w-[520px] text-sm">
          <thead>
            <tr className="text-left text-xs text-[var(--dim)]">
              <th className="py-2 pr-3 font-normal">区间</th>
              <th className="py-2 pr-3 text-right font-normal">份额变化（亿份）</th>
              <th className="py-2 pr-3 text-right font-normal">规模变化（亿元）</th>
              <th className="py-2 pr-3 text-right font-normal">价格涨幅</th>
              <th className="py-2 text-right font-normal">估算净流入（亿元）</th>
            </tr>
          </thead>
          <tbody>
            {w.map((x) => (
              <tr key={x.key} className="border-t border-[var(--border)]">
                <td className="py-2 pr-3 whitespace-nowrap text-[var(--text)]">
                  {x.label}
                  {x.baseDate ? <span className="ml-1.5 text-xs text-[var(--dim)]">自 {x.baseDate}</span> : null}
                </td>
                <td className={`py-2 pr-3 text-right ${tone(x.sharesChangeYi)}`}>
                  {signed(x.sharesChangeYi)}
                  {x.sharesChangePct != null ? <span className="ml-1 text-xs">({pct(x.sharesChangePct)})</span> : null}
                </td>
                <td className={`py-2 pr-3 text-right ${tone(x.scaleChangeYi)}`}>
                  {signed(x.scaleChangeYi)}
                  {x.scaleChangePct != null ? <span className="ml-1 text-xs">({pct(x.scaleChangePct)})</span> : null}
                </td>
                <td className={`py-2 pr-3 text-right ${tone(x.priceChangePct)}`}>{pct(x.priceChangePct)}</td>
                <td className={`py-2 text-right font-medium ${tone(x.estInflowYi)}`}>{signed(x.estInflowYi)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="num mt-2 text-xs text-[var(--dim)]">
        共 {fund.stats.recordDays} 条记录
        {fund.stats.streakDays !== 0 ? <> · 连续{fund.stats.streakDays > 0 ? "流入" : "流出"} {Math.abs(fund.stats.streakDays)} 条</> : null}
        {fund.stats.maxInflow ? <> · 单日最大流入 {signed(fund.stats.maxInflow.yi)} 亿（{fund.stats.maxInflow.date}）</> : null}
        {fund.stats.maxOutflow ? <> · 最大流出 {signed(fund.stats.maxOutflow.yi)} 亿（{fund.stats.maxOutflow.date}）</> : null}
      </p>
      <p className="num mt-1.5 text-xs leading-5 text-[var(--dim)]">
        当日流入强度{" "}
        <span className={tone(fund.stats.latestIntensityPct)}>
          {fund.stats.latestIntensityPct == null ? "—" : `${signed(fund.stats.latestIntensityPct)}%`}
        </span>
        （当日流入占自身规模）
        {" · "}流入加速度{" "}
        {fund.stats.accelDiffYi == null ? (
          <>样本不足（需 10 个有流入数据的交易日）</>
        ) : (
          <>
            近5日日均 <span className={tone(fund.stats.accelRecentAvgYi)}>{signed(fund.stats.accelRecentAvgYi)} 亿</span>
            {" vs "}此前5日日均 <span className={tone(fund.stats.accelPrevAvgYi)}>{signed(fund.stats.accelPrevAvgYi)} 亿</span>
            {"，差 "}<span className={tone(fund.stats.accelDiffYi)}>{signed(fund.stats.accelDiffYi)} 亿</span>
          </>
        )}
        {" · "}折溢价率{" "}
        {fund.premiumPct == null ? "暂不可用（无可靠净值源）" : pct(fund.premiumPct)}
      </p>
    </div>
  );
}

function HistoryTable({ fund }: { fund: MainFund }) {
  return (
    <div className="overflow-x-auto">
      <table className="num w-full min-w-[480px] text-sm">
        <thead>
          <tr className="text-left text-xs text-[var(--dim)]">
            <th className="py-2 pr-4 font-normal">日期</th>
            <th className="py-2 pr-4 text-right font-normal">份额（亿份）</th>
            <th className="py-2 pr-4 text-right font-normal">份额变化</th>
            <th className="py-2 pr-4 text-right font-normal">估算净流入（亿元）</th>
            <th className="py-2 text-right font-normal">估算规模（亿元）</th>
          </tr>
        </thead>
        <tbody>
          {fund.history.map((h) => (
            <tr key={h.date} className="border-t border-[var(--border)]">
              <td className="py-2 pr-4 text-[var(--dim)]">{h.date}</td>
              <td className="py-2 pr-4 text-right text-[var(--text)]">{num(h.sharesYi)}</td>
              <td className={`py-2 pr-4 text-right ${tone(h.dayChangeSharesYi)}`}>{signed(h.dayChangeSharesYi)}</td>
              <td className={`py-2 pr-4 text-right ${tone(h.estNetInflowYi)}`}>{signed(h.estNetInflowYi)}</td>
              <td className="py-2 text-right text-[var(--text)]">{num(h.scaleYi)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---------- leaderboard: all 8 funds ranked by today's inflow ---------- */

function Leaderboard({
  funds,
  selectedDate,
  isLatest,
  intraday,
}: {
  funds: AnyFund[];
  selectedDate: string | null;
  isLatest: boolean;
  intraday: Intraday | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<"inflow" | "intensity">("inflow");

  const ranked = useMemo(() => {
    const keyOf = (f: AnyFund) =>
      sortBy === "intensity" ? f.stats.latestIntensityPct : (win(f, "d1")?.estInflowYi ?? null);
    return [...funds]
      .map((f) => ({ f, today: win(f, "d1")?.estInflowYi ?? null, intensity: f.stats.latestIntensityPct }))
      .sort((a, b) => (keyOf(b.f) ?? -Infinity) - (keyOf(a.f) ?? -Infinity));
  }, [funds, sortBy]);

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-lg font-medium text-[var(--text)]">{isLatest ? "今日流入榜" : `${dateLabel(selectedDate)}流入榜`}</h2>
        <p className="text-xs text-[var(--dim)]">点一行看趋势与多维统计</p>
        <div className="ml-auto flex gap-1.5" role="group" aria-label="排行榜排序方式">
          {(
            [
              { key: "inflow", label: "按流入额" },
              { key: "intensity", label: "按流入强度" },
            ] as const
          ).map((o) => (
            <button
              key={o.key}
              type="button"
              onClick={() => setSortBy(o.key)}
              aria-pressed={sortBy === o.key}
              className={`rounded-full px-2.5 py-1 text-xs ${sortBy === o.key ? "bg-[var(--accent)] text-white" : "border border-[var(--border)] text-[var(--dim)]"}`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
        <div className="num hidden items-center gap-3 border-b border-[var(--border)] px-4 py-2 text-xs text-[var(--dim)] sm:flex sm:px-5">
          <span className="w-6 shrink-0">名次</span>
          <span className="min-w-0 flex-1">基金</span>
          <span className="hidden w-[110px] shrink-0 md:block">近20条每日流入</span>
          <span className="w-[104px] shrink-0 text-right">当日流入（亿）</span>
          <span className="hidden w-[84px] shrink-0 text-right md:block">强度（占规模）</span>
          <span className="hidden w-[92px] shrink-0 text-right lg:block">规模（亿）</span>
          <span className="hidden w-[92px] shrink-0 text-right lg:block">近5条（亿）</span>
          <span className="hidden w-[76px] shrink-0 text-right xl:block">连续方向</span>
          <span className="w-10 shrink-0" />
        </div>
        <div className="divide-y divide-[var(--border)]">
          {ranked.map(({ f, today, intensity }, i) => {
            const isOpen = open === f.code;
            const spark = f.trend.slice(-20).map((p) => p.dayInflowYi);
            const isMain = "progress" in f;
            return (
              <div key={f.code}>
                <button
                  type="button"
                  onClick={() => setOpen(isOpen ? null : f.code)}
                  aria-expanded={isOpen}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left sm:px-5"
                >
                  <span className={`num w-6 shrink-0 text-base ${i < 3 ? "font-medium text-[var(--text)]" : "text-[var(--dim)]"}`}>{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: FUND_COLORS[f.code] }} />
                      <span className="truncate text-sm text-[var(--text)]">{f.shortName}</span>
                      {isMain ? (
                        <span className="shrink-0 rounded-full border border-[var(--border)] px-1.5 py-px text-[11px] text-[var(--dim)]">主监控</span>
                      ) : null}
                    </span>
                    <span className="num mt-0.5 block text-xs text-[var(--dim)]">
                      {f.code} · 规模 {num(f.latest?.scaleYi, 0)} 亿
                      <span className="sm:hidden"> · 近5条 {signed1(win(f, "d5")?.estInflowYi)} 亿</span>
                      <span className="md:hidden"> · 强度 {intensity == null ? "—" : `${signed(intensity)}%`}</span>
                    </span>
                  </span>
                  <span className="hidden w-[110px] shrink-0 md:block">
                    <FlowBars values={spark} heightClass="h-7" />
                  </span>
                  <span className={`num w-[104px] shrink-0 text-right text-lg font-medium ${tone(today)}`}>{signed1(today)}</span>
                  <span className={`num hidden w-[84px] shrink-0 text-right text-sm md:block ${tone(intensity)}`}>
                    {intensity == null ? "—" : `${signed(intensity)}%`}
                  </span>
                  <span className="num hidden w-[92px] shrink-0 text-right text-sm text-[var(--text)] lg:block">{num(f.latest?.scaleYi, 0)}</span>
                  <span className={`num hidden w-[92px] shrink-0 text-right text-sm lg:block ${tone(win(f, "d5")?.estInflowYi)}`}>
                    {signed1(win(f, "d5")?.estInflowYi)}
                  </span>
                  <span className={`num hidden w-[76px] shrink-0 text-right text-sm xl:block ${tone(f.stats.streakDays)}`}>
                    {f.stats.streakDays === 0 ? "—" : `${f.stats.streakDays > 0 ? "流入" : "流出"} ${Math.abs(f.stats.streakDays)} 条`}
                  </span>
                  <span className="w-10 shrink-0 text-right text-xs text-[var(--dim)]">{isOpen ? "收起" : "详情"}</span>
                </button>
                {isOpen ? (
                  <div className="border-t border-[var(--border)] bg-[var(--surface-2)] px-4 py-4 sm:px-5">
                    <div className="grid gap-6 xl:grid-cols-2">
                      <FundTrendChart
                        fund={f}
                        estPoint={(() => {
                          const e = intraday?.funds.find((x) => x.code === f.code);
                          return intraday && e?.estScaleYi != null
                            ? { date: intraday.tradeDate, scaleYi: e.estScaleYi }
                            : null;
                        })()}
                      />
                      <StatsTable fund={f} />
                    </div>
                    {isMain ? (
                      <div className="mt-5 border-t border-[var(--border)] pt-4">
                        <p className="mb-2 text-sm text-[var(--text)]">逐日明细 · 最近 {Math.min(20, (f as MainFund).history.length)} 条</p>
                        <HistoryTable fund={f as MainFund} />
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">主监控两只的首条记录为 2026-11-19 锚点（无价格），其余基金自开始逐日记录起；华泰柏瑞中证A500（563360）自 2026-11-27 起纳入记录，此前无数据。流入强度 = 当日估算流入 ÷ 当日规模，小基金进同样的钱强度更高。</p>
    </section>
  );
}

/* ---------- cross-fund trend comparison ---------- */

type MetricKey = "scaleYi" | "sharesYi" | "priceIdx" | "dayInflowYi";
const METRICS: { key: MetricKey; label: string; unit: string }[] = [
  { key: "scaleYi", label: "估算规模", unit: "亿元" },
  { key: "sharesYi", label: "份额", unit: "亿份" },
  { key: "priceIdx", label: "价格指数（首条有价记录=100）", unit: "" },
  { key: "dayInflowYi", label: "单日估算流入", unit: "亿元" },
];

function CompareChart({ funds, intraday }: { funds: AnyFund[]; intraday: Intraday | null }) {
  const [metric, setMetric] = useState<MetricKey>("scaleYi");
  const [active, setActive] = useState<string[]>(["510300", "510310"]);
  const metricDef = METRICS.find((m) => m.key === metric)!;

  const { data, present, estCodes } = useMemo(() => {
    const byDate = new Map<string, Record<string, number | string | null>>();
    const presentCodes: string[] = [];
    const estPresent: string[] = [];
    for (const f of funds) {
      if (!active.includes(f.code)) continue;
      const firstPriced = f.trend.find((p) => p.price != null);
      let has = false;
      for (const p of f.trend) {
        let v: number | null = null;
        if (metric === "priceIdx") {
          v = p.price != null && firstPriced?.price ? Math.round((p.price / firstPriced.price) * 10000) / 100 : null;
        } else {
          v = p[metric];
        }
        if (v == null) continue;
        has = true;
        const row = byDate.get(p.date) ?? { date: p.date };
        row[f.code] = v;
        byDate.set(p.date, row);
      }
      if (has) presentCodes.push(f.code);
      // Dashed intraday extension (scale metric only): anchor the estimate
      // series on the fund's last final point so the dashed segment starts
      // exactly where the solid line ends.
      if (metric === "scaleYi" && intraday) {
        const est = intraday.funds.find((x) => x.code === f.code);
        const finals = f.trend.filter((p) => p.scaleYi != null);
        const last = finals[finals.length - 1];
        if (est?.estScaleYi != null && last?.scaleYi != null) {
          const key = `${f.code}__est`;
          const anchorRow = byDate.get(last.date) ?? { date: last.date };
          anchorRow[key] = last.scaleYi;
          byDate.set(last.date, anchorRow);
          const estRow = byDate.get(intraday.tradeDate) ?? { date: intraday.tradeDate };
          estRow[key] = est.estScaleYi;
          byDate.set(intraday.tradeDate, estRow);
          estPresent.push(f.code);
        }
      }
    }
    return {
      data: [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))),
      present: presentCodes,
      estCodes: estPresent,
    };
  }, [funds, active, metric, intraday]);

  const toggle = (code: string) =>
    setActive((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]));

  return (
    <section className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-7">
      <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-lg font-medium text-[var(--text)]">趋势对比</h2>
        <p className="text-xs text-[var(--dim)]">点基金名增减曲线；价格指数只比涨幅，不比绝对价</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {METRICS.map((m) => (
          <button
            key={m.key}
            type="button"
            onClick={() => setMetric(m.key)}
            aria-pressed={metric === m.key}
            className={`rounded-full px-3 py-1.5 text-sm ${metric === m.key ? "bg-[var(--accent)] text-white" : "border border-[var(--border)] text-[var(--dim)]"}`}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {funds.map((f) => {
          const on = active.includes(f.code);
          return (
            <button
              key={f.code}
              type="button"
              onClick={() => toggle(f.code)}
              aria-pressed={on}
              className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ${on ? "border text-[var(--text)]" : "border border-transparent text-[var(--dim)] opacity-60"}`}
              style={on ? { borderColor: FUND_COLORS[f.code] } : undefined}
            >
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: FUND_COLORS[f.code] }} />
              {f.shortName} {f.code}
            </button>
          );
        })}
      </div>
      {data.length >= 2 && present.length > 0 ? (
        <div className="mt-4">
          <ResponsiveContainer width="100%" height={300}>
            <LineChart data={data} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="var(--chart-grid)" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="date" tickFormatter={shortDate} tick={{ fontSize: 11, fill: "var(--dim)" }} tickLine={false} axisLine={false} minTickGap={28} />
              <YAxis domain={["auto", "auto"]} tick={{ fontSize: 11, fill: "var(--dim)" }} tickLine={false} axisLine={false} width={56} />
              <Tooltip
                contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                labelFormatter={(d: string) => `日期 ${d}`}
                formatter={(value: number, name: string) => [`${metric === "dayInflowYi" ? signed(value) : num(value)} ${metricDef.unit}`, name]}
              />
              <Legend wrapperStyle={{ fontSize: 12 }} formatter={(v: string) => funds.find((f) => f.code === v)?.shortName ?? v} />
              {present.map((code) => (
                <Line key={code} type="monotone" dataKey={code} name={code} stroke={FUND_COLORS[code]} strokeWidth={2} dot={false} connectNulls />
              ))}
              {estCodes.map((code) => (
                <Line
                  key={`${code}__est`}
                  type="monotone"
                  dataKey={`${code}__est`}
                  name={`${funds.find((f) => f.code === code)?.shortName ?? code} 盘中估算`}
                  stroke={FUND_COLORS[code]}
                  strokeWidth={2}
                  strokeDasharray="5 4"
                  strokeOpacity={0.55}
                  dot={false}
                  connectNulls
                  legendType="none"
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
          <p className="mt-1 text-xs text-[var(--dim)]">
            {metric === "priceIdx"
              ? "指数化后只比较累计涨幅：110 表示较各自首条有价记录上涨 10%。"
              : metric === "dayInflowYi"
                ? "每条线是该基金当日份额变化 × 当日价格的估算流入，正入负出。"
                : "纵轴按所选基金的数据范围自动缩放，绝对水平看上方排行榜。"}
            {estCodes.length > 0 ? " 虚线为今日盘中估算（份额未定版）。" : ""}
          </p>
        </div>
      ) : (
        <p className="py-10 text-center text-sm text-[var(--dim)]">请至少选一只基金，且需要两条以上记录才能画趋势。</p>
      )}
    </section>
  );
}

/* ---------- daily summaries: headline rows, body on expand ---------- */

function SummaryChips({ s }: { s: Summary }) {
  return (
    <div className="num flex flex-wrap gap-x-5 gap-y-1 text-sm">
      <span className="text-[var(--dim)]">合计流入 <span className={`font-medium ${tone(s.totalInflowYi)}`}>{signed(s.totalInflowYi)} 亿</span></span>
      <span className="text-[var(--dim)]">主监控合计 <span className={`font-medium ${tone(s.mainsInflowYi)}`}>{signed(s.mainsInflowYi)} 亿</span></span>
      <span className="text-[var(--dim)]">合计规模 <span className="text-[var(--text)]">{num(s.totalScaleYi)} 亿</span></span>
      <span className="text-[var(--dim)]">流入 {s.inflowCount ?? "—"} 只 · 流出 {s.outflowCount ?? "—"} 只</span>
      {s.topName ? <span className="text-[var(--dim)]">流入最多 <span className="text-[var(--text)]">{s.topName} {signed(s.topInflowYi)} 亿</span></span> : null}
    </div>
  );
}

function SummaryRow({
  s,
  isOpen,
  isSelected,
  onToggle,
  onJump,
}: {
  s: Summary;
  isOpen: boolean;
  isSelected: boolean;
  onToggle: () => void;
  onJump: (date: string) => void;
}) {
  return (
    <div className={isSelected ? "bg-[var(--accent-soft)]" : undefined}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="flex w-full items-baseline gap-3 px-5 py-3.5 text-left sm:px-6"
      >
        <span className="num shrink-0 text-sm text-[var(--dim)]">{s.date}</span>
        <span className="min-w-0 flex-1 truncate text-sm text-[var(--text)]">{s.headline}</span>
        <span className={`num hidden shrink-0 text-sm sm:block ${tone(s.totalInflowYi)}`}>{signed(s.totalInflowYi)} 亿</span>
        <span className="shrink-0 text-xs text-[var(--dim)]">{isOpen ? "收起" : "展开"}</span>
      </button>
      {isOpen ? (
        <div className="px-5 pb-5 sm:px-6">
          <p className="max-w-3xl text-sm leading-7 text-[var(--text)]">{s.body}</p>
          <div className="mt-3">
            <SummaryChips s={s} />
          </div>
          {!isSelected ? (
            <button
              type="button"
              onClick={() => onJump(s.date)}
              className="mt-3 text-sm text-[var(--accent)]"
            >
              查看这一天整页数据
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* One folded month of older summaries; entries load on first expand. */
function ArchiveMonth({
  info,
  recentDates,
  selectedDate,
  onJump,
}: {
  info: SummaryArchiveMonth;
  recentDates: Set<string>;
  selectedDate: string | null;
  onJump: (date: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [openDate, setOpenDate] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["summariesByMonth", info.month],
    queryFn: () => api.getSummariesByMonth({ month: info.month }),
    enabled: open,
  });
  const items = (q.data?.summaries ?? []).filter((s) => !recentDates.has(s.date));
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-baseline gap-3 px-5 py-3.5 text-left sm:px-6"
      >
        <span className="shrink-0 text-sm font-medium text-[var(--text)]">{monthLabel(info.month)}</span>
        <span className="num shrink-0 text-sm text-[var(--dim)]">{info.days} 天</span>
        <span className="min-w-0 flex-1" />
        <span className="num shrink-0 text-sm text-[var(--dim)]">
          合计 <span className={tone(info.totalInflowYi)}>{signed(info.totalInflowYi)} 亿</span>
        </span>
        <span className="shrink-0 text-xs text-[var(--dim)]">{open ? "收起" : "展开"}</span>
      </button>
      {open ? (
        q.isPending ? (
          <p className="px-5 pb-4 text-sm text-[var(--dim)] sm:px-6">加载中…</p>
        ) : q.isError ? (
          <div className="px-5 pb-4 sm:px-6">
            <span className="text-sm text-[var(--dim)]">这个月的归档加载失败。</span>
            <button type="button" onClick={() => q.refetch()} className="ml-2 text-sm text-[var(--accent)]">
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="px-5 pb-4 text-sm text-[var(--dim)] sm:px-6">这个月的小结都在上面的近期列表里。</p>
        ) : (
          <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
            {items.map((s) => (
              <SummaryRow
                key={s.date}
                s={s}
                isOpen={openDate === s.date}
                isSelected={s.date === selectedDate}
                onToggle={() => setOpenDate(openDate === s.date ? null : s.date)}
                onJump={onJump}
              />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}

function SummaryHistory({
  summaries,
  archive,
  selectedDate,
  onJump,
}: {
  summaries: Summary[];
  archive: SummaryArchiveMonth[];
  selectedDate: string | null;
  onJump: (date: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(selectedDate);
  const [seenSelected, setSeenSelected] = useState<string | null>(selectedDate);
  if (selectedDate !== seenSelected) {
    setSeenSelected(selectedDate);
    setOpen(selectedDate);
  }
  if (summaries.length === 0 && archive.length === 0) return null;
  const recentDates = new Set(summaries.map((s) => s.date));
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-lg font-medium text-[var(--text)]">每日小结</h2>
        <p className="text-xs text-[var(--dim)]">每次刷新自动生成并保存 · 点日期展开全文 · 更早的按月归档</p>
      </div>
      {summaries.length > 0 ? (
        <div className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          {summaries.map((s) => (
            <SummaryRow
              key={s.date}
              s={s}
              isOpen={open === s.date}
              isSelected={s.date === selectedDate}
              onToggle={() => setOpen(open === s.date ? null : s.date)}
              onJump={onJump}
            />
          ))}
        </div>
      ) : null}
      {archive.length > 0 ? (
        <div className="mt-3 flex flex-col gap-2">
          {archive.map((m) => (
            <ArchiveMonth key={m.month} info={m} recentDates={recentDates} selectedDate={selectedDate} onJump={onJump} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

/* ---------- more dimensions: structure / dip-buying / acceleration / premium ---------- */

function AnalyticsSection({
  analytics,
  funds,
  selectedDate,
  isLatest,
}: {
  analytics: Analytics;
  funds: AnyFund[];
  selectedDate: string | null;
  isLatest: boolean;
}) {
  const st = analytics.structure;
  const dip = analytics.dipBuy;
  const chartDays = analytics.flowDays.filter((d) => d.hs300ChangePct != null);
  const accelFunds = [...funds].sort(
    (a, b) => (b.stats.accelDiffYi ?? -Infinity) - (a.stats.accelDiffYi ?? -Infinity),
  );
  const anyAccel = accelFunds.some((f) => f.stats.accelDiffYi != null);

  return (
    <section className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-7">
      <div className="mb-5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-lg font-medium text-[var(--text)]">更多维度</h2>
        <p className="text-xs text-[var(--dim)]">
          {isLatest ? "当日" : dateLabel(selectedDate)}结构 · 越跌越买 · 流入加速度 · 折溢价
        </p>
      </div>

      <div className="grid gap-8 lg:grid-cols-2">
        <div>
          <h3 className="text-sm font-medium text-[var(--text)]">大小盘结构 · {isLatest ? "当日" : dateLabel(selectedDate)}</h3>
          {st.largeInflowYi != null || st.smallInflowYi != null ? (
            <>
              <div className="num mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm">
                <span className="text-[var(--dim)]">
                  大盘类 <span className={`text-base font-medium ${tone(st.largeInflowYi)}`}>{signed1(st.largeInflowYi)} 亿</span>
                </span>
                <span className="text-[var(--dim)]">
                  中小盘类 <span className={`text-base font-medium ${tone(st.smallInflowYi)}`}>{signed1(st.smallInflowYi)} 亿</span>
                </span>
                {st.largeSharePct != null ? (
                  <span className="text-[var(--dim)]">大盘占 {num(st.largeSharePct, 0)}%</span>
                ) : null}
              </div>
              {st.largeSharePct != null ? (
                <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-[var(--track)]" role="img" aria-label={`大盘类占 ${num(st.largeSharePct, 0)}%`}>
                  <div className="h-full bg-[var(--accent)]" style={{ width: `${Math.min(100, Math.max(0, st.largeSharePct))}%` }} />
                </div>
              ) : null}
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                大盘类 = 沪深300四只 + 上证50 + 中证A500；中小盘类 = 中证500 + 中证1000 + 科创50。占比按两类金额的绝对值计。
              </p>
            </>
          ) : (
            <p className="mt-3 text-sm text-[var(--dim)]">当日暂无可比流入，结构待下一条记录后计算。</p>
          )}

          <h3 className="mt-8 text-sm font-medium text-[var(--text)]">折溢价率</h3>
          <p className="mt-2 max-w-md text-sm leading-6 text-[var(--dim)]">{analytics.premiumNote}</p>
        </div>

        <div>
          <h3 className="text-sm font-medium text-[var(--text)]">越跌越买 · 合计流入 vs 沪深300涨跌</h3>
          {dip.sampleDays >= 2 ? (
            <>
              <p className="num mt-2 text-sm leading-6 text-[var(--dim)]">
                样本 {dip.sampleDays} 天：指数下跌的 {dip.downDays} 天日均流入{" "}
                <span className={tone(dip.downAvgInflowYi)}>{signed1(dip.downAvgInflowYi)} 亿</span>
                ；上涨的 {dip.upDays} 天日均{" "}
                <span className={tone(dip.upAvgInflowYi)}>{signed1(dip.upAvgInflowYi)} 亿</span>
                {dip.sampleDays < 10 ? "（样本积累中，结论仅供参考）" : ""}
              </p>
              <div className="mt-2">
                <ResponsiveContainer width="100%" height={190}>
                  <ComposedChart data={chartDays} margin={{ top: 6, right: 0, bottom: 0, left: 0 }}>
                    <CartesianGrid stroke="var(--chart-grid)" strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="date" tickFormatter={shortDate} tick={{ fontSize: 11, fill: "var(--dim)" }} tickLine={false} axisLine={false} minTickGap={28} />
                    <YAxis yAxisId="flow" orientation="left" tick={{ fontSize: 11, fill: "var(--dim)" }} tickLine={false} axisLine={false} width={46} />
                    <YAxis yAxisId="idx" orientation="right" tick={{ fontSize: 11, fill: "var(--dim)" }} tickLine={false} axisLine={false} width={44} tickFormatter={(v: number) => `${v}%`} />
                    <Tooltip
                      contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                      labelFormatter={(d: string) => `日期 ${d}`}
                      formatter={(value: number, name: string) =>
                        name === "沪深300涨跌" ? [`${signed(value)}%`, name] : [`${signed(value)} 亿元`, name]
                      }
                    />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    <Bar yAxisId="flow" dataKey="totalInflowYi" name="合计估算流入" maxBarSize={14}>
                      {chartDays.map((d) => (
                        <Cell key={d.date} fill={(d.totalInflowYi ?? 0) >= 0 ? "var(--accent)" : "var(--neg)"} fillOpacity={0.55} />
                      ))}
                    </Bar>
                    <Line yAxisId="idx" type="monotone" dataKey="hs300ChangePct" name="沪深300涨跌" stroke="#3a6ea5" strokeWidth={2} dot={false} connectNulls />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">指数涨跌来自沪深300收盘价（腾讯K线）；柱为当日 {funds.length} 只合计估算流入。</p>
            </>
          ) : (
            <p className="mt-3 text-sm text-[var(--dim)]">样本不足：指数涨跌与流入能对上的交易日还太少，积累后再看这个对照。</p>
          )}
        </div>
      </div>

      <div className="mt-8 border-t border-[var(--border)] pt-5">
        <h3 className="text-sm font-medium text-[var(--text)]">流入加速度 · 近5日日均 vs 此前5日日均</h3>
        {anyAccel ? (
          <div className="mt-3 grid gap-x-8 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {accelFunds.map((f) => (
              <div key={f.code} className="num flex items-baseline justify-between gap-3 text-sm">
                <span className="truncate text-[var(--dim)]">
                  {f.shortName} <span className="text-xs">{f.code}</span>
                </span>
                {f.stats.accelDiffYi == null ? (
                  <span className="text-[var(--dim)]">样本不足</span>
                ) : (
                  <span>
                    <span className={tone(f.stats.accelRecentAvgYi)}>{signed1(f.stats.accelRecentAvgYi)}</span>
                    <span className="text-[var(--dim)]"> vs </span>
                    <span className={tone(f.stats.accelPrevAvgYi)}>{signed1(f.stats.accelPrevAvgYi)}</span>
                    <span className="text-[var(--dim)]"> · 差 </span>
                    <span className={`font-medium ${tone(f.stats.accelDiffYi)}`}>{signed1(f.stats.accelDiffYi)} 亿</span>
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-sm text-[var(--dim)]">样本不足：每只基金需要 10 个有流入数据的交易日才能算加速度，记录积累中。</p>
        )}
      </div>
    </section>
  );
}

/* ---------- weekly reports ---------- */

function WeeklyRow({
  w,
  isOpen,
  onToggle,
}: {
  w: Weekly;
  isOpen: boolean;
  onToggle: () => void;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="flex w-full items-baseline gap-3 px-5 py-3.5 text-left sm:px-6"
      >
        <span className="num shrink-0 text-sm text-[var(--dim)]">{w.weekStart} 起一周</span>
        <span className="min-w-0 flex-1 truncate text-sm text-[var(--text)]">{w.headline}</span>
        <span className={`num hidden shrink-0 text-sm sm:block ${tone(w.totalInflowYi)}`}>{signed(w.totalInflowYi)} 亿</span>
        <span className="shrink-0 text-xs text-[var(--dim)]">{isOpen ? "收起" : "展开"}</span>
      </button>
      {isOpen ? (
        <div className="px-5 pb-5 sm:px-6">
          <p className="max-w-3xl text-sm leading-7 text-[var(--text)]">{w.body}</p>
          <div className="num mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <span className="text-[var(--dim)]">本周合计 <span className={`font-medium ${tone(w.totalInflowYi)}`}>{signed(w.totalInflowYi)} 亿</span></span>
            <span className="text-[var(--dim)]">交易日 {w.tradingDays ?? "—"} 天</span>
            {w.bestDate ? (
              <span className="text-[var(--dim)]">最大流入日 <span className="text-[var(--text)]">{w.bestDate} {signed(w.bestInflowYi)} 亿</span></span>
            ) : null}
            {w.topName ? (
              <span className="text-[var(--dim)]">主力基金 <span className="text-[var(--text)]">{w.topName} {signed(w.topInflowYi)} 亿</span></span>
            ) : null}
            <span className="text-[var(--dim)]">
              大盘 {signed(w.largeInflowYi)} 亿 · 中小盘 {signed(w.smallInflowYi)} 亿
              {w.largeSharePct != null ? <> · 大盘占 {num(w.largeSharePct, 0)}%</> : null}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* One folded year of older weekly reports; entries load on first expand. */
function ArchiveYear({
  info,
  recentStarts,
  selectedDate,
}: {
  info: WeeklyArchiveYear;
  recentStarts: Set<string>;
  selectedDate: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [openWeek, setOpenWeek] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["weeklyByYear", info.year],
    queryFn: () => api.getWeeklyByYear({ year: info.year }),
    enabled: open,
  });
  const items = (q.data?.weekly ?? []).filter(
    (w) => !recentStarts.has(w.weekStart) && (selectedDate == null || w.weekStart <= selectedDate),
  );
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full items-baseline gap-3 px-5 py-3.5 text-left sm:px-6"
      >
        <span className="shrink-0 text-sm font-medium text-[var(--text)]">{info.year}年</span>
        <span className="num shrink-0 text-sm text-[var(--dim)]">{info.weeks} 周</span>
        <span className="min-w-0 flex-1" />
        <span className="num shrink-0 text-sm text-[var(--dim)]">
          合计 <span className={tone(info.totalInflowYi)}>{signed(info.totalInflowYi)} 亿</span>
        </span>
        <span className="shrink-0 text-xs text-[var(--dim)]">{open ? "收起" : "展开"}</span>
      </button>
      {open ? (
        q.isPending ? (
          <p className="px-5 pb-4 text-sm text-[var(--dim)] sm:px-6">加载中…</p>
        ) : q.isError ? (
          <div className="px-5 pb-4 sm:px-6">
            <span className="text-sm text-[var(--dim)]">这一年的归档加载失败。</span>
            <button type="button" onClick={() => q.refetch()} className="ml-2 text-sm text-[var(--accent)]">
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="px-5 pb-4 text-sm text-[var(--dim)] sm:px-6">这一年的周报都在上面的近期列表里。</p>
        ) : (
          <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
            {items.map((w) => (
              <WeeklyRow
                key={w.weekStart}
                w={w}
                isOpen={openWeek === w.weekStart}
                onToggle={() => setOpenWeek(openWeek === w.weekStart ? null : w.weekStart)}
              />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}

function WeeklyHistory({
  weekly,
  archive,
  selectedDate,
}: {
  weekly: Weekly[];
  archive: WeeklyArchiveYear[];
  selectedDate: string | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  if (weekly.length === 0 && archive.length === 0) return null;
  const recentStarts = new Set(weekly.map((w) => w.weekStart));
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-lg font-medium text-[var(--text)]">周报</h2>
        <p className="text-xs text-[var(--dim)]">每周自动汇总并留存 · 本周随每日刷新更新，点一行展开 · 更早的按年归档</p>
      </div>
      {weekly.length > 0 ? (
        <div className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          {weekly.map((w) => (
            <WeeklyRow
              key={w.weekStart}
              w={w}
              isOpen={open === w.weekStart}
              onToggle={() => setOpen(open === w.weekStart ? null : w.weekStart)}
            />
          ))}
        </div>
      ) : null}
      {archive.length > 0 ? (
        <div className="mt-3 flex flex-col gap-2">
          {archive.map((y) => (
            <ArchiveYear key={y.year} info={y} recentStarts={recentStarts} selectedDate={selectedDate} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

/* ---------- page ---------- */

export function App() {
  const queryClient = useQueryClient();
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const dashboard = useQuery({
    queryKey: ["dashboard", selectedDate ?? "latest"],
    queryFn: () => api.getDashboard(selectedDate ? { date: selectedDate } : {}),
  });

  const refresh = useMutation({
    mutationFn: async () => await api.refreshData({}),
    onSuccess: (r) => {
      setRefreshNote(r.ok ? r.message : `抓取失败：${r.message}`);
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e) => {
      setRefreshNote(`刷新失败：${e instanceof Error ? e.message : String(e)}`);
    },
  });

  const data = dashboard.data;
  const allFunds: AnyFund[] = data ? [...data.mains, ...data.sides] : [];

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-7xl px-4 pb-16 sm:px-6">
        <header className="pt-8 pb-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-2xl font-medium text-[var(--text)]">国家队ETF资金监控</h1>
            <button
              type="button"
              onClick={() => refresh.mutate()}
              disabled={refresh.isPending}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)] disabled:opacity-50"
            >
              {refresh.isPending ? "刷新中…" : "手动刷新"}
            </button>
          </div>
          <p className="mt-2 text-sm text-[var(--dim)]">看宽基 ETF 每天的份额与规模变化，判断大资金是在进场还是离场。</p>
          <p className="num mt-2 text-xs text-[var(--dim)]">
            数据日期 {data?.latestTradeDate ?? "—"} · 最后抓取 {fmtTime(data?.lastFetchAt ?? null)} · 来源 {data?.sourceName ?? "腾讯行情 qt.gtimg.cn（总股本口径）"}
            {data && !data.isLatest ? <> · 正在查看 {data.selectedDate}</> : null}
          </p>
          {refreshNote ? <p className="mt-1 text-xs text-[var(--dim)]">{refreshNote}</p> : null}
          {data && data.lastFetchOk === false ? (
            <p className="mt-1 text-xs text-[var(--neg)]">
              最近一次抓取失败：{data.lastFetchMessage ?? "未知原因"}。下方为最近一次成功保存的数据，未冒充为最新。
            </p>
          ) : null}
        </header>

        {dashboard.isPending ? (
          <p className="py-16 text-center text-sm text-[var(--dim)]">加载中…</p>
        ) : dashboard.isError ? (
          <div className="py-16 text-center">
            <p className="text-sm text-[var(--dim)]">数据暂不可用，加载失败。</p>
            <button
              type="button"
              onClick={() => dashboard.refetch()}
              className="mt-4 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm text-[var(--text)]"
            >
              重试
            </button>
          </div>
        ) : data ? (
          <div className="flex flex-col gap-8">
            {data.dataStatus === "unavailable" ? (
              <section className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-8 text-center">
                <p className="text-base text-[var(--text)]">数据暂不可用</p>
                <p className="mt-2 text-sm text-[var(--dim)]">行情源暂时抓不到数据，请稍后点「手动刷新」重试。</p>
              </section>
            ) : (
              <>
                <VerdictHero data={data} onSelectDate={setSelectedDate} />
                {data.intraday ? <IntradayStrip intraday={data.intraday} funds={allFunds} /> : null}
                <Leaderboard funds={allFunds} selectedDate={data.selectedDate} isLatest={data.isLatest} intraday={data.intraday} />
                <CompareChart funds={allFunds} intraday={data.intraday} />
                <AnalyticsSection analytics={data.analytics} funds={allFunds} selectedDate={data.selectedDate} isLatest={data.isLatest} />
                <SummaryHistory summaries={data.summaries} archive={data.summaryArchive} selectedDate={data.selectedDate} onJump={setSelectedDate} />
                <WeeklyHistory weekly={data.weekly} archive={data.weeklyArchive} selectedDate={data.selectedDate} />
              </>
            )}

            <footer className="border-t border-[var(--border)] pt-6 text-sm leading-7 text-[var(--dim)]">
              <p>流入为份额变化 × 价格的估算，买方身份无法从份额确认，需等基金定期报告核对。下一次确认窗口：2026 年四季报（2027 年 1 月披露）。</p>
              <details className="mt-3">
                <summary className="cursor-pointer text-sm text-[var(--text)]">口径与方法说明</summary>
                <div className="mt-2 max-w-3xl">
                  <p>
                    中央汇金的实际持仓只在基金季报、半年报和年报中披露，日常能拿到的只有基金总份额与规模——它们是每日可得的代理指标。大资金申购会推高份额，但申购方也可能是险资、机构或散户，身份要等定期报告核对。季报会列出持有份额 ≥20% 的单一投资者——若汇金重新出现在名单里，说明这一轮买入确有国家队参与；若仍不在名单内，则本轮份额增长主要来自其他资金。
                  </p>
                  <p className="mt-2">
                    口径：规模为估算值（总份额 × 最新价）；估算净流入 = 份额变化 × 价格；多窗口统计按已保存的记录条数计（近5条即最近 5 条记录之间的变化），累计自每只基金的首条记录起。每日小结与周报均由已存数据自动生成并保存。数据来源：{data.sourceName}。
                  </p>
                  <p className="mt-2">
                    新增维度口径：流入强度 = 当日估算流入 ÷ 当日规模；流入加速度 = 最近 5 个有流入数据的交易日日均流入减去此前 5 日日均，不足 10 日显示样本不足；大小盘结构按大盘类（沪深300四只、上证50、中证A500）与中小盘类（中证500、中证1000、科创50）拆分；越跌越买对照的指数涨跌来自沪深300收盘价（腾讯K线，与快照同源回补）。折溢价率需要基金净值或 IOPV：本环境可直连的净值源均不可达，故明确标注暂不可用，不做估算替代。华泰柏瑞中证A500（563360）自 2026-11-27 起纳入监控，无目标进度。
                  </p>
                </div>
              </details>
            </footer>
          </div>
        ) : null}
      </main>
    </div>
  );
}
