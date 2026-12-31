/* AMLR_25-C 策略核心（纯函数，无 DOM / 网络依赖，浏览器与 Node 通用）
 * 固定规则全部集中在 RULES，修改前请回看需求书第三、十二章。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AMLR = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const RULES = Object.freeze({
    W63: 63, W126: 126, MIN_BARS: 127,
    NORMAL_ENTRY_63_MAX: 0.05,      // 正常市场：63日收益率 ≤ 5% → TQQQ
    EXIT_126_MIN: 0.25,             // 持有TQQQ：126日收益率 ≥ 25% → QQQ
    SHOCK_ENTRY_126_MAX: -0.10,     // 外部冲击：126日收益率 ≤ -10% → TQQQ
    PROTECT_MONTHS: 9,              // 深层宏观保护固定9个月
    EVENT_WINDOW_MONTHS: 3,         // 外部事件初始归属窗口
    CPI_YOY: 4, CPI_ACCEL: 1,       // 单位：百分点
    DGS2_3M: 1, FED_6M: 0.75,
    HOME_YOY: 10, HOME_ACCEL: 2,
    STL_RISK: 0.5, STL_SEVERE: 1.0
  });

  /* ---------- 浮点容差比较（避免 105/100-1 = 0.05000000000000004 这类误判） ---------- */
  const EPS = 1e-9;
  const le = (a, b) => a <= b + EPS;
  const ge = (a, b) => a >= b - EPS;

  /* ---------- 日期工具（全部基于 YYYY-MM-DD 字符串，UTC 运算，无时区漂移） ---------- */
  const pd = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  const fd = t => new Date(t).toISOString().slice(0, 10);
  const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(pd(s)) && fd(pd(s)) === s;
  const addDays = (s, n) => fd(pd(s) + n * 864e5);
  function addMonths(s, n) {
    const [y, m, d] = s.split('-').map(Number);
    const t = y * 12 + (m - 1) + n;
    const ny = Math.floor(t / 12), nm = ((t % 12) + 12) % 12;
    const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
    return fd(Date.UTC(ny, nm, Math.min(d, last)));
  }
  const daysBetween = (a, b) => Math.round((pd(b) - pd(a)) / 864e5);
  const isWeekday = s => { const w = new Date(pd(s)).getUTCDay(); return w > 0 && w < 6; };
  function nextWeekday(s) { let d = addDays(s, 1); while (!isWeekday(d)) d = addDays(d, 1); return d; }
  function prevWeekday(s) { let d = addDays(s, -1); while (!isWeekday(d)) d = addDays(d, -1); return d; }
  function weekdaysBetween(a, b) { // (a, b] 内的工作日数
    let n = 0, d = a;
    while (d < b) { d = addDays(d, 1); if (isWeekday(d)) n++; }
    return n;
  }

  /* ---------- 美股节假日历（NYSE/Nasdaq 全天休市，2025–2028，来源 NYSE 官方日历） ----------
   * 覆盖范围外年份仅按周末判断；临近 2028 年底需更新此表。提前收盘日仍是交易日。 */
  const US_HOLIDAYS = new Set([
    '2025-01-01','2025-01-20','2025-02-17','2025-04-18','2025-05-26','2025-06-19','2025-07-04','2025-09-01','2025-11-27','2025-12-25',
    '2026-01-01','2026-01-19','2026-02-16','2026-04-03','2026-05-25','2026-06-19','2026-07-03','2026-09-07','2026-11-26','2026-12-25',
    '2027-01-01','2027-01-18','2027-02-15','2027-03-26','2027-05-31','2027-06-18','2027-07-05','2027-09-06','2027-11-25','2027-12-24',
    '2028-01-17','2028-02-21','2028-04-14','2028-05-29','2028-06-19','2028-07-04','2028-09-04','2028-11-23','2028-12-25'
  ]);
  const US_EARLY_CLOSES = new Set(['2025-07-03','2025-11-28','2025-12-24','2026-11-27','2026-12-24','2027-11-26','2028-07-03','2028-11-24']);
  const isHoliday = s => US_HOLIDAYS.has(s);
  const isTradingDay = s => isWeekday(s) && !isHoliday(s);
  function nextTradingDay(s) { let d = addDays(s, 1); while (!isTradingDay(d)) d = addDays(d, 1); return d; }
  function prevTradingDay(s) { let d = addDays(s, -1); while (!isTradingDay(d)) d = addDays(d, -1); return d; }
  function tradingDaysBetween(a, b) { // (a, b] 内的交易日数
    let n = 0, d = a;
    while (d < b) { d = addDays(d, 1); if (isTradingDay(d)) n++; }
    return n;
  }

  /* ---------- 美东时钟：用于判断“当日K线是否已收盘” ---------- */
  const CLOSE_MIN = 16 * 60 + 15; // 16:15 ET 之后才认为当日收盘数据完整
  function etClock(now) {
    const f = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
    const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
  }
  const closeThreshold = date => US_EARLY_CLOSES.has(date) ? 13 * 60 + 15 : CLOSE_MIN; // 提前收盘日13:00 ET收盘
  function expectedSession(now) { // 此刻理论上应已收盘的最近交易日（含节假日历）
    const c = etClock(now);
    return (isTradingDay(c.date) && c.minutes >= closeThreshold(c.date)) ? c.date : prevTradingDay(c.date);
  }
  function dropIncompleteBar(prices, now) { // 盘中/未收盘的当日K线不得参与计算
    const c = etClock(now);
    const out = prices.slice();
    let dropped = null;
    const last = out[out.length - 1];
    if (last && last.date === c.date && (!isTradingDay(c.date) || c.minutes < closeThreshold(c.date))) dropped = out.pop();
    return { prices: out, dropped };
  }

  /* ---------- 行情校验（需求书 4.3） ---------- */
  function validatePrices(raw, now) {
    const errors = [], warnings = [];
    if (!Array.isArray(raw) || !raw.length) return { ok: false, errors: ['无价格数据'], warnings, prices: [] };

    const rows = raw.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const badDate = rows.filter(r => !isDate(r.date)).length;
    if (badDate) errors.push(`存在 ${badDate} 条日期格式非法`);

    const dup = rows.length - new Set(rows.map(r => r.date)).size;
    if (dup) errors.push(`存在 ${dup} 个重复日期`);

    const good = rows.filter(r => isDate(r.date) && Number.isFinite(r.close) && r.close > 0).map(r => {
      // OHLC 仅供 K线展示：合法才保留，非法只丢弃展示字段，绝不影响收盘价校验与信号口径
      const o = Number(r.open), h = Number(r.high), l = Number(r.low);
      const okOhlc = [o, h, l].every(v => Number.isFinite(v) && v > 0) &&
        h >= Math.max(o, r.close) - 1e-9 && l <= Math.min(o, r.close) + 1e-9 && h >= l;
      return okOhlc ? { date: r.date, open: o, high: h, low: l, close: r.close } : { date: r.date, close: r.close };
    });
    const invalid = rows.length - good.length - badDate;
    if (invalid > 0) {
      const recentInvalid = rows.slice(-130).filter(r => !(Number.isFinite(r.close) && r.close > 0)).length;
      if (recentInvalid) errors.push(`最近130条中有 ${recentInvalid} 条收盘价缺失或非正数`);
      else warnings.push(`早期历史有 ${invalid} 条无效收盘价已忽略`);
    }

    const { prices, dropped } = dropIncompleteBar(good, now);
    if (dropped) warnings.push(`已剔除未收盘的当日K线(${dropped.date})`);

    if (prices.length < RULES.MIN_BARS) errors.push(`仅 ${prices.length} 个交易日，少于 ${RULES.MIN_BARS}`);

    // 缺口与异常跳变：最近300条严格（拒绝），更早的仅警告
    const strictFrom = Math.max(1, prices.length - 300);
    for (let i = 1; i < prices.length; i++) {
      const gap = daysBetween(prices[i - 1].date, prices[i].date);
      const ret = prices[i].close / prices[i - 1].close - 1;
      const strict = i >= strictFrom;
      if (gap > 7) (strict ? errors : warnings).push(`${prices[i - 1].date}→${prices[i].date} 缺口 ${gap} 天`);
      if (Math.abs(ret) > 0.20) (strict ? errors : warnings).push(`${prices[i].date} 单日变动 ${(ret * 100).toFixed(1)}%，疑似拆股/复权异常`);
    }

    let lag = null, expected = expectedSession(now);
    if (prices.length) {
      const latest = prices[prices.length - 1].date;
      lag = tradingDaysBetween(latest, expected);
      if (lag >= 3) errors.push(`最新K线 ${latest} 落后预期交易日 ${expected} 达 ${lag} 个交易日，视为过旧`);
      else if (lag === 2) warnings.push(`最新K线 ${latest} 落后 2 个交易日，可能为数据源滞后`);
      else if (lag === 1) warnings.push(`最新K线 ${latest} 落后 1 个交易日（数据源尚未更新）`);
    }
    return { ok: errors.length === 0, errors: errors.slice(0, 8), warnings: warnings.slice(0, 8), prices, lag, expected };
  }

  /* ---------- 收益率（64 / 127 个价格点） ---------- */
  function returns(prices) {
    const n = prices ? prices.length : 0;
    if (n < RULES.MIN_BARS) return null;
    const latest = prices[n - 1], b63 = prices[n - 1 - RULES.W63], b126 = prices[n - 1 - RULES.W126];
    return {
      latest, base63: b63, base126: b126,
      r63: latest.close / b63.close - 1,
      r126: latest.close / b126.close - 1
    };
  }

  /* ---------- BIAS 乖离率（日线辅助指标；不参与 RULES 信号逻辑，不作入场过滤） ----------
   * BIAS(N) = (最新收盘 - N日均线) / N日均线。N=30/60/126 交易日（半年≈126）。
   * 分层提示参考 2026-12-28 周线 BIAS 研究（周线 BIAS12≤-8% 开始加仓、≤-10% 进攻区）；
   * 日线 BIAS60 接近周线 12 周口径，但口径不同，提示仅供参考，不构成信号。 */
  function bias(prices, n) {
    if (!Array.isArray(prices) || !Number.isInteger(n) || n <= 0 || prices.length < n) return null;
    const win = prices.slice(-n);
    let sum = 0;
    for (const p of win) {
      if (!p || !Number.isFinite(p.close) || p.close <= 0) return null;
      sum += p.close;
    }
    const ma = sum / n, latest = win[win.length - 1];
    return { n, date: latest.date, close: latest.close, ma, value: latest.close / ma - 1 };
  }
  function biasAll(prices) {
    return { b30: bias(prices, 30), b60: bias(prices, 60), b126: bias(prices, 126) };
  }
  // 以 BIAS60 为准的区间提示（参考周线研究分层；日线口径，仅供参考）
  function biasHint(b60Value) {
    if (typeof b60Value !== 'number' || !Number.isFinite(b60Value)) return { zone: 'unavailable', text: 'BIAS 不可用（数据不足或未通过校验）' };
    if (b60Value <= -0.10) return { zone: 'attack', text: 'BIAS60 已到 -10% 以下：参考周线研究为进攻区，可考虑提高 TQQQ 仓位（辅助确认，不构成信号）' };
    if (b60Value <= -0.08) return { zone: 'add', text: 'BIAS60 在 -8%~-10%：参考周线研究为开始加仓区，可关注加仓机会（辅助确认，不构成信号）' };
    if (b60Value <= -0.05) return { zone: 'watch', text: 'BIAS60 在 -5%~-8%：负偏离加深中，未到研究中的加仓区' };
    if (b60Value < 0) return { zone: 'mild', text: 'BIAS60 轻微负偏离，未到研究中的加仓区' };
    return { zone: 'none', text: 'BIAS60 非负偏离，不在进攻区' };
  }
  /* 双向分层（2026-12-28 日线 BIAS 双向统计，QQQ 1999至今/TQQQ 2010后，独立事件口径）：
   * 负偏离深 → TQQQ 未来60日上涨概率抬升；正偏离极端 → QQQ 未来60/252日下跌概率抬升。
   * 正偏离中段多为动量延续，不看跌。仅提示，不构成信号、不作过滤。 */
  function biasZone(n, value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return { zone: 'unavailable', label: '不可用', text: '数据不足或未通过校验' };
    if (n === 30) {
      if (value <= -0.05) return { zone: 'up', label: '上涨概率高', text: 'BIAS30≤-5% 历史 TQQQ 未来60日均值+22.4%、上涨概率75.6%（78事件）' };
      if (value >= 0.08) return { zone: 'hot', label: '过热观察', text: 'BIAS30≥+8% 历史 QQQ 未来252日均值仅+2.6%、下跌概率44.3%（65事件），无明显下跌优势' };
      return { zone: 'neutral', label: '中性', text: 'BIAS30 未到历史双向极端区（≤-5% 上涨概率高 / ≥+8% 过热）' };
    }
    if (n === 60) {
      if (value <= -0.10) return { zone: 'up', label: '上涨概率高', text: 'BIAS60≤-10% 历史 TQQQ 未来60日均值+38.3%、上涨概率73.9%（23事件）；≤-12% 为+42.9%/87.5%（16事件）' };
      if (value <= -0.08) return { zone: 'add', label: '开始加仓区', text: 'BIAS60 -8%~-10% 参考周线研究为开始加仓区（周线BIAS12≤-8%）' };
      if (value >= 0.15) return { zone: 'down', label: '下跌风险高', text: 'BIAS60≥+15% 历史 QQQ 未来60日均值-2.6%/下跌概率63.6%、未来252日-25.4%/80.0%（22事件）' };
      if (value >= 0.12) return { zone: 'hot', label: '偏热', text: 'BIAS60 +12%~+15% 历史未来收益仍为正但走弱，≥+15% 才进入下跌风险高区' };
      return { zone: 'neutral', label: '中性', text: 'BIAS60 未到历史双向极端区（≤-10% 上涨概率高 / ≥+15% 下跌风险高）' };
    }
    if (n === 126) {
      if (value <= -0.10) return { zone: 'up', label: '上涨概率高', text: 'BIAS126≤-10% 历史 TQQQ 未来60日均值+34.0%、上涨概率68.2%（22事件）；≤-15% 为+62.8%/87.5%（仅8事件）' };
      if (value >= 0.25) return { zone: 'down', label: '下跌风险高', text: 'BIAS126≥+25% 历史 QQQ 未来252日均值-19.6%、下跌概率85.7%（仅7事件，小样本）' };
      if (value >= 0.20) return { zone: 'hot', label: '偏热', text: 'BIAS126 +20%~+25% 历史未来收益仍为正（10事件），≥+25% 才进入下跌风险高区' };
      return { zone: 'neutral', label: '中性', text: 'BIAS126 未到历史双向极端区（≤-10% 上涨概率高 / ≥+25% 下跌风险高）' };
    }
    return { zone: 'neutral', label: '中性', text: '' };
  }
  /* 年线偏离风险（2026-12-28 年线 BIAS 研究）：1年=252日/5年=1260日/10年=2520日均线。
   * 序列不足对应天数时返回 null 并标注所需天数，严禁用短序列冒充年线。仅提示，不改信号。 */
  function biasSeriesValue(prices, n, endIdx) {
    if (endIdx + 1 < n) return null;
    let sum = 0;
    for (let i = endIdx - n + 1; i <= endIdx; i++) {
      const c = prices[i] && prices[i].close;
      if (!Number.isFinite(c) || c <= 0) return null;
      sum += c;
    }
    return prices[endIdx].close / (sum / n) - 1;
  }
  function biasRunYears(prices, n, threshold) { // 当前连续高于阈值的年数（交易日/252）
    let days = 0;
    for (let i = prices.length - 1; i >= 0; i--) {
      const v = biasSeriesValue(prices, n, i);
      if (v == null || v <= threshold) break;
      days++;
    }
    return days / 252;
  }
  function biasYearline(prices) {
    if (!Array.isArray(prices) || !prices.length) return null;
    const last = prices.length - 1;
    const y1 = biasSeriesValue(prices, 252, last);
    const y5 = biasSeriesValue(prices, 1260, last);
    const y10 = biasSeriesValue(prices, 2520, last);
    const run5gt60 = y5 == null ? null : biasRunYears(prices, 1260, 0.60);
    let level = 'unavailable', label = '数据不足';
    if (y5 != null || y10 != null) {
      if ((y5 != null && y5 > 0.75) || (y10 != null && y10 > 1.50) || (run5gt60 != null && run5gt60 > 1)) { level = 'bubble'; label = '泡沫警戒'; }
      else if ((y5 != null && y5 > 0.60 && run5gt60 > 0.5) || (y10 != null && y10 > 1.30)) { level = 'alert'; label = '警戒'; }
      else if ((y5 != null && y5 >= 0.50) || (y10 != null && y10 >= 1.00) || (y1 != null && y1 > 0.20)) { level = 'hot'; label = '偏热'; }
      else { level = 'normal'; label = '正常'; }
    }
    return { y1, y5, y10, run5gt60, level, label, bars: prices.length,
      need: { y1: 252, y5: 1260, y10: 2520 } };
  }

  /* ---------- 动态 BIAS（时间×空间 + 波动率环境，2026-12-31 研究；仅提示，不参与信号） ----------
   * 空间 D20=(P/MA20-1)*100（百分点）；时间 T=连续同号偏离天数（换号重置为±1，D=0 时 T 归零）；
   * 主指标 DT20=D20*ln(1+|T|)。波动率 V20=最近20日日收益样本标准差（%，与研究 pandas rolling.std 一致）；
   * Vpct=V20 在含当日共252个 V20 值中的滚动平均秩分位（只用当日及之前数据，无未来函数），
   * 是随过去一年市场环境自适应的动态分位，不是固定数值阈值。低/中/高按 Vpct≤33.3 / ≤66.7 / >66.7 划分。
   * 进攻条件 DT20≤-5 且 Vpct>33.3（剔除低波动）：历史20日胜率63.5%/期望+2.17%（159样本）、
   * 60日胜率71.6%/期望+4.43%（155样本），年均5.8次、零信号年0。低波动负偏离做多差（54.0%/-1.80%，50样本）。
   * 正偏离做空/减仓无效，减仓仍看原策略退出（126日≥25%）与 BIAS60≥+15%/年线警戒。
   * 需要 252+20=272 个交易日，不足时明确不可用，不用短窗口冒充。 */
  const DT_NEED = 272;
  function biasDT(prices) {
    const bars = Array.isArray(prices) ? prices.length : 0;
    if (!Array.isArray(prices) || bars < DT_NEED) return { available: false, bars, need: DT_NEED };
    const closes = prices.map(p => p && p.close);
    if (closes.some(c => !Number.isFinite(c) || c <= 0)) return { available: false, bars, need: DT_NEED };
    // D20 与 T：从第一个可算 MA20 的日子起逐日递推
    let runSum = 0, t = 0, d = null, ma20 = null;
    for (let i = 0; i < bars; i++) {
      runSum += closes[i];
      if (i >= 20) runSum -= closes[i - 20];
      if (i < 19) continue;
      ma20 = runSum / 20;
      d = (closes[i] / ma20 - 1) * 100;
      if (d === 0) t = 0;
      else if (d > 0) t = t > 0 ? t + 1 : 1;
      else t = t < 0 ? t - 1 : -1;
    }
    const dt = d * Math.log1p(Math.abs(t));
    // V20 序列（最近252个）与 Vpct 平均秩分位
    const rets = [];
    for (let i = 1; i < bars; i++) rets.push(closes[i] / closes[i - 1] - 1);
    const v20At = end => { // end 为 rets 下标，取含 end 共20个日收益的样本标准差（%）
      let m = 0; for (let i = end - 19; i <= end; i++) m += rets[i]; m /= 20;
      let s = 0; for (let i = end - 19; i <= end; i++) s += (rets[i] - m) * (rets[i] - m);
      return Math.sqrt(s / 19) * 100;
    };
    const lastRet = rets.length - 1;
    const v20 = v20At(lastRet);
    let less = 0, equal = 0;
    for (let k = 0; k < 252; k++) {
      const v = v20At(lastRet - k);
      if (v < v20) less++; else if (v === v20) equal++;
    }
    const vpct = (less + (equal + 1) / 2) / 252 * 100;
    const volZone = vpct <= 33.3 ? 'low' : vpct <= 66.7 ? 'mid' : 'high';
    const volLabel = volZone === 'low' ? '低波动' : volZone === 'mid' ? '中波动' : '高波动';
    let state, label, text;
    if (dt <= -5 && vpct > 33.3) {
      state = 'attack'; label = '进攻条件满足';
      text = 'DT20≤-5 且不在低波动环境：历史20日胜率63.5%/期望+2.17%（159样本）、60日胜率71.6%/期望+4.43%（155样本），年均约5.8次。可考虑 TQQQ 进攻（辅助提示，不改原策略信号）' +
        (dt <= -12 ? '。注意 DT20 已极端（≤-12），历史胜率反而降至52.6%/期望+0.27%，偏离又深又久可能是长熊陷阱，须结合宏观保护判断' : '');
    } else if (dt <= -5) {
      state = 'lowvol'; label = '负偏离达标但低波动';
      text = 'DT20≤-5 但处低波动环境（Vpct≤33）：低波动下负偏离做多历史胜率仅54.0%/期望-1.80%（50样本），明显降低，进攻条件不成立，等波动环境脱离低位再看';
    } else if (dt <= -3) {
      state = 'near'; label = '接近进攻条件';
      text = `DT20 已到 ${dt.toFixed(1)}，接近 -5 进攻线${vpct <= 33.3 ? '，但当前低波动环境即使达标历史胜率也明显降低' : '，且不在低波动环境'}；到 DT20≤-5 且 Vpct>33 时历史20日胜率63.5%/60日71.6%`;
    } else if (d > 0) {
      state = 'positive'; label = '正偏离，不减仓';
      text = '价格在20日均线上方：正偏离做空/减仓历史期望为负，不构成减仓信号；降回 QQQ 仍看原策略退出（126日收益率≥25%）与 BIAS60≥+15%/年线警戒提示';
    } else {
      state = 'none'; label = '进攻条件不满足';
      text = 'DT20 未到 -5 进攻线（负偏离不够深或持续不够久），维持原策略判断；进攻条件为 DT20≤-5 且 Vpct>33（历史20日胜率63.5%/60日71.6%）';
    }
    return { available: true, bars, need: DT_NEED, date: prices[bars - 1].date, close: closes[bars - 1],
      ma20, d, t, dt, v20, vpct, volZone, volLabel, state, label, text };
  }


  /* ---------- K线标记（辅助指标条件首次满足日；仅展示，不参与信号/RULES） ----------
   * 独立事件口径：条件连续成立只在首日打一个标记，避免连续刷屏。
   * - dtAttack：DT20≤-5 且 Vpct>33.3（动态BIAS进攻条件，口径与 biasDT 完全一致）
   * - bias60Low：BIAS60≤-10%（进攻区）；bias60High：BIAS60≥+15%（下跌风险区）
   * - entry63：63日收益率≤5%（原策略正常入场条件首次满足）；exit126：126日收益率≥25%（原策略退出条件首次满足）
   * 标记只是把条件成立日画在K线上，不改变任何交易规则。 */
  function chartMarkers(prices) {
    if (!Array.isArray(prices) || !prices.length) return [];
    const closes = prices.map(p => p && p.close);
    if (closes.some(c => !Number.isFinite(c) || c <= 0)) return [];
    const n = closes.length;
    const ma = w => { const out = new Array(n).fill(null); let sum = 0;
      for (let i = 0; i < n; i++) { sum += closes[i]; if (i >= w) sum -= closes[i - w]; if (i >= w - 1) out[i] = sum / w; } return out; };
    const ma20 = ma(20), ma60 = ma(60);
    // T 与 DT20 逐日递推（与 biasDT 同口径）
    const dt = new Array(n).fill(null); let t = 0;
    for (let i = 19; i < n; i++) {
      const d = (closes[i] / ma20[i] - 1) * 100;
      if (d === 0) t = 0; else if (d > 0) t = t > 0 ? t + 1 : 1; else t = t < 0 ? t - 1 : -1;
      dt[i] = d * Math.log1p(Math.abs(t));
    }
    // V20 逐日（20日收益样本标准差%）与 Vpct（252个V20平均秩分位，只用当日及之前）
    const rets = new Array(n).fill(null);
    for (let i = 1; i < n; i++) rets[i] = closes[i] / closes[i - 1] - 1;
    const v20 = new Array(n).fill(null);
    let s1 = 0, s2 = 0;
    for (let i = 1; i < n; i++) {
      s1 += rets[i]; s2 += rets[i] * rets[i];
      if (i > 20) { s1 -= rets[i - 20]; s2 -= rets[i - 20] * rets[i - 20]; }
      if (i >= 20) { const m = s1 / 20; v20[i] = Math.sqrt(Math.max(0, (s2 - 20 * m * m) / 19)) * 100; }
    }
    const vpct = new Array(n).fill(null);
    for (let i = 271; i < n; i++) { // 需含当日共252个V20（首个V20在下标20）
      let less = 0, equal = 0;
      for (let k = i - 251; k <= i; k++) { if (v20[k] < v20[i]) less++; else if (v20[k] === v20[i]) equal++; }
      vpct[i] = (less + (equal + 1) / 2) / 252 * 100;
    }
    const defs = [
      // 独立事件以 DT20≤-5 连续区首日计，波动过滤看首日 Vpct（与研究报告159样本口径一致）
      { type: 'dtAttack', label: '动态BIAS进攻', base: i => dt[i] != null && dt[i] <= -5,
        cond: i => dt[i] != null && vpct[i] != null && dt[i] <= -5 && vpct[i] > 33.3,
        value: i => `DT20 ${dt[i].toFixed(1)} · Vpct ${vpct[i].toFixed(0)}` },
      { type: 'bias60Low', label: 'BIAS60进攻区', cond: i => ma60[i] != null && closes[i] / ma60[i] - 1 <= -0.10,
        value: i => `BIAS60 ${((closes[i] / ma60[i] - 1) * 100).toFixed(1)}%` },
      { type: 'bias60High', label: 'BIAS60下跌风险区', cond: i => ma60[i] != null && closes[i] / ma60[i] - 1 >= 0.15,
        value: i => `BIAS60 ${((closes[i] / ma60[i] - 1) * 100).toFixed(1)}%` },
      { type: 'entry63', label: '原策略入场条件', cond: i => i >= RULES.W63 && le(closes[i] / closes[i - RULES.W63] - 1, RULES.NORMAL_ENTRY_63_MAX),
        value: i => `63日 ${((closes[i] / closes[i - RULES.W63] - 1) * 100).toFixed(1)}%` },
      { type: 'exit126', label: '原策略退出条件', cond: i => i >= RULES.W126 && ge(closes[i] / closes[i - RULES.W126] - 1, RULES.EXIT_126_MIN),
        value: i => `126日 ${((closes[i] / closes[i - RULES.W126] - 1) * 100).toFixed(1)}%` }
    ];
    const out = [];
    for (const def of defs) {
      let prev = false;
      for (let i = 0; i < n; i++) {
        const cur = !!def.cond(i);
        if (cur && !prev) out.push({ index: i, date: prices[i].date, type: def.type, label: def.label, value: def.value(i) });
        prev = !!(def.base ? def.base(i) : cur);
      }
    }
    return out.sort((a, b) => a.index - b.index || (a.type < b.type ? -1 : 1));
  }

  /* ---------- 外部数据解析（纯函数；口径见 docs/接口测试报告.md 2026-12-27 实测） ---------- */
  const parsers = {
    // FRED / ALFRED CSV：表头 observation_date,<ID> 或 <ID>_YYYYMMDD（vintage）
    fredCsv(text) {
      return text.trim().split(/\r?\n/).slice(1).map(l => {
        const a = l.split(','); const v = (a[1] || '').trim();
        if (!v || v === '.') return null;
        const n = Number(v); return Number.isFinite(n) ? { date: a[0].trim(), value: n } : null;
      }).filter(Boolean);
    },
    // 新浪美股日K JSON 数组 [{d,o,h,l,c,v,a}]，c 为未复权收盘价
    sinaDailyK(text) {
      const arr = JSON.parse(text);
      if (!Array.isArray(arr) || !arr.length) throw new Error('新浪响应不是非空数组');
      return arr.map(x => ({ date: x.d, open: Number(x.o), high: Number(x.h), low: Number(x.l), close: Number(x.c) }));
    },
    // BLS publicAPI v2 JSON：data 为降序，period M01–M12（M13 为年均值，剔除）
    bls(text) {
      const j = JSON.parse(text);
      const data = j && j.Results && j.Results.series && j.Results.series[0] && j.Results.series[0].data;
      if (!Array.isArray(data) || !data.length) throw new Error('BLS 响应无 data');
      return data.filter(x => /^M(0[1-9]|1[0-2])$/.test(x.period))
        .map(x => ({ date: `${x.year}-${x.period.slice(1)}-01`, value: Number(x.value) }))
        .filter(x => Number.isFinite(x.value))
        .sort((a, b) => (a.date < b.date ? -1 : 1));
    },
    // 财政部 Daily Par Yield Curve XML（yield.xml，仅当月）：取 BC_2YEAR
    treasuryYield2Y(text) {
      const rows = [];
      for (const m of text.matchAll(/<G_NEW_DATE>([\s\S]*?)<\/G_NEW_DATE>/g)) {
        const d = (m[1].match(/<NEW_DATE>(\d{2})-(\d{2})-(\d{4})<\/NEW_DATE>/) || []);
        const v = (m[1].match(/<BC_2YEAR>([\d.]+)<\/BC_2YEAR>/) || [])[1];
        if (d.length === 4 && v) rows.push({ date: `${d[3]}-${d[1]}-${d[2]}`, value: Number(v) });
      }
      if (!rows.length) throw new Error('财政部 XML 中无 BC_2YEAR');
      return rows.sort((a, b) => (a.date < b.date ? -1 : 1));
    },
    // 纽约联储 EFFR 日频 → 月均值（与 FEDFUNDS 同为日度有效利率的月平均；剔除未结束的当月）
    nyFedEffrMonthly(text, today) {
      const j = JSON.parse(text);
      const arr = j && j.refRates;
      if (!Array.isArray(arr) || !arr.length) throw new Error('NY Fed 响应无 refRates');
      const byMonth = new Map();
      for (const x of arr) {
        if (!isDate(x.effectiveDate) || !Number.isFinite(x.percentRate)) continue;
        const key = x.effectiveDate.slice(0, 7);
        if (today && key >= today.slice(0, 7)) continue; // 当月未结束，不冒充完整月均值
        const a = byMonth.get(key) || { sum: 0, n: 0 };
        a.sum += x.percentRate; a.n++; byMonth.set(key, a);
      }
      return [...byMonth.entries()].sort().map(([k, a]) => ({ date: k + '-01', value: a.sum / a.n }));
    },
    // 按日期合并两段序列（后者覆盖同日），用于财政部当月数据与本地缓存拼接
    mergeRows(base, extra) {
      const map = new Map((base || []).map(r => [r.date, r]));
      for (const r of extra || []) map.set(r.date, r);
      return [...map.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
    }
  };

  /* ---------- 宏观指标（需求书 3.3） ---------- */
  const and3 = (a, b) => (a === false || b === false) ? false : (a === null || b === null) ? null : true;
  const or3 = (a, b) => (a === true || b === true) ? true : (a === null || b === null) ? null : false;
  const num = x => (typeof x === 'number' && Number.isFinite(x));

  const exactAt = (rows, date) => rows.find(r => r.date === date) || null;
  function lastAtOrBefore(rows, date, maxGapDays) {
    let hit = null;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].date <= date) { hit = rows[i]; break; }
    if (!hit) return null;
    if (maxGapDays != null && daysBetween(hit.date, date) > maxGapDays) return null;
    return hit;
  }
  function yoyAt(rows, date) { // 同比(%)，要求当月与去年同月都存在
    const cur = exactAt(rows, date), old = exactAt(rows, addMonths(date, -12));
    if (!cur || !old || !(old.value > 0)) return null;
    return (cur.value / old.value - 1) * 100;
  }
  function yoyAndAccel(rows) {
    if (!rows || !rows.length) return { date: null, yoy: null, accel: null };
    const cur = rows[rows.length - 1];
    const yoy = yoyAt(rows, cur.date);
    const prev = yoyAt(rows, addMonths(cur.date, -6));
    return { date: cur.date, yoy, accel: (yoy != null && prev != null) ? yoy - prev : null };
  }

  function calcMacro(data) {
    const get = id => (data && Array.isArray(data[id]) && data[id].length) ? data[id] : null;

    const cpi = yoyAndAccel(get('CPIAUCSL'));
    const home = yoyAndAccel(get('CSUSHPINSA'));

    let dgs = { date: null, change: null };
    const dg = get('DGS2');
    if (dg) {
      const cur = dg[dg.length - 1];
      const ref = lastAtOrBefore(dg, addMonths(cur.date, -3), 10);
      dgs = { date: cur.date, change: ref ? cur.value - ref.value : null };
    }
    let fed = { date: null, change: null };
    const fr = get('FEDFUNDS');
    if (fr) {
      const cur = fr[fr.length - 1];
      const ref = lastAtOrBefore(fr, addMonths(cur.date, -6), 35);
      fed = { date: cur.date, change: ref ? cur.value - ref.value : null };
    }
    const st = get('STLFSI4');
    const stl = st ? { date: st[st.length - 1].date, value: st[st.length - 1].value } : { date: null, value: null };

    const cpiFlag = and3(cpi.yoy == null ? null : ge(cpi.yoy, RULES.CPI_YOY),
                         cpi.accel == null ? null : ge(cpi.accel, RULES.CPI_ACCEL));
    const rateFlag = or3(dgs.change == null ? null : ge(dgs.change, RULES.DGS2_3M),
                         fed.change == null ? null : ge(fed.change, RULES.FED_6M));
    const homeFlag = and3(home.yoy == null ? null : ge(home.yoy, RULES.HOME_YOY),
                          home.accel == null ? null : ge(home.accel, RULES.HOME_ACCEL));
    const finFlag = stl.value == null ? null : ge(stl.value, RULES.STL_RISK);
    const severe = stl.value == null ? null : ge(stl.value, RULES.STL_SEVERE);

    const flags = { cpi: cpiFlag, rate: rateFlag, home: homeFlag, fin: finFlag };
    const vals = Object.values(flags);
    const riskCount = vals.filter(v => v === true).length;       // 已确认的风险数（缺失项不计入，也不当作0）
    const unknownCount = vals.filter(v => v === null).length;
    const candidate = riskCount >= 2 || severe === true;
    // 缺失数据可能使候选成立 → 不能当作“低风险”
    const undetermined = !candidate && (riskCount + unknownCount >= 2 || severe === null);

    return { cpi, home, dgs, fed, stl, flags, riskCount, unknownCount, severe, candidate, undetermined };
  }

  /* ---------- 宏观保护（固定9个月，重复触发不重置） ---------- */
  function activeProtection(protections, today) {
    return (protections || []).find(p => p.status === 'active' && today >= p.start && today < p.end) || null;
  }
  function startProtection(protections, { today, start, reason, now }) {
    if (!reason || !String(reason).trim()) return { ok: false, error: '必须填写独立系统性风险的证据与理由' };
    const s = start || today;
    if (!isDate(s)) return { ok: false, error: '开始日期不合法' };
    if (activeProtection(protections, today) || (protections || []).some(p => p.status === 'active' && today < p.end))
      return { ok: false, error: '保护期已在进行：固定9个月，重复触发不重新计时、不延长', repeat: true };
    const p = {
      id: 'P' + (now || new Date()).getTime(),
      start: s, end: addMonths(s, RULES.PROTECT_MONTHS),
      reason: String(reason).trim(), confirmedAt: (now || new Date()).toISOString(), status: 'active'
    };
    return { ok: true, protection: p, protections: [...(protections || []), p] };
  }
  function cancelProtection(protections, { today, reason, now }) {
    if (!reason || !String(reason).trim()) return { ok: false, error: '必须填写取消理由' };
    const cur = activeProtection(protections, today);
    if (!cur) return { ok: false, error: '当前没有进行中的保护' };
    const upd = Object.assign({}, cur, {
      status: 'cancelled', cancelledAt: (now || new Date()).toISOString(), cancelDate: today,
      cancelReason: String(reason).trim()   // 原 start / end 原样保留
    });
    return { ok: true, before: cur, after: upd, protections: protections.map(p => p.id === cur.id ? upd : p) };
  }

  /* ---------- 外部冲击事件（3个月归属窗口） ---------- */
  const activeEvent = events => (events || []).find(e => !e.endDate) || null;
  const eventWindowEnd = e => addMonths(e.startDate, RULES.EVENT_WINDOW_MONTHS);
  function attributionFor(events, date) { // 哪些事件的3个月窗口覆盖了该日期
    return (events || []).filter(e => date >= e.startDate && date <= eventWindowEnd(e));
  }
  function startEvent(events, { name, startDate, note, relatedMacro, now }) {
    if (!name || !String(name).trim()) return { ok: false, error: '请输入事件名称' };
    if (!isDate(startDate)) return { ok: false, error: '开始日期不合法' };
    if (activeEvent(events)) return { ok: false, error: '已有进行中的外部冲击事件，请先结束' };
    const e = {
      id: 'E' + (now || new Date()).getTime(), name: String(name).trim(), startDate,
      confirmedAt: (now || new Date()).toISOString(), note: note || '', relatedMacro: relatedMacro || '',
      endDate: null, endReason: '', adjustments: []
    };
    return { ok: true, event: e, events: [...(events || []), e] };
  }
  function endEvent(events, { id, endDate, reason, now }) {
    if (!reason || !String(reason).trim()) return { ok: false, error: '必须填写结束理由' };
    const e = (events || []).find(x => x.id === id);
    if (!e || e.endDate) return { ok: false, error: '事件不存在或已结束' };
    if (!isDate(endDate) || endDate < e.startDate) return { ok: false, error: '结束日期不合法' };
    const upd = Object.assign({}, e, { endDate, endReason: String(reason).trim(),
      adjustments: [...e.adjustments, { at: (now || new Date()).toISOString(), reason: String(reason).trim(),
        before: { endDate: null }, after: { endDate } }] });
    return { ok: true, event: upd, events: events.map(x => x.id === id ? upd : x) };
  }
  function editEvent(events, { id, changes, reason, now }) {
    if (!reason || !String(reason).trim()) return { ok: false, error: '必须填写修改理由' };
    const e = (events || []).find(x => x.id === id);
    if (!e) return { ok: false, error: '事件不存在' };
    const before = {}, after = {};
    for (const k of ['name', 'startDate', 'note', 'relatedMacro']) {
      if (changes[k] !== undefined && changes[k] !== e[k]) { before[k] = e[k]; after[k] = changes[k]; }
    }
    if (!Object.keys(after).length) return { ok: false, error: '没有任何变化' };
    if (after.startDate && !isDate(after.startDate)) return { ok: false, error: '开始日期不合法' };
    if (after.name !== undefined && !String(after.name).trim()) return { ok: false, error: '事件名称不能为空' };
    const upd = Object.assign({}, e, after, { adjustments: [...e.adjustments,
      { at: (now || new Date()).toISOString(), reason: String(reason).trim(), before, after }] });
    return { ok: true, event: upd, before, after, events: events.map(x => x.id === id ? upd : x) };
  }

  /* ---------- 价格信号（收盘确认，下一交易日执行） ---------- */
  const fp = x => (x * 100).toFixed(2) + '%';
  function baseSignal(r, holding, mode) {
    if (holding === 'TQQQ') {
      if (ge(r.r126, RULES.EXIT_126_MIN)) return { action: 'TO_QQQ', reason: `持有TQQQ，126日收益率 ${fp(r.r126)} ≥ 25%，触发退出` };
      return { action: 'HOLD', reason: `持有TQQQ，126日收益率 ${fp(r.r126)} 未达 25%，保持` };
    }
    if (mode === 'shock') {
      if (le(r.r126, RULES.SHOCK_ENTRY_126_MAX)) return { action: 'TO_TQQQ', reason: `外部冲击期间，126日收益率 ${fp(r.r126)} ≤ -10%，触发入场` };
      return { action: 'HOLD', reason: `外部冲击期间，126日收益率 ${fp(r.r126)} 高于 -10%，保持QQQ` };
    }
    if (le(r.r63, RULES.NORMAL_ENTRY_63_MAX)) return { action: 'TO_TQQQ', reason: `正常市场，63日收益率 ${fp(r.r63)} ≤ 5%，触发入场` };
    return { action: 'HOLD', reason: `正常市场，63日收益率 ${fp(r.r63)} 高于 5%，保持QQQ` };
  }

  /* ---------- 综合判断 ----------
   * input: { prices(已通过校验的序列|null), priceProblem, macro(calcMacro结果|null), macroAgeDays,
   *          holding, protections, events, today }                                            */
  function evaluate(i) {
    const prot = activeProtection(i.protections, i.today);
    const ev = activeEvent(i.events);
    const mode = ev ? 'shock' : 'normal';
    const r = i.prices ? returns(i.prices) : null;
    const out = { mode, event: ev, protection: prot, returns: r, warnings: [], base: null, execDate: null,
      signalDate: r ? r.latest.date : null };
    if (r) out.execDate = nextTradingDay(r.latest.date);

    if (prot) {
      out.status = 'PROTECTED';
      if (i.holding === 'TQQQ') {
        out.action = 'TO_QQQ'; out.headline = '宏观保护中：建议切回QQQ';
        out.reason = `保护期 ${prot.start} ~ ${prot.end}，期间禁止持有TQQQ`;
      } else {
        out.action = 'HOLD'; out.headline = '宏观保护中：保持QQQ';
        out.reason = `保护期 ${prot.start} ~ ${prot.end}，期间禁止持有TQQQ`;
      }
      return out;
    }

    if (!r) {
      out.status = 'NO_DATA'; out.action = 'NONE'; out.headline = '数据不足，无法判断';
      out.reason = i.priceProblem || '没有可用的行情数据';
      return out;
    }
    out.base = baseSignal(r, i.holding, mode);

    if (!i.macro) {
      out.status = 'BLOCKED'; out.action = 'NONE'; out.headline = '宏观数据缺失，暂不出信号';
      out.reason = '无法排除宏观保护候选，不生成调仓信号';
      return out;
    }
    // 宏观旧数据顶替（2026-12-28 用户明确要求）：CPI/房价本就月度滞后，宏观不必天天更新。
    // 有缓存值时允许出信号，但醒目提示数据年龄；>60 天风险升级（可能错过两期月度发布），
    // 仍允许信号但强提示人工核对——宏观只是保护候选的门，永久封锁信号比用旧宏观更糟。
    // 完全无缓存（i.macro 为 null）或指标缺失致候选无法排除（undetermined）仍拒绝，见下。
    // 行情过期拒绝逻辑不变（validatePrices），RULES 阈值不变。
    if (i.macroAgeDays != null && i.macroAgeDays > 60)
      out.warnings.push(`⚠ 宏观数据已 ${i.macroAgeDays} 天未更新（超过60天，可能错过两期月度发布）：当前使用旧宏观数据，风险判断可能滞后，请人工核对后再依据信号操作`);
    else if (i.macroAgeDays != null && i.macroAgeDays > 7)
      out.warnings.push(`宏观数据为旧数据：已 ${i.macroAgeDays} 天未更新，新数据获取成功后自动替换`);
    else if (i.macroAgeDays != null && i.macroAgeDays > 2)
      out.warnings.push(`宏观数据已 ${i.macroAgeDays} 天未更新`);

    if (i.macro.candidate) {
      out.status = 'CANDIDATE'; out.action = 'NONE'; out.headline = '宏观风险保护候选';
      out.reason = '需人工判断是否属于独立系统性风险；确认后才启动9个月保护';
      const inWin = attributionFor(i.events, i.today);
      if (inWin.length) out.warnings.push(`处于外部事件「${inWin.map(e => e.name).join('、')}」3个月归属窗口内，默认应归属原事件，除非有充分独立证据`);
      return out;
    }
    if (i.macro.undetermined) {
      out.status = 'BLOCKED'; out.action = 'NONE'; out.headline = '宏观数据不完整，暂不出信号';
      out.reason = `有 ${i.macro.unknownCount} 项风险指标缺失，缺失不等于低风险，无法排除保护候选`;
      return out;
    }

    out.status = 'SIGNAL'; out.action = out.base.action; out.reason = out.base.reason;
    out.headline = out.action === 'TO_TQQQ' ? '建议切换TQQQ' : out.action === 'TO_QQQ' ? '建议切回QQQ' : '保持' + i.holding;
    if (mode === 'shock') out.warnings.push(`外部冲击期间：${ev.name}`);
    return out;
  }

  return {
    RULES, le, ge, isDate, addDays, addMonths, daysBetween, isWeekday, nextWeekday, prevWeekday, weekdaysBetween,
    US_HOLIDAYS, US_EARLY_CLOSES, isHoliday, isTradingDay, nextTradingDay, prevTradingDay, tradingDaysBetween, parsers,
    etClock, expectedSession, dropIncompleteBar, validatePrices, returns, bias, biasAll, biasHint, biasZone, biasYearline, biasDT, calcMacro, lastAtOrBefore,
    chartMarkers, activeProtection, startProtection, cancelProtection,
    activeEvent, eventWindowEnd, attributionFor, startEvent, endEvent, editEvent,
    baseSignal, evaluate
  };
});
