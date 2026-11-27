# Data Plan

## Context provenance
- `510300 在 2026-11-19 的份额为 515.41 亿份、510310 同日为 273.55 亿份` (verbatim build request acceptance anchors; used as the server-side progress baselines and as the only two seeded history rows — user-supplied facts, not invented data)
- `510300 最新估算规模应在 2200 亿元上下（价格约4.02时）` (verbatim build request; used as a validation check on the chosen source — Tencent returned price 4.023 and market cap 2236.27亿, consistent)
- `510300：份额 515 亿份（11月19日），近20个交易日增加了188亿份` / `510310：份额 274 亿份、规模1114亿` (parent conversation assistant analysis, grounded in the user's linked Eastmoney pages; consistent with the live probe below)
- User preference from standing context: desktop-first, clean layout, short lines, generous whitespace, minimal bold — drives the design brief.

## Tested sources
### 腾讯行情 qt.gtimg.cn (PRIMARY — verified live)
**Used by**: refreshData (server-side fetch in action)
**Test command**: probe-ctx fetch of `https://qt.gtimg.cn/q=sh510300,sh510310,sh510050,sh510330,sz159919,sh510500,sh512100,sh588000` (GBK-encoded `v_<code>="..."` lines, fields split by `~`)
**Sample output** (2026-11-23 close, field indices verified programmatically: shares×price ≈ field-44 market cap within 2%):
- 510300: price(idx3)=4.023, datetime(idx30)=20261123161448, 总市值(idx44)=2236.27亿, 总股本(idx72)=55587187700 → 555.87亿份 (≥ anchor 515.41 ✓, growing ✓)
- 510310: price=3.910, 总股本=28900544000 → 289.01亿份 (≥ anchor 273.55 ✓), 市值 1130.01亿
- 159919: price=4.203, 总股本=21567816676 → 215.68亿份, 市值 906.50亿
- All 8 codes returned 88 fields with the same layout.
**Processing**: shares = idx72 / 1e8 (亿份, 2dp); price = idx3; data date = idx30 first 8 chars (YYYYMMDD → YYYY-MM-DD, Asia/Shanghai trading day); 估算规模 = shares × price, cross-checked against idx44; fund names hard-coded from the brief (GBK names not parsed). Response decoded as GBK but only numeric fields are used.

### 东方财富 push2 (brief-suggested — REJECTED, unreachable)
**Test command**: curl and probe-ctx fetch of `https://push2.eastmoney.com/api/qt/stock/get?secid=1.510300&fields=f43,f84,f85,f116` (also push2his kline, 82.push2 subdomain)
**Sample output**: `502 Bad Gateway` (nginx) on push2; ECONNRESET on push2his/82.push2 — three attempts, two paths. The brief explicitly allows choosing another verified source (`可用数据源自行验证选择`), and Tencent passes every acceptance anchor, so push2 is dropped.

### 交易所官方 (checked, not needed)
**Test command**: probe-ctx fetch of SSE commonQuery (sqlId COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L, fundCode=510300) and SZSE ShowReport JSON (CATALOGID=1000_01, keyword 159919)
**Sample output**: SSE returned an empty result set; SZSE keyword query returned 0 rows. Neither beats the uniform Tencent feed covering all 8 funds, so not used.

## 2026-11-27 优化（趋势 / 每日小结 / 多维统计）
- 用户原话：不要记一下就结束，每个的趋势也要记一下；每天对当天情况做个小结让我能回看；累计涨幅也要看，多维度统计；用 skill 优化样式（impeccable 的 Operate 模式 + craft-floor：表格数字对齐、层级、克制配色）。
- 趋势：快照保留期从 60 提高到 90 条/只；每只基金返回完整趋势序列（日期/份额/价格/规模/单日份额变化/单日估算流入），前端用 Recharts 画「规模线 + 单日流入柱」单基金图与 8 只可切换指标（规模/份额/价格指数/单日流入）的对比图。价格指数 = 价格 / 该基金首条有价记录价格 × 100，只比涨幅。
- 每日小结：新增 `daily_summaries` 表（迁移 0003），每次 refresh 后由 `ensureSummaries` 按已存快照确定性生成（无模型文本）：标题（按合计流入量级与广度）、正文（合计/主监控/沪深300四只/最大流入流出/≥10亿异动只数）、合计规模与流入、流入流出只数、最大流入基金。缺失日期自动补写，最新日期每次重算（盘中抓取会更新）；getDashboard 在数据为当天但小结为空时也会补写，覆盖迁移前的历史日期。前端展示最近 30 条，可展开回看。
- 多维统计：每只基金按窗口（今日/近5条/近10条/近20条/自首条记录）算份额变化及%、规模变化及%、价格涨幅%、估算净流入（窗口内逐日估算之和）；另有连续流入/流出条数、记录内单日最大流入/流出、记录天数。总览层：8 只合计规模、沪深300四只与主监控规模、今日合计/主监控/沪深300流入、今日广度、累计/近5/近20估算流入、合计规模近20条涨幅、已积累天数。窗口按「记录条数」而非自然日，页面口径说明中已注明。
- 锚点注意：510300/510310 的 2026-11-19 锚点行无价格，故这两只的价格涨幅窗口在基期无价时显示 —，「自首条记录」的价格涨幅不成立时以首条有价记录的价格指数在对比图中呈现，表格中注明。

## 2026-11-27 UI 改版（结论先行）
- 用户原话：UI 感觉不太行、字太多抓不到重点，要求跨领域思考找最优解。
- 方案（纯前端改版，服务端与数据口径不变）：借天气预报的「结论先行」（今日判定词 大幅/明显/小幅净买入/卖出 + 巨号合计流入 + 近14日每日合计流入柱状条）、排行榜的「排名列表」（8 只按今日估算流入排序成「今日流入榜」，每行带近20条每日流入迷你柱，点行展开趋势图/多维统计/逐日明细）、健康 App 的「核心指标压缩」（原 6 格总览压成结论面板内 3 个指标：主监控今日、累计流入、合计规模；两只主监控目标进度压成面板底部两条进度行）。
- 删除：独立的今日小结大段正文面板（正文收进每日小结列表展开）、主监控大卡片、全部基金多维统计大表（内容并入排行榜展开区）、页脚长方法说明（收进「口径与方法说明」折叠区，页脚只留一行提醒）。趋势对比图保留。

## 2026-11-27 日期锁定与回看
- 用户原话：数据每晚才更新，顶部按自然日算「今日」会显示 0；要求默认锁定最近一个有数据的交易日、大字标清数据日期（如「11月26日 · 收盘定版」）、没数据的日子绝不显示 0；面板旁加状态小字「今日数据今晚约 18:30 更新后自动替换」；加上一天/下一天切换，切换时整页（结论面板、流入榜、每日小结）跟随所选日期，「下一天」到最新有数据日置灰。
- 实现：`getDashboard` 新增可选参数 `date`（YYYY-MM-DD，仅接受已存快照中存在的日期，否则回退到最新）。服务端 `loadDashboard(ctx, asOf)` 先算出全部有数据日期，`selectedDate` 默认为最新日期；每只基金的快照序列按 `date <= selectedDate` 切片后再算总览/多窗口统计/趋势/目标进度/逐日明细，因此整页即所选日收盘时的口径。响应新增 `selectedDate`、`availableDates`（新→旧）、`isLatest`。不传 date 时保留原有过期自动抓取逻辑；传 date 时只读已存数据不触发抓取。
- 前端：结论面板顶部大字日期 + 「收盘定版」（回看时加「历史回看」标），下方状态小字与上一天/下一天按钮（边界置灰）+「回到最新」；流入榜标题与列名改「当日」口径；每日小结高亮并自动展开所选日期，展开区可一键跳到该日整页数据；趋势对比图因序列已按所选日截断而自动跟随。锚点日（2026-11-19，无可比流入）大数字显示「—」而非 0。

## 2026-11-27 定版门槛（趋势/统计不得把没数据的日子当 0）
- 用户原话：下面的趋势也有类似问题，今天的数据没出来就认为今天是 0 了，这个不应该出现。
- 实证根因：2026-11-27 09:11（开盘前）的一次抓取中，腾讯行情已按自然日返回 2026-11-27 的日期，但总股本仍是 11-26 收盘口径，8 只份额与昨日完全相同 → 当日变化被算成 0.0 并写入快照；此后顶部面板、每只基金趋势图、对比图、迷你走势、多维统计（「今日」窗口、连续方向、单日最大流入/流出）、近14日合计柱与每日小结全部把 11-27 当成真实的「基本持平」日。问题不在前端画法，在快照写入时机。
- 修复（服务端 `isFinalAt` 定版门槛，写入与读取双侧）：某交易日的数据仅在「抓取时刻已晚于该交易日」或「抓取时刻为该交易日 15:05（Asia/Shanghai，收盘后）及以后」时才算定版。`refreshData` 只写入定版报价，未定版时返回说明文案且不落库；`loadSeries` 读取时排除未定版行（无价格的用户锚点行除外），因此趋势横轴、窗口统计、排行榜、对比图与小结一律止于最近一个有真实数据的交易日，「今日」口径与顶部面板一致。今晚 18:30 定时刷新会以定版数据 upsert 覆盖当日行，被排除的行自动转正。
- 已被污染的存量：2026-11-27 的盘中行与对应小结在生产库中会被读取侧过滤隐藏，今晚定版刷新后自动以真实数字重算，无需手工删库。

## 2026-11-27 盘中估算（交易日每小时）
- 用户原话：当天能不能每一小时抓一下动态的，这样当天的也不至于没数据。
- 实现要求（简报）：盘中份额未定版，盘中数据单独存、单独标：用最新价格和最近一个定版份额估算盘中规模与价格涨跌；页面明确标「盘中估算」，与定版数据视觉区分（虚线/浅色）；绝不混入正式趋势统计、累计流入和每日小结；收盘定版写入后盘中估算点自动被定版值替换；非交易时段和非交易日不抓。
- 存储：新表 `intraday_points`（迁移 0004），每只基金每个交易日一行（小时级 upsert 覆盖）：最新价、昨收（腾讯行情 idx 4）、估算规模 = 最近定版份额 × 最新价、基准份额及其日期、抓取时刻。与 `etf_snapshots` 完全分离，`loadSeries` 不读它，因此趋势/窗口统计/累计/小结口径不变。
- 抓取：新动作 `refreshIntraday`，仅在 09:25–15:35（Asia/Shanghai）窗口内执行，且要求行情自身日期（idx 30）等于当天——周末/节假日行情日期停留在上一收盘日，自动跳过；若当天定版快照已存在也跳过。定时：每小时一条静默 cron（space_action）调用该动作，窗口外运行即跳过；另有每日 18:30 定版刷新接管收盘数据。`getDashboard` 在交易时段内打开页面时，若当天估算缺失或超过约 50 分钟未更新，会顺带抓一次，保证页面打开即有当日动态。
- 展示：`getDashboard` 响应新增 `intraday`（仅当查看最新日且该交易日尚无定版快照时非空；定版写入后自动变 null，即「被定版值替换」）。前端：结论面板下方一条虚线边框浅色「盘中估算」条（每只最新价、较昨收涨跌、估算规模，8 只合计与按规模加权涨跌，注明口径与不计入统计）；排行榜展开的单基金趋势图与趋势对比图（规模指标）用同色虚线浅色把估算点从最后定版点延伸出来，并在图注标明。

## 2026-11-27 七个新维度（用户「全部都上」）
- 流入强度：服务端 dayPoints 计算 dayIntensityPct = 当日估算流入 ÷ 当日规模 ×100，随趋势点下发；每只基金 stats.latestIntensityPct 为最新日强度。前端排行榜新增「强度（占规模）」列与「按流入额 / 按流入强度」排序切换，展开层统计区显示当日强度。
- 越跌越买：新表 `index_daily`（迁移 0005）存沪深300（000300）收盘与涨跌%。数据源：腾讯K线 `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh000300,day,,,70,`（2026-11-27 实测可用，返回 ["日期","开","收","高","低","量"] 数组，覆盖 2026-11-13 起，含全部已存快照日期）；refreshData 每次回补最近 70 日，仅写入已定版日期（同 isFinalAt 门槛，K线最后一行是当日盘中行，未定版跳过），涨跌%由相邻收盘价算出。analytics.flowDays 给逐日「合计流入 + 大盘/中小盘拆分 + 沪深300涨跌」，dipBuy 给跌日/涨日的日均流入对照与样本数；样本 <2 天前端显示样本不足，不用 0 冒充。
- 大小盘结构：分组口径——大盘类 = 沪深300四只（510300/510310/510330/159919）+ 上证50（510050）+ 中证A500（563360）；中小盘类 = 中证500（510500）+ 中证1000（512100）+ 科创50（588000）。aggregateDay 新增 largeInflowYi/smallInflowYi，每日小结正文加结构句；analytics.structure 给所选日拆分与按绝对值计的大盘占比。
- 折溢价率：**不可用，如实标注**。实测失败的净值源：天天基金估值接口 fundgz.1234567.com.cn/js/<code>.js 返回东方财富 404 页（510300/563360/588000 均然）；腾讯基金实时估值 web.ifzq.gtimg.cn/fund/newfund/fundSsgz/getSsgzV2 返回 code 11「Call to undefined method」；qt.gtimg.cn/q=jj510300 返回空；东方财富 push2 此前已证不可达。服务端 premiumPct 恒为 null，analytics.premiumAvailable=false 并附 premiumNote 说明，前端在展开层与「更多维度」区明确标注暂不可用，绝不估算。
- 流入加速度：fundStats 新增 accelRecentAvgYi/accelPrevAvgYi/accelDiffYi——最近 5 个有流入数据的交易日日均 vs 此前 5 日日均，不足 10 个流入值时全为 null，前端显示「样本不足」。
- 扩围：FUNDS 新增 563360 华泰柏瑞中证A500ETF（上交所，qq=sh563360）。2026-11-27 实测腾讯行情：88 字段同构，idx72 总股本 379.25 亿份、idx44 市值 395.94 亿、价 1.044。作为普通旁证对象（sides），不设 PROGRESS_CFG、不进 MAIN_CODES；自首次定版刷新起积累历史，此前日期在聚合时自动跳过（aggregateDay 按日期查不到即不计）。页面所有「8 只」文案改为按 mains+sides 动态只数。
- 周报：新表 `weekly_summaries`（迁移 0005），按周一至周日分组，refreshData 后由 ensureWeeklySummaries 确定性生成（缺失周补写、最新周每次重算）：本周合计流入、最大流入日、主力基金（全周流入合计最大的基金）、大小盘合计与大盘占比（绝对值口径）。getDashboard 在周报为空时也会补写；响应 weekly 返回最近 12 条（按所选日期过滤未来周），前端在每日小结下方以可展开列表回看。

## 2026-11-27 周报落库修复（正式库持久化）
- 问题：周报生成逻辑（`ensureWeeklySummaries`）此前只在构建沙箱里被运行过，正式库 `weekly_summaries` 为 0 条；前端 `WeeklyHistory` 在 weekly 为空时整段不渲染，发布后周报区会是空的，不符合「每周自动生成并留存可回看」。
- 修复：新增动作 `backfillWeeklySummaries`——只按已存定版快照重算每日小结与周报并 upsert 落库（缺失周补写、最新周重算），不依赖行情抓取，幂等可重跑。发布时以 `post_submit_action` 对正式库执行一次，把已生成的本周周报（2026-11-23 起，合计 +633.86 亿，数字来自修复简报，沙箱同口径复算一致）真正写入正式库，并以动作返回值核对落库条数。
- 持续性：每日 18:30 的定时刷新 `etf-natl-team-daily-refresh` 是 space_action，直接作用于已发布工件的正式库，其 `refreshData` 每次都调用 `ensureWeeklySummaries`，所以之后每周的周报同样写入正式库；`getDashboard` 在 weekly 为空时也会补写兜底。周报行是派生数据（由快照确定性重算），重跑不会覆盖任何用户编辑。

## 2026-11-27 成交额数据（盘中异动判断的数据支持）
- 用户原话：盘中只报异动、不报流入（分层方案已确认）；本轮只做数据支持——盘中与定版都记录成交额，getDashboard 给出盘中累计成交额与近 5 个定版交易日日均全天成交额（每只 + 9 只合计），页面只在盘中估算条附带展示，不进顶部结论面板；份额口径不变，盘中不产生任何份额/流入数字。异动提醒本身（阈值、定时检查、通知）不在本工件内，由外部监控任务读 getDashboard 判断。
- 字段实证（2026-11-27 11:20 盘中实测 sh510300 原始行情）：idx 35 = `3.986/4686804/1861468212`（价/成交量（手）/成交额（元）），第三段 1,861,468,212 元 = 186.15 亿元；与 idx 37 = 186147（万元）、idx 57 = 186146.8212（万元）互证一致；成交量 4,686,804 手 × 均价 ≈ 18.6 亿元亦吻合。服务端优先取 idx 35 第三段 ÷1e8，缺失时回退 idx 37 ÷1e4，均保留 2 位小数（亿元）。
- 存储：迁移 0006 给 `etf_snapshots` 与 `intraday_points` 各加可空列 `turnover_yi`。refreshData 定版写入时存全天成交额；refreshIntraday 每小时覆盖存当日累计成交额。锚点行与上线前历史行为 null（无成交额），不回填、不估算。
- 口径：`avgTurnover` 取每只基金最近最多 5 条带成交额的定版快照求均值，响应里同时给 `turnoverSampleDays` 标明实际覆盖天数（上线初期 <5 属正常，攒满 5 个定版日后即为真·近5日均）。合计口径 = 9 只各自盘中累计之和 vs 9 只各自日均之和。成交额只出现在 intraday 响应块与盘中估算条，不进 overview、趋势点、统计与小结。

## 2026-11-27 收盘后假 0 修复（份额定版门槛 v2）
- 用户原话：收盘后「今日流入榜」全部变成 0 了（截图 16:31，全 9 只当日流入 0.0 / 强度 0.00%）。
- 实证根因（证据包隔离库 + 实时探针）：旧门槛假设「15:05 后抓到的当日行情即定版」，但腾讯行情的总股本（idx72）收盘后并不立即更新——价格/成交额收盘即定版，份额要等交易所晚间发布后才更新，且两所不同步。证据：生产库 2026-11-27 行于 16:29:48 写入，价格是真收盘价（510300 4.162），但 9 只份额与 11-26 逐只精确相同；16:33 实时探针复测仍相同。更早的 2026-11-25 行（21:12 写入）同样中招一半：深交所 159919 已是真实 11-25 份额（−2.82 亿份），7 只上交所基金却仍精确等于 11-24——上交所份额发布时间晚于 21:12。此前各日真实行均在次日 08:45–08:50 或当晚 23:57 写入。
- 修复（服务端，写入与读取双侧）：份额定版 = 时间下限（当日 15:05 后或次日抓取）＋「批次已发布」数据信号——按（日期 × 交易所）分组，该所至少一只基金份额与上一条定版记录不同，才认为该批次已更新；全所逐只精确未变即视为仍是上一日口径，不写入（refreshData）、不读取（loadSeries）。写入侧另加无缺日要求（基线必须是该日上一交易日，否则陈旧份额属于缺失日而非上一记录日，同样会被误读）。无基线的整批首行（如 159919 在首个记录日）无法伪造 0，按时间下限放行。沪深300指数日线仍用纯时间门槛（收盘价收盘即定版）。
- 存量修复：读取侧门槛直接隐藏生产库中 2026-11-27 的假行与 2026-11-25 的 7 只上交所假行（及其假小结），无需删库；11-25 上交所真实份额已无从追回，该所基金 11-26 的变化按与 11-24 对比呈现（两日合并口径），11-25 合计 −11.68 亿（深交所真实行）不变。今晚份额发布后（或明早行情仍显示 11-27 日期时）任一次刷新会以真实份额 upsert 覆盖假行并重算当日小结与周报。
- 验证（沙箱复刻生产库实测）：getDashboard 最新定版日回到 2026-11-26（当日合计 +456.83 亿），累计流入恢复 +633.86 亿，11-27 以盘中估算条呈现（收盘价 +5.13% 等、合计成交额 633.95 亿）；16:41 实时调用 refresh 路径正确拒写并记录「已收盘，但份额尚未发布」。
- 页面文案同步：结论面板状态小字由「今晚约 18:30 更新」改为「今日份额今晚发布后自动替换（收盘价已定版，份额以交易所晚间发布为准）」——18:30 定时刷新仍会尝试，但能否写入取决于份额是否已发布，不再承诺具体时刻。提示主代理：外部 20:26 定版核对与 18:30 定时刷新都可能早于上交所份额发布，届时页面/API 给出的是「尚未发布」而非定版数字，属预期行为。

## 2026-11-27 小结/周报分层归档（近期列表 + 按月/按年归档，不用数字页码）
- 用户原话：每日小结有没有考虑后续分页；确认方案「近期列表 + 按月归档」。
- 每日小结：`getDashboard` 的 summaries 由最近 30 条改为最近 14 条（近期列表，行为不变：可展开正文、点小结跳该日整页）；响应新增 `summaryArchive` 月份索引——对第 15 条起的小结按 YYYY-MM 分组，给出该月归档天数与归档条目 totalInflowYi 合计（仅统计非空值，全空为 null）。新动作 `getSummariesByMonth({month})` 按月返回该月全部已存小结（与 dashboard 相同的定版过滤：日期必须存在于定版快照序列），前端展开折叠条时才拉取，并过滤掉已在近期列表中的日期避免重复。没有更早数据时 summaryArchive 为空，前端不渲染归档区。
- 周报同理：weekly 保持最近 12 条；响应新增 `weeklyArchive` 年份索引（年份、归档周数、归档合计流入，按 dashboard 相同的 selectedDate 过滤口径）；新动作 `getWeeklyByYear({year})` 返回该年全部已存周报，前端展开时拉取并过滤近期列表已有及晚于所选日期的周。
- 数据完整性：归档只读已存的 daily_summaries / weekly_summaries 表，不生成、不补写、不截断；缺失月份/年份不出现在索引中。

## Long-term data behavior
- **Refresh policy**: refreshData fetches all 8 funds from qt.gtimg.cn and upserts one snapshot per (fund, trade date); getDashboard serves stored snapshots and, when the newest snapshot is not from today (Asia/Shanghai), triggers the same fetch path so the page self-heals on open. A daily silent cron (18:30 Asia/Shanghai, after close) calls refreshData to keep history accumulating even when the page is not opened. Manual refresh button calls refreshData.
- **Growth**: snapshots table keyed by (code, date); prune to the latest 60 trading days per fund. Seeded once with the two brief-supplied anchor rows (510300/510310 on 2026-11-19, shares only from the brief, price/scale left null and rendered as —) so day-change and progress have a real baseline from day one; no other rows are fabricated — the 20-day history table fills in as real snapshots accumulate.
- **Ordering**: history newest-first; dashboard reads latest snapshot per fund plus previous ones for 昨日/近5日 changes.
- **Time semantics**: data date is the exchange trading date from the quote timestamp (Asia/Shanghai); fetched_at stored as an instant and rendered viewer-local. If a fetch fails or returns stale weekend data, the stored snapshot keeps its own date — never relabeled as today; total fetch failure with no stored data renders 「数据暂不可用」.

## Rejected approaches
- **Tried**: Eastmoney push2 f84/f85 as primary source. **Why rejected**: 502/ECONNRESET from the artifact's server egress on every attempt; Tencent qt.gtimg.cn returns the same quantities (total shares, price, market cap) and matches all three acceptance anchors.
- **Tried**: SSE/SZSE official daily ETF files for history backfill. **Why rejected**: SSE query empty, SZSE keyword query empty; history instead accumulates from real daily snapshots plus the two user-supplied anchor rows.

Imagery not needed: a numeric monitoring dashboard; the brief asks for a clean text/table layout with no visual subjects.
