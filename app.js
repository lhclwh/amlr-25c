/* AMLR_25-C 策略面板 · 界面、存储、数据适配器与多线路故障切换
 * 策略规则全部在 strategy.js；本文件不含任何阈值。 */
(function () {
  'use strict';
  const A = window.AMLR;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = n => String(n).padStart(2, '0');
  const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const fmtTime = iso => iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—';
  const f2 = x => (typeof x === 'number' && Number.isFinite(x)) ? x.toFixed(2) : '—';
  const fPct = x => (typeof x === 'number' && Number.isFinite(x)) ? (x * 100).toFixed(2) + '%' : '—';

  /* =====================================================
   * 1. 本地存储：IndexedDB（失败时退化为内存并提示）
   * ===================================================== */
  const DB_NAME = 'amlr25c', STORE = 'kv';
  let dbPromise = null, memOnly = false;
  const mem = new Map();
  function openDB() {
    if (!dbPromise) dbPromise = new Promise((res, rej) => {
      if (!window.indexedDB) return rej(new Error('no indexedDB'));
      const q = indexedDB.open(DB_NAME, 1);
      q.onupgradeneeded = () => q.result.createObjectStore(STORE);
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    }).catch(e => { memOnly = true; throw e; });
    return dbPromise;
  }
  async function kvGet(k) {
    if (memOnly) return mem.get(k);
    try {
      const db = await openDB();
      return await new Promise((res, rej) => { const r = db.transaction(STORE).objectStore(STORE).get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    } catch (e) { return mem.get(k); }
  }
  async function kvSet(k, v) {
    mem.set(k, v);
    if (memOnly) return;
    try {
      const db = await openDB();
      await new Promise((res, rej) => { const t = db.transaction(STORE, 'readwrite'); t.objectStore(STORE).put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
    } catch (e) { memOnly = true; showStorageWarn(); }
  }
  function showStorageWarn() {
    $('storageWarn').innerHTML = memOnly ? '<div class="banner bad">本机存储不可用（可能处于隐私模式）：关闭页面后数据会丢失，请及时导出备份。</div>' : '';
  }

  const defaultCore = () => ({
    schema: 2, holding: 'QQQ', protections: [], events: [], triggers: [], logs: [],
    success: { price: null, macro: null }, config: { workerUrl: '' }
  });
  let core = defaultCore(), priceCache = null, macroCache = null, attempts = [];
  let lastErrors = { price: '', macro: '' };
  const saveCore = () => kvSet('core', core);
  const savePrice = () => kvSet('priceCache', priceCache);
  const saveMacro = () => kvSet('macroCache', macroCache);
  const saveAttempts = () => kvSet('attempts', attempts);

  function log(type, message, detail) {
    core.logs.unshift({ t: new Date().toISOString(), type, message, detail: detail || null });
    if (core.logs.length > 2000) core.logs.length = 2000;
    saveCore();
  }

  /* =====================================================
   * 2. 网络层（VPN 国外源版）：公共 CORS 代理 → 直连 → 自建代理；localhost 时本地代理优先。
 *    Yahoo/FRED 无 CORS 头，开 VPN 也绕不过跨域，必须经代理线路；BLS 等有 CORS 的源直连竞速。
 *    多线路并行竞速、单线路 8 秒超时，先通过格式校验者胜出，其余立即取消，避免串行卡死。
   * ===================================================== */
  // 代理只允许转发这些预先配置的数据域名
  const ALLOWED_HOSTS = new Set(['query1.finance.yahoo.com', 'stooq.com', 'fred.stlouisfed.org', 'alfred.stlouisfed.org', 'push2his.eastmoney.com', 'stock.finance.sina.com.cn', 'api.bls.gov', 'home.treasury.gov', 'markets.newyorkfed.org']);
  function assertAllowed(url) {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) throw new Error('域名不在白名单：' + u.hostname);
  }
  function routes(directFirst) {
    const list = [];
    // localhost（大陆本地版 local_server.py）：同源 /proxy 最稳，优先；失败自动回退。
    if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      list.push({ name: '本地代理', wrap: u => '/proxy?url=' + encodeURIComponent(u) });
    }
    const proxies = [
      { name: 'corsproxy.io', wrap: u => 'https://corsproxy.io/?url=' + encodeURIComponent(u) },
      { name: 'AllOrigins', wrap: u => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u) },
      { name: 'isomorphic-git', wrap: u => 'https://cors.isomorphic-git.org/' + u }
    ];
    const direct = { name: '直连', wrap: u => u };
    // 可直连源（BLS/纽约联储有 CORS 头）：直连排最前并与其余线路竞速，
    // 不被公共代理的慢/限流拖住；无 CORS 源（Yahoo/FRED）：公共代理在前、直连兜底竞速。
    // 公共代理免费、不保证可用，可能限流/变更，未实测，需真机验证。
    if (directFirst) list.push(direct, ...proxies); else list.push(...proxies, direct);
    const w = (core.config.workerUrl || '').trim().replace(/\/+$/, '');
    if (/^https:\/\//.test(w)) list.push({ name: '自建代理', wrap: u => w + '/?url=' + encodeURIComponent(u) });
    return list;
  }
  async function fetchText(url, timeout, ctl) {
    ctl = ctl || new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(url, { signal: ctl.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('超时或已取消');
      if (e instanceof TypeError) throw new Error('网络失败或被CORS/防火墙拦截');
      throw e;
    } finally { clearTimeout(timer); }
  }
  function record(entry) {
    attempts.unshift(Object.assign({ t: new Date().toISOString() }, entry));
    if (attempts.length > 150) attempts.length = 150;
  }
  const ROUTE_TIMEOUT_MS = 8000; // 单线路超时上限；并行竞速下最坏等待约 8 秒/数据源，不再串行叠加
  async function fetchChain(label, url, validator, timeout = ROUTE_TIMEOUT_MS, opts) {
    assertAllowed(url);
    const rs = routes(opts && opts.directFirst);
    const ctls = rs.map(() => new AbortController());
    const errs = [];
    let settled = false;
    const attemptsP = rs.map((r, i) => (async () => {
      const t0 = performance.now();
      try {
        const text = await fetchText(r.wrap(url), timeout, ctls[i]);
        if (!validator(text)) throw new Error('响应内容未通过格式校验（HTTP 200 不代表数据有效）');
        const ms = Math.round(performance.now() - t0);
        if (!settled) record({ label, route: r.name, ok: true, ms, note: '格式校验通过（竞速胜出）' });
        return { text, route: r.name, ms };
      } catch (e) {
        if (!settled) {
          record({ label, route: r.name, ok: false, ms: Math.round(performance.now() - t0), error: e.message });
          errs.push(r.name + '：' + e.message);
        }
        throw e;
      }
    })());
    try {
      const winner = await Promise.any(attemptsP);
      settled = true;
      ctls.forEach(c => { try { c.abort(); } catch (e) {} }); // 取消其余线路，不等它们超时
      return winner;
    } catch (e) {
      settled = true;
      await saveAttempts();
      throw new Error(errs.join(' ｜ ') || '全部线路失败');
    }
  }

  /* =====================================================
   * 3. QQQ 行情适配器（VPN 国外源优先：Yahoo → Stooq → 东财/新浪国内兜底；每次只采用单一数据源的完整序列，不拼接）
   * ===================================================== */
  const PRICE_PROVIDERS = [
    {
      id: 'yahoo', name: 'Yahoo Finance', adj: '拆股+分红复权(adjclose)',
      // 注意：range=max 会被 Yahoo 降为月线（2026-12-27 实测仅205点），必须用 period1/period2 取日线
      url: 'https://query1.finance.yahoo.com/v8/finance/chart/QQQ?period1=915148800&period2=4102444800&interval=1d&includeAdjustedClose=true&events=div%2Csplits',
      validate: s => s.includes('"chart"'),
      parse: s => {
        const res = (((JSON.parse(s) || {}).chart || {}).result || [])[0];
        if (!res || !res.timestamp || !res.timestamp.length) throw new Error('无历史价格');
        const adj = (((res.indicators || {}).adjclose || [])[0] || {}).adjclose;
        if (!adj) throw new Error('没有复权收盘价(adjclose)，拒绝回退到未复权收盘价');
        const off = (res.meta && res.meta.gmtoffset) || 0;
        const q = (((res.indicators || {}).quote || [])[0] || {});
        return res.timestamp.map((t, i) => {
          const close = Number(adj[i]), rawClose = Number((q.close || [])[i]);
          const f = rawClose > 0 && close > 0 ? close / rawClose : null; // OHLC 按复权因子同步调整，与 adjclose 同口径
          const row = { date: new Date((t + off) * 1000).toISOString().slice(0, 10), close };
          if (f) { row.open = Number((q.open || [])[i]) * f; row.high = Number((q.high || [])[i]) * f; row.low = Number((q.low || [])[i]) * f; }
          return row;
        });
      }
    },
    {
      id: 'stooq', name: 'Stooq', adj: '仅拆股复权，不含分红',
      url: 'https://stooq.com/q/d/l/?s=qqq.us&i=d',
      validate: s => s.trim().startsWith('Date,'),
      parse: s => s.trim().split(/\r?\n/).slice(1).map(l => { const a = l.split(','); return { date: a[0], open: Number(a[1]), high: Number(a[2]), low: Number(a[3]), close: Number(a[4]) }; })
    },
    {
      id: 'eastmoney', name: '东方财富（国内兜底）', adj: '前复权(fqt=1，2026-12-27实测与Yahoo adjclose一致)',
      url: 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=105.QQQ&ut=fa5fd1943c7b386f172d6893dbfba10b&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=101&fqt=1&beg=19990101&end=20500101',
      validate: s => s.includes('"klines"'),
      parse: s => {
        const k = (JSON.parse(s).data || {}).klines;
        if (!Array.isArray(k) || !k.length) throw new Error('响应中没有 klines');
        return k.map(l => { const a = l.split(','); return { date: a[0], open: Number(a[1]), close: Number(a[2]), high: Number(a[3]), low: Number(a[4]) }; });
      }
    },
    {
      id: 'sina', name: '新浪财经（国内兜底）', adj: '未复权收盘价，不含分红（2026-12-27实测）',
      url: 'https://stock.finance.sina.com.cn/usstock/api/json_v2.php/US_MinKService.getDailyK?symbol=QQQ',
      validate: s => s.trim().startsWith('[{'),
      parse: s => A.parsers.sinaDailyK(s)
    }
  ];

  async function updatePrices() {
    const errs = [];
    for (const p of PRICE_PROVIDERS) {
      try {
        setBusyText('获取行情：' + p.name + '（多线路竞速，最多约8秒）…');
        const r = await fetchChain('行情/' + p.name, p.url, p.validate);
        const raw = p.parse(r.text).filter(x => x.date >= '1999-01-01');
        const v = A.validatePrices(raw, new Date());
        if (!v.ok) {
          record({ label: '行情校验/' + p.name, route: r.route, ok: false, ms: 0, error: v.errors.join('；') });
          throw new Error('数据校验失败：' + v.errors.join('；'));
        }
        priceCache = {
          id: p.id, source: p.name, adj: p.adj, route: r.route, fetchedAt: new Date().toISOString(),
          responseMs: r.ms, warnings: v.warnings, prices: v.prices
        };
        core.success.price = localDate();
        record({ label: '行情校验/' + p.name, route: r.route, ok: true, ms: 0, note: `最新K线 ${v.prices[v.prices.length - 1].date}，共 ${v.prices.length} 条` });
        await Promise.all([savePrice(), saveAttempts()]);
        log('data', `行情更新成功：${p.name} / ${r.route}，最新K线 ${v.prices[v.prices.length - 1].date}`);
        lastErrors.price = '';
        render(); // 行情一到先渲染（含K线与标记），不等宏观抓完
        return;
      } catch (e) { errs.push(p.name + '：' + e.message); }
    }
    await saveAttempts();
    throw new Error(errs.join('；'));
  }

  /* =====================================================
   * 4. 宏观数据适配器（FRED，逐指标独立获取与重试）
   * ===================================================== */
  const MACRO = [
    { id: 'CPIAUCSL', name: 'CPI', min: 30, backup: {
        name: 'BLS(CUSR0000SA0,季调CPI,与FRED同源同值)', min: 30, directFirst: true,
        url: () => `https://api.bls.gov/publicAPI/v2/timeseries/data/CUSR0000SA0?startyear=${new Date().getFullYear() - 4}&endyear=${new Date().getFullYear()}`,
        validate: t => t.includes('CUSR0000SA0'), parse: t => A.parsers.bls(t) } },
    { id: 'DGS2', name: '2年期国债收益率', min: 200, backup: {
        name: '财政部Daily Par Yield(2Yr,当月+本地缓存合并)', min: 10, mergeWithCache: true,
        url: () => 'https://home.treasury.gov/sites/default/files/interest-rates/yield.xml',
        validate: t => t.includes('BC_2YEAR'), parse: t => A.parsers.treasuryYield2Y(t) } },
    { id: 'FEDFUNDS', name: '联邦基金利率', min: 20, backup: {
        name: '纽约联储EFFR月均值(剔除未结束当月)', min: 8, directFirst: true,
        url: () => `https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json?startDate=${A.addMonths(localDate(), -14)}&endDate=${localDate()}&type=rate`,
        validate: t => t.includes('refRates'), parse: t => A.parsers.nyFedEffrMonthly(t, localDate()) } },
    { id: 'CSUSHPINSA', name: '房价指数', min: 30 },
    { id: 'STLFSI4', name: 'STLFSI4', min: 50 }
  ];
  // ALFRED 历史版本（vintage）：同一指标在指定日期“当时可见”的值，避免修订带来的前视偏差；
  // 2026-12-27 实测 alfredgraph.csv?id=CPIAUCSL&vintage_date=2024-06-01 可用（表头 CPIAUCSL_20240601）。
  const alfredUrl = (id, vintageDate) => `https://alfred.stlouisfed.org/graph/alfredgraph.csv?id=${id}&cosd=2018-01-01&vintage_date=${vintageDate}`;
  function checkMacroRows(rows, min) {
    if (rows.length < min) throw new Error(`仅 ${rows.length} 条，少于 ${min}`);
    if (rows.some(x => !A.isDate(x.date))) throw new Error('日期格式非法');
    if (rows.some((x, i) => i && x.date <= rows[i - 1].date)) throw new Error('日期未严格递增');
    if (rows[rows.length - 1].date > A.addDays(localDate(), 2)) throw new Error('最新观察日期在未来');
  }
  async function updateMacro(force) {
    const today = localDate(), errs = [], staleUsed = [];
    macroCache = macroCache || { series: {} };
    if (!macroCache.series) macroCache.series = {};
    macroCache.lastAttemptDate = today;
    // 五项指标并行获取；每项内部多源并行竞速，单源/单指标失败不拖死整体。
    await Promise.all(MACRO.map(async m => {
      const cur = macroCache.series[m.id];
      if (!force && cur && cur.fetchedDate === today) return; // 今天已成功的指标不重复获取
      const fred = { name: 'FRED', min: m.min, url: 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + m.id + '&cosd=2018-01-01',
        validate: t => (t.trim().split(/\r?\n/)[0] || '').includes(m.id), parse: t => A.parsers.fredCsv(t) };
      const alfred = { name: 'ALFRED(vintage=' + today + ')', min: m.min, vintageDate: today,
        url: alfredUrl(m.id, today),
        validate: t => (t.trim().split(/\r?\n/)[0] || '').includes(m.id), parse: t => A.parsers.fredCsv(t) };
      // 失效根因修复：旧逻辑串行 FRED→备用→ALFRED，FRED 无 CORS 靠公共代理，
      // 房价/STLFSI4 又无可直连备用，代理一挂整组报失效且每源串等 8 秒。
      // 新逻辑：可直连备用源（BLS/纽约联储，CORS 直连）与 FRED 并行竞速，先通过
      // 解析+行数校验者胜出；两者都失败才试 ALFRED。财政部备用同样参与竞速。
      const firstWave = [];
      if (m.backup) firstWave.push({ name: m.backup.name, min: m.backup.min, mergeWithCache: m.backup.mergeWithCache,
        directFirst: !!m.backup.directFirst, url: m.backup.url(), validate: m.backup.validate, parse: m.backup.parse });
      firstWave.push(fred);
      const trySource = async src => {
        const r = await fetchChain('宏观/' + m.id + '/' + src.name, src.url, src.validate, ROUTE_TIMEOUT_MS, { directFirst: src.directFirst });
        let rows = src.parse(r.text);
        if (src.mergeWithCache && cur && Array.isArray(cur.rows)) rows = A.parsers.mergeRows(cur.rows, rows);
        checkMacroRows(rows, src.min);
        return { src, r, rows };
      };
      let win = null, lastErr = null;
      try { win = await Promise.any(firstWave.map(trySource)); }
      catch (e) {
        try { win = await trySource(alfred); }
        catch (e2) { lastErr = e2; }
      }
      if (win) {
        const { src, r, rows } = win;
        macroCache.series[m.id] = { rows, route: r.route, fetchedAt: new Date().toISOString(), fetchedDate: today,
          lastObs: rows[rows.length - 1].date, source: src.name, vintageDate: src.vintageDate || null };
        record({ label: '宏观校验/' + m.id, route: r.route, ok: true, ms: 0, note: `来源 ${src.name}，最新观察日 ${rows[rows.length - 1].date}` });
      } else {
        const msg = lastErr ? lastErr.message : '全部来源失败';
        record({ label: '宏观校验/' + m.id, route: '-', ok: false, ms: 0, error: msg });
        if (cur && Array.isArray(cur.rows) && cur.rows.length) {
          // 旧数据顶替：保留上次成功值，标注尝试失败；新数据成功后自动替换
          cur.lastAttemptDate = today; cur.lastError = msg;
          staleUsed.push(m.id);
        } else errs.push(m.id + '：' + msg);
      }
    }));
    macroCache.updatedAt = new Date().toISOString();
    const allCached = MACRO.every(m => macroCache.series[m.id] && macroCache.series[m.id].rows && macroCache.series[m.id].rows.length);
    // 当天已尝试且五项都有缓存（新或旧）→ 当天不再自动重试，避免每次打开都卡在抓宏观；
    // 手动「重新更新数据」仍强制重试。宏观月度更新为主，不必天天抓。
    if (allCached) core.success.macro = today;
    macroCache.staleUsed = staleUsed;
    await Promise.all([saveMacro(), saveAttempts(), saveCore()]);
    if (!errs.length && !staleUsed.length) { log('data', '宏观数据更新成功（5项）'); lastErrors.macro = ''; }
    else if (!errs.length) {
      log('data', '宏观部分指标更新失败，已使用旧数据顶替：' + staleUsed.join('、'));
      lastErrors.macro = ''; // 有旧数据可用，不报失效；界面以旧数据横幅提示
    } else {
      log('data', '宏观数据缺失（无缓存可用）：' + errs.map(x => x.split('：')[0]).join('、'), errs);
      throw new Error(errs.join('；'));
    }
  }
  const macroData = () => { const d = {}; if (macroCache) for (const m of MACRO) if (macroCache.series[m.id]) d[m.id] = macroCache.series[m.id].rows; return d; };

  /* 记录候选触发历史（只追加，每天最多一条；保护期内重复触发只记录，不重置计时） */
  function recordTrigger(macro) {
    if (!macro || !macro.candidate) return;
    const today = localDate();
    if (core.triggers.some(t => t.date === today)) return;
    const during = !!A.activeProtection(core.protections, today);
    core.triggers.push({ date: today, riskCount: macro.riskCount, severe: macro.severe === true, flags: macro.flags, duringProtection: during });
    log('trigger', `宏观保护候选触发：风险数 ${macro.riskCount}${macro.severe ? '，严重金融风险' : ''}${during ? '（保护期内重复触发，未重置计时）' : ''}`);
  }

  /* =====================================================
   * 5. 综合计算
   * ===================================================== */
  function compute() {
    const now = new Date(), today = localDate(now);
    let pv = null;
    if (priceCache) pv = A.validatePrices(priceCache.prices, now);
    const prices = pv && pv.ok ? pv.prices : null;
    const macro = macroCache && Object.keys(macroData()).length ? A.calcMacro(macroData()) : null;
    let macroAgeDays = null;
    const macroMeta = MACRO.map(m => {
      const s = macroCache && macroCache.series ? macroCache.series[m.id] : null;
      if (!s || !Array.isArray(s.rows) || !s.rows.length)
        return { id: m.id, name: m.name, missing: true };
      const ageDays = s.fetchedDate ? Math.max(0, A.daysBetween(s.fetchedDate, today)) : null;
      return { id: m.id, name: m.name, missing: false, value: s.rows[s.rows.length - 1].value,
        lastObs: s.lastObs || s.rows[s.rows.length - 1].date, source: s.source || 'FRED', route: s.route || '',
        fetchedDate: s.fetchedDate || null, ageDays, stale: ageDays != null && ageDays > 0 };
    });
    const ages = macroMeta.filter(x => !x.missing && x.ageDays != null).map(x => x.ageDays);
    if (ages.length) macroAgeDays = Math.max(...ages);
    const out = A.evaluate({
      prices, priceProblem: pv ? pv.errors.join('；') : '尚未获取行情', macro, macroAgeDays,
      holding: core.holding, protections: core.protections, events: core.events, today
    });
    return { now, today, pv, macro, macroAgeDays, macroMeta, out };
  }


  /* =====================================================
   * 6.5 QQQ K线图（Canvas；红涨绿跌；标记=辅助指标条件首次满足日，仅展示不改规则）
   * ===================================================== */
  const MARK_STYLE = {
    dtAttack:   { color: '#a78bfa', shape: '▲', pos: 'below', name: '动态BIAS进攻', basis: 'DT20≤-5且Vpct>33，历史60日胜率71.6%/期望+4.43%（155样本）' },
    bias60Low:  { color: '#60a5fa', shape: '●', pos: 'below', name: 'BIAS60进攻区', basis: 'BIAS60≤-10%，历史TQQQ未来60日上涨概率73.9%（23事件）' },
    bias60High: { color: '#f87171', shape: '▼', pos: 'above', name: 'BIAS60下跌风险区', basis: 'BIAS60≥+15%，历史QQQ未来252日下跌概率80.0%（22事件）' },
    entry63:    { color: '#34d399', shape: '■', pos: 'below', name: '原策略入场条件', basis: '63日收益率≤5%首次满足（原策略正常入场条件）' },
    exit126:    { color: '#f59e0b', shape: '■', pos: 'above', name: '原策略退出条件', basis: '126日收益率≥25%首次满足（原策略退出条件）' }
  };
  let chartRange = 252, chartData = null, chartGeom = null, chartLoading = false;
  function maSeries(prices, w) {
    const out = new Array(prices.length).fill(null); let sum = 0;
    for (let i = 0; i < prices.length; i++) { sum += prices[i].close; if (i >= w) sum -= prices[i - w].close; if (i >= w - 1) out[i] = sum / w; }
    return out;
  }
  function drawChart() {
    const cv = $('klineCanvas'); if (!cv || !chartData) return;
    const prices = chartData.prices, markers = chartData.markers;
    const start = Math.max(0, prices.length - chartRange);
    const view = prices.slice(start);
    const ma20 = maSeries(prices, 20), ma60 = maSeries(prices, 60);
    const hasOhlc = view.some(x => Number.isFinite(x.open) && Number.isFinite(x.high) && Number.isFinite(x.low));
    const ks = $('klineStatus');
    if (ks) ks.textContent = `数据至 ${prices[prices.length - 1].date} · ${hasOhlc ? '日K（含OHLC）' : '仅收盘价（折线）'}${chartData.staleLabel ? ' · 缓存展示，不出信号' : ''}${chartLoading ? ' · 正在后台更新…' : ''}`;
    $('klineNote').textContent = (chartData.staleLabel ? chartData.staleLabel + ' ' : '') + (hasOhlc
      ? `日K红涨绿跌，蓝线MA20、橙线MA60；OHLC与收盘同口径（${chartData.adj}）。点按K线看当日OHLC与标记。标记每次打开由历史行情重新计算，不靠本地保存，历史数据在、过去标记自动重现。`
      : '当前数据源/缓存只有收盘价，已降级为收盘价折线（蓝线MA20、橙线MA60）；重新更新数据后可显示K线。点按看当日收盘与标记。标记每次打开由历史行情重新计算，不靠本地保存。');
    const recent = markers.filter(m => m.index >= start).slice(-12).reverse();
    $('klineMarkers').innerHTML = recent.length ? recent.map(m => { const st = MARK_STYLE[m.type];
      return `<div><span style="color:${st.color};font-weight:700">${st.shape}</span> <b>${esc(m.date)}</b> ${esc(m.label)} · ${esc(m.value)}</div>`; }).join('')
      : '<div class="muted">当前区间内无标记（条件未首次满足）。</div>';
    if (!cv.getContext) return;
    const dark = !document.documentElement || !document.documentElement.dataset || document.documentElement.dataset.theme !== 'light';
    const W = cv.clientWidth || 640, H = 300, dpr = (window.devicePixelRatio || 1);
    cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + 'px';
    const ctx = cv.getContext('2d'); if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const padL = 6, padR = 52, padT = 14, padB = 22, plotW = W - padL - padR, plotH = H - padT - padB;
    let lo = Infinity, hi = -Infinity;
    view.forEach((x, j) => { const i = start + j;
      lo = Math.min(lo, hasOhlc && Number.isFinite(x.low) ? x.low : x.close, ma20[i] || Infinity, ma60[i] || Infinity);
      hi = Math.max(hi, hasOhlc && Number.isFinite(x.high) ? x.high : x.close, ma20[i] || -Infinity, ma60[i] || -Infinity); });
    const padY = (hi - lo) * 0.08 || 1; lo -= padY; hi += padY;
    const X = j => padL + (j + 0.5) * plotW / view.length;
    const Y = v => padT + (hi - v) / (hi - lo) * plotH;
    chartGeom = { start, view, X, plotW, padL };
    ctx.font = '11px sans-serif';
    for (let g = 0; g <= 4; g++) { const v = lo + (hi - lo) * g / 4, y = Y(v);
      ctx.strokeStyle = dark ? '#232b37' : '#eef0f3'; ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
      ctx.fillStyle = dark ? '#98a2b3' : '#5c6575'; ctx.fillText(v.toFixed(0), padL + plotW + 6, y + 4); }
    // 日期刻度
    ctx.fillStyle = dark ? '#98a2b3' : '#5c6575';
    [0, Math.floor(view.length / 2), view.length - 1].forEach(j => { if (view[j]) ctx.fillText(view[j].date.slice(0, 7), Math.min(X(j) - 16, W - 70), H - 6); });
    const bw = Math.max(1, Math.min(9, plotW / view.length * 0.65));
    if (hasOhlc) {
      view.forEach((x, j) => { if (!Number.isFinite(x.open)) return;
        const up = x.close >= x.open, col = up ? '#f04438' : '#12b76a'; // 红涨绿跌（深色下提亮）
        ctx.strokeStyle = col; ctx.fillStyle = col;
        ctx.beginPath(); ctx.moveTo(X(j), Y(x.high)); ctx.lineTo(X(j), Y(x.low)); ctx.stroke();
        const y1 = Y(Math.max(x.open, x.close)), y2 = Y(Math.min(x.open, x.close));
        ctx.fillRect(X(j) - bw / 2, y1, bw, Math.max(1, y2 - y1)); });
    } else {
      ctx.strokeStyle = dark ? '#eef1f6' : '#161a22'; ctx.lineWidth = 1.6; ctx.beginPath();
      view.forEach((x, j) => j ? ctx.lineTo(X(j), Y(x.close)) : ctx.moveTo(X(j), Y(x.close))); ctx.stroke(); ctx.lineWidth = 1;
    }
    const drawMa = (arr, col) => { ctx.strokeStyle = col; ctx.lineWidth = 1.2; ctx.beginPath(); let started = false;
      view.forEach((x, j) => { const v = arr[start + j]; if (v == null) return;
        started ? ctx.lineTo(X(j), Y(v)) : ctx.moveTo(X(j), Y(v)); started = true; }); ctx.stroke(); ctx.lineWidth = 1; };
    drawMa(ma20, '#60a5fa'); drawMa(ma60, '#f59e0b');
    // 标记：同日多标记纵向错开
    const byIndex = {};
    markers.filter(m => m.index >= start).forEach(m => { (byIndex[m.index] = byIndex[m.index] || []).push(m); });
    Object.entries(byIndex).forEach(([idx, ms]) => { const i = Number(idx), j = i - start, x = prices[i];
      let aboveN = 0, belowN = 0;
      ms.forEach(m => { const st = MARK_STYLE[m.type]; if (!st) return;
        const base = st.pos === 'above' ? Y(Number.isFinite(x.high) ? x.high : x.close) - 8 - aboveN++ * 13
                                       : Y(Number.isFinite(x.low) ? x.low : x.close) + 14 + belowN++ * 13;
        ctx.fillStyle = st.color; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(st.shape, X(j), Math.max(11, Math.min(H - 24, base))); ctx.textAlign = 'left'; }); });
  }
  function renderChart(prices) {
    if (!prices) { chartData = null;
      const cv = $('klineCanvas'); if (cv && cv.getContext) { const ctx = cv.getContext('2d'); if (ctx) ctx.clearRect(0, 0, cv.width, cv.height); }
      $('klineNote').textContent = chartLoading ? 'K线加载中：正在拉取行情（多线路竞速），拉到后自动绘制…' : 'K线不可用：行情数据不足、过期或未通过校验。点「刷新K线」重试。';
      const ks0 = $('klineStatus'); if (ks0) ks0.textContent = chartLoading ? 'K线加载中…' : 'K线暂无数据，可点「刷新K线」重试';
      $('klineMarkers').innerHTML = ''; $('klineTip').textContent = ''; return; }
    chartData = { prices, markers: A.chartMarkers(prices), adj: priceCache ? priceCache.adj : '', staleLabel: renderChart.staleLabel || '' };
    drawChart();
  }
  function initChart() {
    [[126, 'btnRange126'], [252, 'btnRange252'], [756, 'btnRange756']].forEach(([n, id]) => {
      const b = $(id); if (b && b.addEventListener) b.addEventListener('click', () => { chartRange = n;
        [126, 252, 756].forEach(k => { const x = $('btnRange' + k); if (x) x.className = k === n ? 'small primary' : 'small'; });
        drawChart(); });
    });
    const rb = $('btnKlineRetry');
    if (rb && rb.addEventListener) rb.addEventListener('click', () => refresh(true));
    const cv = $('klineCanvas');
    if (cv && cv.addEventListener) {
      const pick = ev => { if (!chartGeom || !chartData) return;
        const rect = cv.getBoundingClientRect ? cv.getBoundingClientRect() : { left: 0 };
        const px = (ev.touches && ev.touches[0] ? ev.touches[0].clientX : ev.clientX) - rect.left;
        const j = Math.max(0, Math.min(chartGeom.view.length - 1, Math.floor((px - chartGeom.padL) / chartGeom.plotW * chartGeom.view.length)));
        const i = chartGeom.start + j, x = chartData.prices[i];
        const ms = chartData.markers.filter(m => m.index === i);
        $('klineTip').innerHTML = `<b>${esc(x.date)}</b> ` + (Number.isFinite(x.open)
          ? `开 ${f2(x.open)} 高 ${f2(x.high)} 低 ${f2(x.low)} 收 ${f2(x.close)}` : `收 ${f2(x.close)}`) +
          (ms.length ? ' · ' + ms.map(m => `<span style="color:${MARK_STYLE[m.type].color};font-weight:700">${MARK_STYLE[m.type].shape}</span> ${esc(m.label)}（${esc(m.value)}）`).join('；') : '');
      };
      cv.addEventListener('click', pick); cv.addEventListener('touchstart', pick, { passive: true });
    }
    if (window.addEventListener) window.addEventListener('resize', () => drawChart());
  }

  /* =====================================================
   * 6. 渲染
   * ===================================================== */
  const flagTxt = f => f === true ? '<span class="hit">触发</span>' : f === false ? '<span class="ok">未触发</span>' : '<span class="no">数据缺失</span>';
  function render() {
    const c = compute(), o = c.out;
    // --- 策略判断
    const cls = o.status === 'SIGNAL' ? (o.action === 'TO_TQQQ' ? 'go' : o.action === 'TO_QQQ' ? 'warn' : 'hold')
      : (o.status === 'CANDIDATE' || o.status === 'PROTECTED') ? 'warn' : 'bad';
    $('signal').className = 'sig ' + cls;
    $('signal').textContent = o.headline;
    $('reason').textContent = o.reason || '';
    $('exec').textContent = !o.signalDate ? '' : (o.action === 'TO_TQQQ' || o.action === 'TO_QQQ')
      ? `信号依据 ${o.signalDate} 收盘数据；请于下一交易日 ${o.execDate} 执行（已按美股节假日历顺延）`
      : `依据 ${o.signalDate} 收盘数据`;
    $('warnings').innerHTML = o.warnings.map(w => `<div class="banner warn">${esc(w)}</div>`).join('');
    $('altSignal').innerHTML = (o.status === 'CANDIDATE' && o.base)
      ? `<div class="banner info">若人工判定<b>不是</b>独立系统性风险（例如归属原事件），常规价格信号为：<b>${esc(o.base.action === 'TO_TQQQ' ? '切换TQQQ' : o.base.action === 'TO_QQQ' ? '切回QQQ' : '保持' + core.holding)}</b>——${esc(o.base.reason)}</div>` : '';
    const macroStale = c.macroMeta.filter(x => x.stale), macroMissing = c.macroMeta.filter(x => x.missing);
    $('updateTime').textContent = `行情抓取：${priceCache ? fmtTime(priceCache.fetchedAt) : '未更新'}；宏观：${macroMissing.length ? '缺失 ' + macroMissing.map(x => x.id).join('、') : macroStale.length ? `使用旧数据（最旧已 ${c.macroAgeDays} 天未更新）` : macroCache ? '已更新（' + fmtTime(macroCache.updatedAt) + '）' : '未更新'}`;

    // --- 行情
    const r = o.returns;
    if (r) {
      $('price').textContent = '$' + f2(r.latest.close); $('priceDate').textContent = r.latest.date;
      $('r63').textContent = fPct(r.r63); $('r126').textContent = fPct(r.r126);
    } else { ['price', 'priceDate', 'r63', 'r126'].forEach(k => $(k).textContent = '—'); }
    $('priceSource').textContent = priceCache ? `来源：${priceCache.source} · 线路：${priceCache.route} · 口径：${priceCache.adj}（复权价可能与券商报价不同）` : '暂无行情';
    const pw = [];
    if (c.pv && !c.pv.ok) pw.push(`<div class="banner bad">缓存行情未通过校验：${esc(c.pv.errors.join('；'))}</div>`);
    if (c.pv && c.pv.ok) for (const w of c.pv.warnings) pw.push(`<div class="banner info">${esc(w)}</div>`);
    const et = A.etClock(c.now);
    if (!A.isWeekday(et.date)) pw.push('<div class="banner info">美股周末休市，最新收盘为上一交易日，属正常。</div>');
    if (A.isHoliday(et.date)) pw.push('<div class="banner info">今日为美股节假日休市，最新收盘为上一交易日，属正常。</div>');
    if (priceCache && (priceCache.id === 'stooq' || priceCache.id === 'sina')) pw.push('<div class="banner warn">当前为不含分红的价格口径，与复权口径数据源的收益率会有细微差异（2026-12-27 实测：63日相差约0.16个百分点）。</div>');
    if (priceCache && priceCache.id === 'eastmoney') pw.push('<div class="banner info">东方财富前复权已于 2026-12-27 与 Yahoo adjclose 核对一致；仍建议偶尔对照券商核对。</div>');
    $('priceWarn').innerHTML = pw.join('');
    if (c.pv && c.pv.ok) { renderChart.staleLabel = ''; renderChart(c.pv.prices); }
    else if (priceCache && Array.isArray(priceCache.prices) && priceCache.prices.length) {
      // 离线/缓存：用缓存历史行情重算标记并标注数据日期；信号仍按过期规则拒绝，不受影响
      renderChart.staleLabel = `缓存行情（数据至 ${priceCache.prices[priceCache.prices.length - 1].date}，离线或未通过最新校验，仅看历史K线与标记，不出信号）。`;
      renderChart(priceCache.prices.slice().sort((a, b) => a.date < b.date ? -1 : 1));
    } else renderChart(null);

    // --- BIAS 乖离率（日线辅助指标；仅行情通过校验时计算，过期/校验失败显示不可用，不用旧数据冒充）
    if (c.pv && c.pv.ok) {
      const bs = A.biasAll(c.pv.prices);
      const zoneOf = (n, b) => A.biasZone(n, b ? b.value : null);
      const z30 = zoneOf(30, bs.b30), z60 = zoneOf(60, bs.b60), z126 = zoneOf(126, bs.b126);
      $('bias30').textContent = bs.b30 ? fPct(bs.b30.value) : '不可用';
      $('bias60').textContent = bs.b60 ? fPct(bs.b60.value) : '不可用';
      $('bias126').textContent = bs.b126 ? fPct(bs.b126.value) : '不可用';
      $('bias30Zone').textContent = z30.label;
      $('bias60Zone').textContent = z60.label;
      $('bias126Zone').textContent = z126.label;
      const hint = A.biasHint(bs.b60 ? bs.b60.value : null);
      $('biasHint').innerHTML = `<div class="banner info">${esc(hint.text)}</div>`;
      $('biasZones').innerHTML = [z30, z60, z126].map(z =>
        `<div><span class="pill">${esc(z.label)}</span> ${esc(z.text)}</div>`).join('');
      const yl = A.biasYearline(c.pv.prices);
      const yTxt = (v, need) => v == null ? `数据不足（需${need}日，现${yl.bars}日）` : fPct(v);
      $('biasY1').textContent = yTxt(yl.y1, yl.need.y1);
      $('biasY5').textContent = yTxt(yl.y5, yl.need.y5);
      $('biasY10').textContent = yTxt(yl.y10, yl.need.y10);
      const ycls = yl.level === 'bubble' || yl.level === 'alert' ? 'banner bad'
        : yl.level === 'hot' ? 'banner warn' : 'banner info';
      $('biasYearline').innerHTML = `<div class="${ycls}">年线偏离等级：<b>${esc(yl.label)}</b>` +
        (yl.run5gt60 != null && yl.run5gt60 > 0 ? `；BIAS5年已连续高于60% 约 ${yl.run5gt60.toFixed(2)} 年（历史持续约1年后熊市风险明显增加）` : '') +
        `。分层：正常 5年&lt;50%且10年&lt;100% / 偏热 5年50~60%或10年100~130% / 警戒 5年&gt;60%持续&gt;0.5年或10年&gt;130% / 泡沫警戒 5年&gt;75%或10年&gt;150%或5年&gt;60%持续&gt;1年。仅提示，小样本参考。</div>`;
      // --- 动态 BIAS（DT20 + 波动率环境；仅提示，不参与信号）
      const dt = A.biasDT(c.pv.prices);
      if (dt.available) {
        const sgn = x => (x > 0 ? '+' : '') + x.toFixed(2);
        $('dtD').textContent = sgn(dt.d) + '%';
        $('dtT').textContent = dt.t === 0 ? '0 天（在均线上）' : `${dt.t > 0 ? '+' : ''}${dt.t} 天（${dt.t > 0 ? '均线上方' : '均线下方'}）`;
        $('dtDT').textContent = sgn(dt.dt);
        $('dtV20').textContent = dt.v20.toFixed(2) + '%';
        $('dtVpct').textContent = dt.vpct.toFixed(1);
        $('dtVolLabel').textContent = dt.volLabel + '（动态分位）';
        $('dtState').textContent = dt.label;
        const dcls = dt.state === 'attack' ? 'banner info' : dt.state === 'lowvol' || dt.state === 'near' ? 'banner warn' : 'banner info';
        $('dtExplain').innerHTML = `<div class="${dcls}"><b>${esc(dt.label)}</b>：${esc(dt.text)}。当前 V20=${dt.v20.toFixed(2)}%，在过去252日中排 ${dt.vpct.toFixed(1)} 分位（${esc(dt.volLabel)}）；分位是动态阈值，随过去一年市场环境自动调整，不是固定数值。</div>`;
      } else {
        ['dtD', 'dtT', 'dtDT', 'dtV20', 'dtVpct', 'dtState'].forEach(k => $(k).textContent = '不可用');
        $('dtVolLabel').textContent = '不可用';
        $('dtExplain').innerHTML = `<div class="banner bad">动态 BIAS 不可用：需要 ${dt.need} 个交易日（252日波动分位+20日），当前仅 ${dt.bars} 日，不用短窗口冒充。</div>`;
      }
    } else {
      ['bias30', 'bias60', 'bias126', 'biasY1', 'biasY5', 'biasY10'].forEach(k => $(k).textContent = '不可用');
      ['bias30Zone', 'bias60Zone', 'bias126Zone'].forEach(k => $(k).textContent = '不可用');
      $('biasHint').innerHTML = '<div class="banner bad">BIAS 不可用：行情数据不足、过期或未通过校验，不使用旧数据计算。</div>';
      $('biasZones').innerHTML = '';
      $('biasYearline').innerHTML = '<div class="banner bad">年线偏离不可用：行情数据不足、过期或未通过校验。</div>';
      ['dtD', 'dtT', 'dtDT', 'dtV20', 'dtVpct', 'dtState'].forEach(k => $(k).textContent = '不可用');
      $('dtVolLabel').textContent = '不可用';
      $('dtExplain').innerHTML = '<div class="banner bad">动态 BIAS 不可用：行情数据不足、过期或未通过校验，不使用旧数据计算。</div>';
    }

    // --- 宏观
    const m = c.macro, tb = [];
    const row = (n, v, d) => `<tr><td>${n}</td><td class="r">${v}</td><td class="r muted">${d || '—'}</td></tr>`;
    tb.push('<tr><th>指标</th><th class="r">数值</th><th class="r">最新观察日</th></tr>');
    if (m) {
      const u = (x, s) => x == null ? '<span class="no">缺失</span>' : f2(x) + s;
      tb.push(row('CPI同比', u(m.cpi.yoy, '%'), m.cpi.date));
      tb.push(row('CPI较6个月前加速', u(m.cpi.accel, ' pp'), m.cpi.date));
      tb.push(row('2年期国债收益率3个月变化', u(m.dgs.change, ' pp'), m.dgs.date));
      tb.push(row('联邦基金利率6个月变化', u(m.fed.change, ' pp'), m.fed.date));
      tb.push(row('房价同比', u(m.home.yoy, '%'), m.home.date));
      tb.push(row('房价较6个月前加速', u(m.home.accel, ' pp'), m.home.date));
      tb.push(row('STLFSI4', u(m.stl.value, ''), m.stl.date));
      tb.push(row('风险计数', `${m.riskCount} 项触发${m.unknownCount ? `，${m.unknownCount} 项缺失` : ''}${m.severe ? '，<span class="no">严重金融风险</span>' : ''}`, ''));
      tb.push(`<tr><td colspan="3" class="muted">CPI风险 ${flagTxt(m.flags.cpi)} · 利率风险 ${flagTxt(m.flags.rate)} · 房价风险 ${flagTxt(m.flags.home)} · 金融风险 ${flagTxt(m.flags.fin)}</td></tr>`);
    } else tb.push('<tr><td colspan="3" class="muted">暂无宏观数据</td></tr>');
    document.querySelector('#macroTable tbody').innerHTML = tb.join('');
    const staleMeta = c.macroMeta.filter(x => x.stale), missMeta = c.macroMeta.filter(x => x.missing);
    const oldest = staleMeta.slice().sort((a, b) => b.ageDays - a.ageDays)[0];
    $('macroBanner').innerHTML =
      (missMeta.length ? `<div class="banner bad">宏观指标缺失且无缓存：${missMeta.map(x => esc(x.id)).join('、')}，无法排除保护候选，暂不出信号。</div>` : '') +
      (oldest ? `<div class="banner ${oldest.ageDays > 60 ? 'bad' : 'warn'}">宏观数据为旧数据：${staleMeta.map(x => esc(x.id)).join('、')} 未能更新，最旧抓取于 ${esc(oldest.fetchedDate)}，已 ${oldest.ageDays} 天未更新${oldest.ageDays > 60 ? '（超过60天，风险判断可能滞后，请人工核对）' : ''}。宏观以月度发布为主，不必天天更新；新数据获取成功后自动替换。</div>` : '');
    $('macroDetail').innerHTML = c.macroMeta.map(x => x.missing
      ? `<div>${esc(x.id)}（${esc(x.name)}）：<span class="no">缺失，无缓存</span></div>`
      : `<div>${esc(x.id)}（${esc(x.name)}）：最新值 ${f2(x.value)} · 观察日 ${esc(x.lastObs)} · 来源 ${esc(x.source)}${x.route ? ' / ' + esc(x.route) : ''} · 抓取 ${esc(x.fetchedDate || '—')} · ${x.stale ? `<span class="hit">旧数据，已 ${x.ageDays} 天未更新</span>` : '<span class="ok">今日已更新</span>'}</div>`).join('');
    $('macroSource').textContent = macroCache ? '来源：可直连备用源（BLS/纽约联储）与 FRED 并行竞速，失败切财政部/ALFRED；获取失败时用上次成功缓存顶替并标注天数。显示当前可见最新值含后续修订，本应用不做历史回测' : '';

    // --- 仓位与保护
    $('holding').textContent = core.holding;
    const prot = o.protection;
    const lastP = core.protections[core.protections.length - 1];
    $('protection').textContent = prot ? '保护中' : (m && m.candidate ? '候选，待确认' : '未启动');
    $('protectStart').textContent = prot ? prot.start : '—';
    $('protectEnd').textContent = prot ? `${prot.end} / ${A.daysBetween(c.today, prot.end)}天` : '—';
    $('btnCancelProtect').disabled = !prot;
    $('protectHistory').innerHTML =
      core.protections.slice().reverse().map(p => `<div><b>${esc(p.start)} ~ ${esc(p.end)}</b><span class="pill">${p.status === 'cancelled' ? '已提前取消' : (c.today >= p.end ? '已到期' : '进行中')}</span><br>确认：${fmtTime(p.confirmedAt)}<br>理由：${esc(p.reason)}${p.status === 'cancelled' ? `<br>取消：${esc(p.cancelDate)}（${fmtTime(p.cancelledAt)}）<br>取消原因：${esc(p.cancelReason)}` : ''}</div>`).join('') +
      core.triggers.slice().reverse().map(t => `<div>候选触发 ${esc(t.date)}：风险数 ${t.riskCount}${t.severe ? '，严重金融风险' : ''}${t.duringProtection ? '（保护期内，未重置计时）' : ''}</div>`).join('') ||
      '<div class="muted">暂无记录</div>';
    if (!core.protections.length && !core.triggers.length) $('protectHistory').innerHTML = '<div class="muted">暂无记录</div>';

    // --- 事件
    const ev = A.activeEvent(core.events);
    $('eventStatus').innerHTML = ev ? `当前外部冲击：<b>${esc(ev.name)}</b>（自 ${esc(ev.startDate)}，归属窗口至 ${A.eventWindowEnd(ev)}）。入场规则已临时改为 126日≤-10%。` : '当前无外部冲击（正常市场规则）。';
    $('btnEventStart').disabled = !!ev; $('btnEventEnd').disabled = !ev;
    $('eventHistory').innerHTML = core.events.slice().reverse().map(e =>
      `<div><b>${esc(e.name)}</b><span class="pill">${e.endDate ? '已结束 ' + esc(e.endDate) : '进行中'}</span> <button class="small" data-edit="${esc(e.id)}">修正/归属</button><br>开始 ${esc(e.startDate)} · 归属窗口至 ${A.eventWindowEnd(e)}${e.relatedMacro ? '<br>关联宏观风险：' + esc(e.relatedMacro) : ''}${e.note ? '<br>说明：' + esc(e.note) : ''}${e.endReason ? '<br>结束理由：' + esc(e.endReason) : ''}${e.adjustments.length ? '<br>人工调整 ' + e.adjustments.length + ' 次（见日志）' : ''}</div>`).join('') || '';

    // --- 接口状态
    renderStatus(c);
    // --- 日志
    $('logs').innerHTML = core.logs.slice(0, 120).map(l => `<div>${fmtTime(l.t)} <span class="pill">${esc(l.type)}</span><br>${esc(l.message)}</div>`).join('') || '<div class="muted">暂无记录</div>';
    $('workerUrl').value = core.config.workerUrl || '';
  }

  function renderStatus(c) {
    const lines = [];
    if (priceCache) {
      const pv = c.pv; const stale = !pv || !pv.ok;
      lines.push(`<div>行情接口：<b>${esc(priceCache.source)}</b> · 线路 ${esc(priceCache.route)} · ${priceCache.responseMs}ms · ${stale ? '<span class="no">已过期/未通过校验</span>' : '<span class="ok">有效</span>'}</div>`);
    } else lines.push('<div>行情接口：<span class="no">尚无有效数据</span></div>');
    if (macroCache) {
      const parts = MACRO.map(m => { const s = macroCache.series[m.id]; return s ? `${m.id}（${esc(s.source || 'FRED')} / ${esc(s.route)}，抓取${esc(s.fetchedDate)}，观察${esc(s.lastObs)}）` : `<span class="no">${m.id}：缺失</span>`; });
      lines.push(`<div>宏观接口：<br><span class="muted">${parts.join('<br>')}</span></div>`);
      lines.push(`<div>宏观数据年龄：${c.macroAgeDays == null ? '—' : c.macroAgeDays > 60 ? `<span class="no">旧数据已 ${c.macroAgeDays} 天（>60天，强提示人工核对，仍允许信号）</span>` : c.macroAgeDays > 0 ? `<span class="hit">使用旧数据，最旧已 ${c.macroAgeDays} 天未更新（允许信号）</span>` : '<span class="ok">今日已更新</span>'}</div>`);
    } else lines.push('<div>宏观接口：<span class="no">尚无有效数据</span></div>');
    const fail = attempts.find(a => !a.ok);
    lines.push(`<div>最近请求：${attempts[0] ? fmtTime(attempts[0].t) : '—'}</div>`);
    if (lastErrors.price || lastErrors.macro) lines.push(`<div class="banner bad">${esc((lastErrors.price ? '行情：' + lastErrors.price : '') + (lastErrors.macro ? '\n宏观：' + lastErrors.macro : '')).replace(/\n/g, '<br>')}</div>`);
    else if (fail) lines.push(`<div class="muted">最近一次失败：${esc(fail.label)} / ${esc(fail.route)}：${esc(fail.error)}</div>`);
    $('status').innerHTML = lines.join('');
    $('attempts').innerHTML = attempts.slice(0, 40).map(a => `<div>${fmtTime(a.t)} ${esc(a.label)} <span class="pill">${esc(a.route)}</span> ${a.ok ? '<span class="ok">成功</span>' : '<span class="no">失败</span>'} ${a.ms ? a.ms + 'ms' : ''}<br><span class="muted">${esc(a.error || a.note || '')}</span></div>`).join('') || '<div class="muted">暂无</div>';
  }
  function setBusyText(t) { $('status').innerHTML = `<div class="banner info">${esc(t)}</div>`; }

  /* =====================================================
   * 7. 弹窗表单
   * ===================================================== */
  function askForm(title, fields, opts) {
    opts = opts || {};
    return new Promise(resolve => {
      const dlg = $('dlg'); let result = null;
      $('dlgTitle').textContent = title; $('dlgMsg').textContent = '';
      $('dlgBody').innerHTML = (opts.note ? `<div class="banner ${opts.noteClass || 'info'}">${esc(opts.note)}</div>` : '') + fields.map(f => {
        const id = 'f_' + f.id, req = f.required ? 'required' : '';
        const el = f.type === 'textarea' ? `<textarea id="${id}" rows="3" ${req}>${esc(f.value || '')}</textarea>` : `<input id="${id}" type="${f.type || 'text'}" value="${esc(f.value || '')}" ${req}>`;
        return `<label for="${id}">${esc(f.label)}</label>${el}`;
      }).join('');
      $('dlgOk').textContent = opts.okText || '确认';
      $('dlgOk').onclick = e => {
        e.preventDefault();
        if (!$('dlgForm').reportValidity()) return;
        const v = {}; fields.forEach(f => v[f.id] = $('f_' + f.id).value.trim());
        const err = opts.validate && opts.validate(v);
        if (err) { $('dlgMsg').textContent = err; return; }
        result = v; dlg.close('ok');
      };
      dlg.addEventListener('close', () => resolve(result), { once: true });
      dlg.showModal();
    });
  }

  /* =====================================================
   * 8. 人工操作
   * ===================================================== */
  async function setHolding(v) {
    if (core.holding === v) return;
    const r = await askForm('记录实际持仓', [], { note: `把记录持仓从 ${core.holding} 改为 ${v}。请确认你已在券商完成对应交易。`, okText: '确认记录' });
    if (!r) return;
    const before = core.holding; core.holding = v;
    log('holding', `修改持仓：${before} → ${v}`, { before, after: v }); render();
  }

  async function confirmProtection() {
    const c = compute(), today = c.today;
    if (A.activeProtection(core.protections, today)) {
      log('trigger', '保护期内再次尝试启动：已拒绝（固定9个月，不重新计时）');
      alert('保护已在进行：固定9个月，重复触发不重新计时、不延长。'); render(); return;
    }
    if (!c.macro || !c.macro.candidate) { alert('当前宏观指标没有达到保护候选条件（风险数≥2 或 严重金融风险），无法启动。'); return; }
    const inWin = A.attributionFor(core.events, today);
    const v = await askForm('确认启动9个月宏观保护', [
      { id: 'start', label: '保护开始日期', type: 'date', value: today, required: true },
      { id: 'reason', label: '判定为“独立系统性风险”的证据与理由', type: 'textarea', required: true }
    ], {
      note: inWin.length ? `注意：当前处于外部事件「${inWin.map(e => e.name).join('、')}」的3个月归属窗口内，默认应归属原事件；仅在有充分独立证据时才启动。` : '启动后：期间禁止持有TQQQ，固定9个月，不可延长；可提前人工取消（需理由）。',
      noteClass: inWin.length ? 'warn' : 'info', okText: '确认启动',
      validate: x => !A.isDate(x.start) ? '日期不合法' : x.start > today ? '开始日期不能晚于今天' : ''
    });
    if (!v) return;
    const r = A.startProtection(core.protections, { today, start: v.start, reason: v.reason, now: new Date() });
    if (!r.ok) { alert(r.error); return; }
    core.protections = r.protections;
    log('protect', `人工启动9个月宏观保护：${r.protection.start} ~ ${r.protection.end}；理由：${v.reason}`, r.protection);
    render();
  }

  async function cancelProtection() {
    const today = localDate(), cur = A.activeProtection(core.protections, today);
    if (!cur) return;
    const v = await askForm('提前取消宏观保护', [{ id: 'reason', label: '取消原因', type: 'textarea', required: true }],
      { note: `原保护期 ${cur.start} ~ ${cur.end}，取消后将记录原始起止、实际取消时间与原因，历史不会被删除。`, noteClass: 'warn', okText: '确认取消' });
    if (!v) return;
    const r = A.cancelProtection(core.protections, { today, reason: v.reason, now: new Date() });
    if (!r.ok) { alert(r.error); return; }
    core.protections = r.protections;
    log('protect', `人工提前取消宏观保护：原 ${r.before.start} ~ ${r.before.end}，取消于 ${today}；原因：${v.reason}`, { before: r.before, after: r.after });
    render();
  }

  async function startEvent() {
    const today = localDate();
    const v = await askForm('确认外部冲击事件开始', [
      { id: 'name', label: '事件名称（如：疫情、战争、能源危机）', required: true },
      { id: 'startDate', label: '事件开始日期', type: 'date', value: today, required: true },
      { id: 'note', label: '事件说明', type: 'textarea' },
      { id: 'relatedMacro', label: '关联宏观风险（可选）' }
    ], { note: '只有明确识别的外部冲击才可启用；普通下跌不算。启用后入场条件改为 126日收益率≤-10%。', okText: '确认开始' });
    if (!v) return;
    const r = A.startEvent(core.events, Object.assign({}, v, { now: new Date() }));
    if (!r.ok) { alert(r.error); return; }
    core.events = r.events; log('event', `确认外部冲击开始：${v.name}（${v.startDate}）`, r.event); render();
  }
  async function endEvent() {
    const ev = A.activeEvent(core.events); if (!ev) return;
    const today = localDate();
    const v = await askForm('结束外部冲击事件', [
      { id: 'endDate', label: '结束日期', type: 'date', value: today, required: true },
      { id: 'reason', label: '结束理由', type: 'textarea', required: true }
    ], { note: `结束「${ev.name}」后恢复正常规则：63日收益率≤5%入场。`, okText: '确认结束' });
    if (!v) return;
    const r = A.endEvent(core.events, { id: ev.id, endDate: v.endDate, reason: v.reason, now: new Date() });
    if (!r.ok) { alert(r.error); return; }
    core.events = r.events; log('event', `结束外部冲击：${ev.name}（${v.endDate}）；原因：${v.reason}`, r.event.adjustments.slice(-1)[0]); render();
  }
  async function editEvent(id) {
    const e = core.events.find(x => x.id === id); if (!e) return;
    const v = await askForm('修正事件 / 归属：' + e.name, [
      { id: 'name', label: '事件名称', value: e.name, required: true },
      { id: 'startDate', label: '开始日期（决定3个月归属窗口）', type: 'date', value: e.startDate, required: true },
      { id: 'relatedMacro', label: '关联宏观风险', value: e.relatedMacro },
      { id: 'note', label: '事件说明', type: 'textarea', value: e.note },
      { id: 'reason', label: '修改理由', type: 'textarea', required: true }
    ], { okText: '保存修改', validate: x => A.isDate(x.startDate) ? '' : '日期不合法' });
    if (!v) return;
    const r = A.editEvent(core.events, { id, changes: { name: v.name, startDate: v.startDate, relatedMacro: v.relatedMacro, note: v.note }, reason: v.reason, now: new Date() });
    if (!r.ok) { alert(r.error); return; }
    core.events = r.events;
    log('event', `修改事件「${e.name}」：理由：${v.reason}`, { before: r.before, after: r.after }); render();
  }

  /* =====================================================
   * 9. 备份 / 恢复
   * ===================================================== */
  function buildBackup() { return { app: 'AMLR_25-C', schema: 2, exportedAt: new Date().toISOString(), core, priceCache, macroCache, attempts }; }
  function exportBackup() {
    log('backup', '导出备份');
    const blob = new Blob([JSON.stringify(buildBackup(), null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `AMLR25C-backup-${localDate()}.json`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  function validateBackup(b) {
    if (!b || typeof b !== 'object' || b.app !== 'AMLR_25-C') return '不是 AMLR_25-C 备份文件';
    if (b.schema !== 2) return '备份版本不支持：' + b.schema;
    const c = b.core; if (!c || typeof c !== 'object') return '缺少 core 数据';
    if (!['QQQ', 'TQQQ'].includes(c.holding)) return '持仓字段非法';
    for (const k of ['protections', 'events', 'triggers', 'logs']) if (!Array.isArray(c[k])) return '缺少字段：' + k;
    if (!c.success || typeof c.success !== 'object') return '缺少 success 字段';
    for (const p of c.protections) {
      if (!A.isDate(p.start) || !A.isDate(p.end) || !['active', 'cancelled'].includes(p.status) || typeof p.reason !== 'string') return '保护记录格式非法';
      if (p.end !== A.addMonths(p.start, A.RULES.PROTECT_MONTHS)) return `保护记录 ${p.start} 的结束日期不是固定9个月`;
    }
    for (const e of c.events) {
      if (typeof e.name !== 'string' || !A.isDate(e.startDate) || !(e.endDate === null || A.isDate(e.endDate)) || !Array.isArray(e.adjustments)) return '事件记录格式非法';
    }
    for (const t of c.triggers) if (!A.isDate(t.date)) return '触发记录日期非法';
    if (c.protections.filter(p => p.status === 'active' && localDate() < p.end).length > 1) return '存在多个同时进行的保护期';
    if (c.events.filter(e => !e.endDate).length > 1) return '存在多个同时进行的外部事件';
    if (b.priceCache) {
      const p = b.priceCache.prices; if (!Array.isArray(p) || p.some(x => !A.isDate(x.date) || !(x.close > 0))) return '行情缓存格式非法';
    }
    if (b.macroCache) {
      const s = b.macroCache.series; if (!s || typeof s !== 'object') return '宏观缓存格式非法';
      for (const id of Object.keys(s)) if (!Array.isArray(s[id].rows) || s[id].rows.some(x => !A.isDate(x.date) || !Number.isFinite(x.value))) return '宏观缓存格式非法：' + id;
    }
    return null;
  }
  async function importBackup(file) {
    try {
      const b = JSON.parse(await file.text());
      const err = validateBackup(b);
      if (err) { alert('导入失败：' + err); return; }
      const ok = await askForm('导入备份', [], { note: `备份时间 ${fmtTime(b.exportedAt)}：${b.core.protections.length} 条保护记录、${b.core.events.length} 个事件、${b.core.logs.length} 条日志。导入将覆盖当前本地数据（会先自动保留一份当前数据快照）。`, noteClass: 'warn', okText: '确认覆盖' });
      if (!ok) return;
      await kvSet('snapshotBeforeImport', buildBackup());
      core = Object.assign(defaultCore(), b.core); core.config = Object.assign({ workerUrl: '' }, b.core.config);
      priceCache = b.priceCache || null; macroCache = b.macroCache || null; attempts = b.attempts || [];
      await Promise.all([savePrice(), saveMacro(), saveAttempts()]);
      log('backup', `导入备份成功（备份时间 ${b.exportedAt}）`); render();
    } catch (e) { alert('导入失败：' + e.message); }
  }

  /* =====================================================
   * 10. 每日更新（行情/宏观状态相互独立）
   * ===================================================== */
  let busy = false, ohlcRefetchTried = false;
  const cacheHasOhlc = () => !!(priceCache && Array.isArray(priceCache.prices) &&
    priceCache.prices.slice(-60).some(x => Number.isFinite(x.open) && Number.isFinite(x.high) && Number.isFinite(x.low)));
  async function refresh(force) {
    if (busy) return; busy = true; $('btnRefresh').disabled = true;
    setBusyText('正在更新数据（行情与宏观并行，多线路竞速）…');
    const today = localDate();
    // 旧缓存只有收盘价（K线降级折线）时，即使今天已抓过行情也自动重抓一次补 OHLC
    const needOhlc = !ohlcRefetchTried && priceCache && !cacheHasOhlc();
    if (needOhlc) ohlcRefetchTried = true;
    const jobs = [];
    if (force || core.success.price !== today || needOhlc) {
      chartLoading = true; render(); // 先用缓存画K线/标记并标明加载中，后台更新
      jobs.push(updatePrices().catch(e => { lastErrors.price = e.message; log('data', '行情更新失败：' + e.message.slice(0, 300)); })
        .finally(() => { chartLoading = false; render(); }));
    }
    if (force || core.success.macro !== today) {
      jobs.push(updateMacro(force).catch(e => { lastErrors.macro = e.message; }).finally(() => render()));
    }
    await Promise.all(jobs);
    if (lastErrors.price && !priceCache && !refresh._retried) {
      refresh._retried = true; busy = false; $('btnRefresh').disabled = false;
      setTimeout(() => refresh(true), 3000); // 无缓存且首抓失败：3秒后自动重试一次
    }
    try { recordTrigger(compute().macro); } catch (e) { /* ignore */ }
    await saveCore();
    busy = false; $('btnRefresh').disabled = false; render();
  }

  function initTheme() {
    const btn = $('btnTheme');
    const cur = () => (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.theme) || 'dark';
    const sync = () => { if (btn) btn.textContent = cur() === 'light' ? '深色' : '浅色'; };
    sync();
    if (btn && btn.addEventListener) btn.addEventListener('click', () => {
      const next = cur() === 'light' ? 'dark' : 'light';
      if (document.documentElement && document.documentElement.dataset) document.documentElement.dataset.theme = next;
      try { localStorage.setItem('amlr25c-theme', next); } catch (e) {}
      sync(); drawChart(); // 画布颜色随主题重绘
    });
  }

  /* =====================================================
   * 11. 启动
   * ===================================================== */
  async function init() {
    try {
      const [c, p, m, a] = await Promise.all([kvGet('core'), kvGet('priceCache'), kvGet('macroCache'), kvGet('attempts')]);
      if (c) { core = Object.assign(defaultCore(), c); core.config = Object.assign({ workerUrl: '' }, c.config); }
      priceCache = p || null; macroCache = m || null; attempts = a || [];
    } catch (e) { /* use defaults */ }
    showStorageWarn();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    $('btnRefresh').onclick = () => refresh(true);
    $('btnQQQ').onclick = () => setHolding('QQQ'); $('btnTQQQ').onclick = () => setHolding('TQQQ');
    $('btnProtect').onclick = confirmProtection; $('btnCancelProtect').onclick = cancelProtection;
    $('btnEventStart').onclick = startEvent; $('btnEventEnd').onclick = endEvent;
    $('eventHistory').addEventListener('click', e => { const id = e.target.getAttribute && e.target.getAttribute('data-edit'); if (id) editEvent(id); });
    $('btnExport').onclick = exportBackup;
    $('btnImport').onclick = () => $('backupFile').click();
    $('backupFile').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importBackup(f); };
    $('btnSaveWorker').onclick = () => {
      const v = $('workerUrl').value.trim();
      if (v && !/^https:\/\/[^\s]+$/.test(v)) { alert('代理地址必须以 https:// 开头'); return; }
      core.config.workerUrl = v; log('config', v ? '设置自建代理地址' : '清除自建代理地址'); render();
    };

    let deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredPrompt = e; $('btnInstall').hidden = false; });
    $('btnInstall').onclick = async () => { if (!deferredPrompt) return; deferredPrompt.prompt(); await deferredPrompt.userChoice; deferredPrompt = null; $('btnInstall').hidden = true; };

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('./sw.js').catch(e => console.error('SW 注册失败', e));
    }
    initTheme();
    initChart();
    render();
    refresh(false);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && (core.success.price !== localDate() || core.success.macro !== localDate())) refresh(false); });
  }
  init();
})();
