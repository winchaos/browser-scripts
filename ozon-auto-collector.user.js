// ==UserScript==
// @name         Ozon 搜索自动采集器
// @namespace    https://kuajing12345.com/
// @version      1.6.0
// @description  在 Ozon 搜索结果/类目/品牌页注入浮动按钮，配置 n8n Webhook + 选品规则（评分/评论数/价格/跟卖数/上架天数）后自动滚动抓取并批量推送符合规则的商品。基于原"毛子ERP"插件逻辑剥离，无登录鉴权。
// @author       昆仑
// @match        https://www.ozon.ru/*
// @match        https://ozon.ru/*
// @match        https://www.ozon.kz/*
// @match        https://ozon.kz/*
// @match        https://www.ozon.by/*
// @match        https://ozon.by/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      *
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 配置 & 状态
   * ========================================================== */
  const SCRIPT_NAME = 'Ozon 自动采集';
  const STORAGE_KEY_WEBHOOK = 'ozon_collector_webhook_url';
  const STORAGE_KEY_RULES = 'ozon_collector_rules';   // 选品规则
  const BATCH_SIZE = 5;             // 队列满 5 条推送一次（更早看到数据进 Sheets）
  const FLUSH_INTERVAL = 30000;     // 30 秒未满也强制推送
  const RETRY_INTERVAL = 60000;     // 推送失败 60 秒后重试
  const MAX_RETRY = 3;
  const CONCURRENCY = 6;            // 同时并发抓取数（流式并发池槽位）
  const SKU_DETAIL_DELAY = 0;       // 已废弃，保留兼容（流式池不再批间等待）

  // 运行状态
  const state = {
    isRunning: false,
    observer: null,
    scanThrottleTimer: null,
    isScanning: false,
    seenSku: new Set(),         // 已抓过的 sku（避免重复）
    pendingSku: new Set(),     // 抓取中
    queue: [],                  // 待推送队列
    retryCount: 0,
    flushTimer: null,
    counters: { scanned: 0, matched: 0, pushed: 0, failed: 0, pending: 0 },
    currentSku: null,
    scrollHandler: null,
  };

  /* ============================================================
   * 工具函数
   * ========================================================== */
  const log = (...args) => console.log('[Ozon采集]', ...args);
  const warn = (...args) => console.warn('[Ozon采集]', ...args);

  // 从 URL 提取商品 ID
  function extractSkuFromHref(href) {
    if (!href) return null;
    const m = href.match(/\/product\/(?:[^\/]*?-)?(\d{3,})(?:\/|\?|#|$)/);
    return m ? m[1] : null;
  }

  // 价格字符串 → 数字
  function parsePrice(s) {
    if (!s) return null;
    if (typeof s === 'number') return s;
    const cleaned = String(s).replace(/[^\d.,]/g, '').replace(/\s+/g, '').replace(',', '.');
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  // 节流
  function throttle(fn, wait) {
    let last = 0, timer = null;
    return (...args) => {
      const now = Date.now();
      const remain = wait - (now - last);
      if (remain <= 0) {
        clearTimeout(timer);
        last = now;
        fn(...args);
      } else if (!timer) {
        timer = setTimeout(() => {
          last = Date.now();
          timer = null;
          fn(...args);
        }, remain);
      }
    };
  }

  /* ============================================================
   * 选品规则过滤
   *   - rules 全空 = 不限，所有商品都推
   *   - 空值字段跳过该项判断
   *   - 任何一项不满足即整体不满足
   * ========================================================== */
  function num(v) {            // 安全转数字；空/非法返回 null
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function matchRules(product, rules) {
    if (!rules) return true;
    // 评分 ≥
    const minRating = num(rules.minRating);
    if (minRating !== null && (product.rating == null || product.rating < minRating)) return false;
    // 评论数区间
    const reviewsMin = num(rules.reviewsMin);
    const reviewsMax = num(rules.reviewsMax);
    if (reviewsMin !== null && (product.reviewsCount == null || product.reviewsCount < reviewsMin)) return false;
    if (reviewsMax !== null && (product.reviewsCount == null || product.reviewsCount > reviewsMax)) return false;
    // 价格区间
    const priceMin = num(rules.priceMin);
    const priceMax = num(rules.priceMax);
    if (priceMin !== null && (product.price == null || product.price < priceMin)) return false;
    if (priceMax !== null && (product.price == null || product.price > priceMax)) return false;
    // 跟卖数量区间
    const followMin = num(rules.followMin);
    const followMax = num(rules.followMax);
    if (followMin !== null && (product.followCount == null || product.followCount < followMin)) return false;
    if (followMax !== null && (product.followCount == null || product.followCount > followMax)) return false;
    return true;
  }

  /* ============================================================
   * buildSelectionCriteria — 根据当前选品规则生成标准字符串
   *   格式: "ozon | 评分≥4.0 | 评论10~100 | 价格500~3000 | 跟卖2~10"
   *   空值显示"不限"
   * ========================================================== */
  function buildSelectionCriteria() {
    const rules = GM_getValue(STORAGE_KEY_RULES, null) || {};
    const parts = ['ozon'];
    // 评分
    const r = num(rules.minRating);
    parts.push('评分' + (r !== null ? `≥${r}` : '不限'));
    // 评论数
    const rmin = rules.reviewsMin || '', rmax = rules.reviewsMax || '';
    parts.push('评论' + (rmin || rmax ? `${rmin || '0'}~${rmax || '∞'}` : '不限'));
    // 价格
    const pmin = rules.priceMin || '', pmax = rules.priceMax || '';
    parts.push('价格' + (pmin || pmax ? `${pmin || '0'}~${pmax || '∞'}` : '不限'));
    // 跟卖
    const fmin = rules.followMin || '', fmax = rules.followMax || '';
    parts.push('跟卖' + (fmin || fmax ? `${fmin || '0'}~${fmax || '∞'}` : '不限'));
    return parts.join(' | ');
  }

  /* ============================================================
   * 1. 从 tile DOM 提取列表页可见字段（评分、评论数、价格）
   * ========================================================== */
  function extractFromTile(tileEl) {
    // 评分
    let rating = null;
    const ratingEl = tileEl.querySelector('[class*="rating"], [data-widget*="rating"], .k1w4s');
    if (ratingEl) {
      const m = ratingEl.textContent.match(/(\d+[.,]?\d*)/);
      if (m) rating = parseFloat(m[1].replace(',', '.'));
    }
    // 评论数
    let reviewsCount = null;
    const reviewEls = tileEl.querySelectorAll('[class*="review"], [class*="comment"]');
    reviewEls.forEach(el => {
      if (reviewsCount === null) {
        const m = el.textContent.match(/(\d{1,5})/);
        if (m) reviewsCount = parseInt(m[1], 10);
      }
    });
    // 价格（取 tile 内的当前价）
    let price = null;
    const priceEls = tileEl.querySelectorAll('[class*="price"], [class*="Price"]');
    for (const el of priceEls) {
      const t = el.textContent.trim();
      if (/\d/.test(t) && t.length < 30) {
        const p = parsePrice(t);
        if (p !== null) { price = p; break; }
      }
    }
    return { rating, reviewsCount, price };
  }

  /* ============================================================
   * 2. Z(sku) — 调 Ozon entrypoint-api.bx 拿商品主信息
   *    返回: {title, price, originalPrice, cardPrice, coverImage,
   *           images, video, rating, reviewsCount, brand, sku, productUrl}
   * ========================================================== */
  async function fetchProductMain(sku) {
    const url = `${location.origin}/api/entrypoint-api.bx/page/json/v2?url=/product/${sku}/`;
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`entrypoint-api HTTP ${res.status}`);
    const json = await res.json();
    const ws = json.widgetStates || {};

    const findKey = prefix => Object.keys(ws).find(k => k.startsWith(prefix));
    const headingKey = findKey('webProductHeading-');
    const priceKey   = findKey('webPrice-');
    const reviewKey  = findKey('webReviewProductScore-');
    const galleryKey = findKey('webGallery-');
    const aspectsKey = findKey('webAspects-');

    const heading = headingKey ? JSON.parse(ws[headingKey]) : null;
    const price   = priceKey   ? JSON.parse(ws[priceKey])   : null;
    const review  = reviewKey  ? JSON.parse(ws[reviewKey]) : null;
    const gallery = galleryKey ? JSON.parse(ws[galleryKey]) : null;
    const aspects = aspectsKey ? JSON.parse(ws[aspectsKey]) : null;

    // 品牌：从 aspects 的 brand 字段取
    let brand = '';
    if (aspects?.aspects) {
      for (const a of aspects.aspects) {
        if (a && (a.name === 'brand' || a.title === 'Бренд' || a.title === 'Brand')) {
          brand = a.value || a.values?.[0] || '';
          break;
        }
      }
    }

    return {
      sku: String(sku),
      title: heading?.title || '',
      price: parsePrice(price?.price),
      originalPrice: parsePrice(price?.originalPrice),
      cardPrice: parsePrice(price?.cardPrice),
      coverImage: gallery?.coverImage?.replace(/\/wc\d+/g, '') || '',
      images: (gallery?.images || []).map(i => i.src || i).slice(0, 8),
      video: gallery?.videos?.[0] || '',
      rating: review?.totalScore ?? null,
      reviewsCount: review?.reviewsCount ?? null,
      brand: brand,
      // SEO 脚本：从顶层 json.seo.script 拿（maozi 对齐字段，不在 widgetStates 里）
      seoScript: String(json?.seo?.script || '').slice(0, 8000),
      // 富文本描述：fetchProductDescription 抓到后覆盖此占位（maozi 走 webDescription.richAnnotationJson）
      description: '',
      // 上架日期：Ozon entrypoint-api 未直接暴露此字段，留 null 占位。
      listingDate: null,
      productUrl: `${location.origin}/product/${sku}/`,
      searchUrl: location.href,
      collectedAt: new Date().toISOString(),
      source: 'ozon_userscript_v1'
    };
  }

  /* ============================================================
   * 3. oe(sku) — 调 Ozon /modal/otherOffersFromSellers 拿跟卖
   *    返回: { followMinPrice, followMaxPrice, followCount, sellers: [] }
   * ========================================================== */
  async function fetchOtherSellers(sku) {
    try {
      const url = `${location.origin}/api/entrypoint-api.bx/page/json/v2?url=/modal/otherOffersFromSellers?product_id=${sku}`;
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return { followMinPrice: null, followMaxPrice: null, followCount: 0, sellers: [] };
      const json = await res.json();
      const ws = json.widgetStates || {};
      const key = Object.keys(ws).find(k => k.startsWith('webSellerList-'));
      if (!key) return { followMinPrice: null, followMaxPrice: null, followCount: 0, sellers: [] };
      const data = JSON.parse(ws[key]);
      // 调试：第一个 seller 的完整 key 列表（定位字段名）
      const rawSellers = data.sellers || [];
      if (rawSellers.length > 0) {
        log(`[seller调试] sku=${sku} 第一个卖家对象 keys:`, Object.keys(rawSellers[0]), JSON.stringify(rawSellers[0]).slice(0, 500));
      }
      const sellers = rawSellers.map(s => ({
        // 多字段兜底：sellerName > seller > shopName > name > displayName > title
        // 再不行遍历对象取第一个 string 值
        seller: s.sellerName || s.seller || s.shopName || s.name || s.displayName || s.title || (() => {
          for (const v of Object.values(s)) {
            if (typeof v === 'string' && v.length > 0 && v.length < 100) return v;
          }
          return '';
        })(),
        price: parsePrice(s.price?.cardPrice?.price || s.price?.price)
      })).filter(s => s.price !== null);
      const prices = sellers.map(s => s.price).sort((a, b) => a - b);
      return {
        followMinPrice: prices[0] ?? null,
        followMaxPrice: prices[prices.length - 1] ?? null,
        followCount: sellers.length,
        sellers: sellers.slice(0, 20)
      };
    } catch (e) {
      warn(`跟卖数据获取失败 sku=${sku}`, e);
      return { followMinPrice: null, followMaxPrice: null, followCount: 0, sellers: [] };
    }
  }

  /* ============================================================
   * 3c. fetchProductDescription(sku) — 调详情页第2页拿富文本描述
   *   接口: /product/{sku}/?layout_container=pdpPage2column&layout_page_index=2
   *   widget: webDescription- → richAnnotationJson
   *   返回: { description: "..." }  (截断 8000 字符，避免 webhook payload 过大)
   * ========================================================== */
  async function fetchProductDescription(sku) {
    try {
      const url = `${location.origin}/api/entrypoint-api.bx/page/json/v2?url=/product/${sku}/?layout_container=pdpPage2column&layout_page_index=2`;
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return { description: '' };
      const json = await res.json();
      const ws = json.widgetStates || {};
      const key = Object.keys(ws).find(k => k.startsWith('webDescription-'));
      if (!key) return { description: '' };
      const data = typeof ws[key] === 'string' ? JSON.parse(ws[key]) : ws[key];
      // maozi 对齐：取 richAnnotationJson 字段（可能是 string 或 object）
      const raw = data?.richAnnotationJson;
      let desc = '';
      if (typeof raw === 'string') desc = raw;
      else if (raw && typeof raw === 'object') desc = JSON.stringify(raw);
      return { description: desc.slice(0, 8000) };
    } catch (e) {
      warn(`描述数据获取失败 sku=${sku}`, e);
      return { description: '' };
    }
  }

  /* ============================================================
   * 4. 单个 SKU 完整抓取（主信息 + 跟卖 + 富文本描述）
   * ========================================================== */
  async function collectSku(sku, tileData) {
    const main = await fetchProductMain(sku);
    // tile 上能看到的评分/评论数优先（避免 entrypoint-api 还没加载好）
    if (main.rating === null && tileData?.rating !== null) main.rating = tileData.rating;
    if (main.reviewsCount === null && tileData?.reviewsCount !== null) main.reviewsCount = tileData.reviewsCount;

    // 跟卖 + 富文本描述 并联补全（每个最多等 5 秒，失败回空）
    const [follow, descData] = await Promise.all([
      Promise.race([
        fetchOtherSellers(sku),
        new Promise(r => setTimeout(() => r({ followMinPrice: null, followMaxPrice: null, followCount: 0, sellers: [] }), 5000))
      ]),
      Promise.race([
        fetchProductDescription(sku),
        new Promise(r => setTimeout(() => r({ description: '' }), 5000))
      ])
    ]);
    const merged = Object.assign(main, follow, descData);
    // 自动生成选品标准字符串
    merged.selectionCriteria = buildSelectionCriteria();
    return merged;
  }

  /* ============================================================
   * 5. tile 扫描器（仿原插件 $e() 函数）
   *    修复：真正按 CONCURRENCY 分批启动，避免一次性打出 N 个请求
   * ========================================================== */
  // tile 选择器兜底链（仿原插件）
  function findTiles() {
    // 优先按分页容器限定，避免抓到推荐位/侧栏的商品
    const containerSelectors = [
      '#contentScrollPaginator',
      '#paginatorContent',
      '[data-widget="searchResultsV2"]',
      '[data-widget="tileGridDesktop"]',
      '[data-widget="skuGrid"]',
      '[data-widget="searchResults"]',
      '[data-widget="container"]'
    ];
    for (const sel of containerSelectors) {
      const container = document.querySelector(sel);
      if (container) {
        const tiles = container.querySelectorAll('.tile-root, [data-widget="tile-root"], [class*="tile-root"]');
        if (tiles.length) return Array.from(tiles);
      }
    }
    // 兜底：全页扫描
    return Array.from(document.querySelectorAll('.tile-root, [data-widget="tile-root"]'));
  }

  async function scanTiles() {
    if (state.isScanning) return;
    state.isScanning = true;
    try {
      const tiles = findTiles();

      // 先收集所有待处理 tile（不启动请求）
      const pending = [];
      tiles.forEach((tile, idx) => {
        // 已标记过的 tile 跳过
        if (tile.getAttribute('data-mz-key')) return;
        const a = tile.querySelector('a[href*="/product/"]');
        if (!a) return;
        const href = a.getAttribute('href');
        const sku = extractSkuFromHref(href);
        if (!sku) return;
        if (state.seenSku.has(sku) || state.pendingSku.has(sku)) return;
        state.pendingSku.add(sku);  // 立即标记"即将抓取"，防止竞态重复入队
        pending.push({ tile, sku, idx, tileData: extractFromTile(tile) });
      });

      if (pending.length === 0) return;

      // 流式并发池：固定 CONCURRENCY 个槽位，谁完成谁拿下一个
      // 不再"扫一批→等整批→扫下一批"，60 个 tile 可一气呵成
      let cursor = 0;
      const total = pending.length;
      state.counters.pending = (state.counters.pending || 0) + total;

      const worker = async () => {
        while (cursor < total) {
          const myIdx = cursor++;
          const { tile, sku, idx, tileData } = pending[myIdx];
          tile.setAttribute('data-mz-key', `mz-${idx}-${sku}`);
          // 进度提示：正在抓哪个 SKU
          state.currentSku = sku;
          updateUI();
          try {
            const product = await collectSku(sku, tileData);
            state.seenSku.add(sku);
            state.counters.scanned++;
            // 选品规则过滤：符合才入队推送，不符合直接丢弃
            const rules = GM_getValue(STORAGE_KEY_RULES, null);
            if (matchRules(product, rules)) {
              state.counters.matched++;
              enqueueProduct(product);
            } else {
              log(`sku=${sku} 不符合选品规则，跳过推送`);
            }
          } catch (e) {
            warn(`抓取 sku=${sku} 失败`, e);
            state.counters.failed++;
          } finally {
            state.pendingSku.delete(sku);
            state.counters.pending = Math.max(0, (state.counters.pending || 0) - 1);
            updateUI();
          }
        }
      };

      // 启动 CONCURRENCY 个 worker，并发消费 pending 队列
      await Promise.allSettled(Array.from({ length: CONCURRENCY }, () => worker()));
      state.currentSku = null;
      updateUI();
    } catch (e) {
      warn('scanTiles 异常', e);
    } finally {
      state.isScanning = false;
    }
  }

  /* ============================================================
   * 6. MutationObserver 触发器（仿原插件）
   * ========================================================== */
  function findPaginator() {
    // 按 tile 所在容器优先级查找（新增 tileGridDesktop，匹配 Ozon 新版列表页 widget）
    const selectors = [
      '#contentScrollPaginator',
      '#paginatorContent',
      '[data-widget="searchResultsV2"]',
      '[data-widget="tileGridDesktop"]',
      '[data-widget="skuGrid"]',
      '[data-widget="searchResults"]',
      '[data-widget="paginator"]',
      '[data-widget="container"]'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function startObserver() {
    if (state.observer) return;
    const target = findPaginator();
    if (!target) {
      warn('未找到分页容器，3 秒后重试');
      setTimeout(startObserver, 3000);
      return;
    }
    const throttledScan = throttle(scanTiles, 500);  // 500ms 节流（原 800ms 偏慢，改激进去抓懒加载 tile）
    state.observer = new MutationObserver(muts => {
      const hasNew = muts.some(m => {
        if (m.type !== 'childList' || !m.addedNodes.length) return false;
        return Array.from(m.addedNodes).some(node => {
          if (node.nodeType !== Node.ELEMENT_NODE) return false;
          if (node.classList?.contains('tile-root')) {
            return !node.getAttribute('data-mz-key');
          }
          const inner = node.querySelectorAll?.('.tile-root');
          return inner?.length > 0 && Array.from(inner).some(t => !t.getAttribute('data-mz-key'));
        });
      });
      if (hasNew) throttledScan();
    });
    state.observer.observe(target, { childList: true, subtree: true });
    log('MutationObserver 已启动，监听', target.tagName + '.' + target.className);

    // 增 scroll 监听：Ozon 用懒加载，未滚到的 tile 根本不在 DOM 里
    // 滚动停止 500ms 后再扫一次，补齐新出现的 tile
    if (!state.scrollHandler) {
      state.scrollHandler = throttle(() => {
        if (!state.isRunning) return;
        throttledScan();
      }, 500);
      window.addEventListener('scroll', state.scrollHandler, { passive: true });
      window.addEventListener('wheel', state.scrollHandler, { passive: true });
      log('scroll 监听已启动');
    }
  }

  function stopObserver() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
      log('MutationObserver 已停止');
    }
    if (state.scrollHandler) {
      window.removeEventListener('scroll', state.scrollHandler);
      window.removeEventListener('wheel', state.scrollHandler);
      state.scrollHandler = null;
      log('scroll 监听已停止');
    }
  }

  /* ============================================================
   * 7. 队列 + 批量 POST 推送
   * ========================================================== */
  function enqueueProduct(product) {
    state.queue.push(product);
    // 满 BATCH_SIZE 立即推送
    if (state.queue.length >= BATCH_SIZE) {
      flushQueue();
      return;
    }
    // 否则等 FLUSH_INTERVAL
    if (!state.flushTimer) {
      state.flushTimer = setTimeout(flushQueue, FLUSH_INTERVAL);
    }
  }

  async function flushQueue() {
    state.flushTimer = null;
    if (state.queue.length === 0) return;

    const webhookUrl = GM_getValue(STORAGE_KEY_WEBHOOK, '');
    if (!webhookUrl) {
      warn('Webhook 未配置，跳过推送（队列暂存）');
      return;
    }

    const batch = state.queue.splice(0);
    const payload = {
      source: 'ozon_userscript',
      batch_id: Date.now(),
      collected_at: new Date().toISOString(),
      search_url: location.href,
      products: batch
    };

    try {
      await new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: webhookUrl,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify(payload),
          timeout: 30000,
          onload: resp => {
            if (resp.status >= 200 && resp.status < 300) resolve(resp);
            else reject(new Error(`HTTP ${resp.status}`));
          },
          onerror: () => reject(new Error('网络错误')),
          ontimeout: () => reject(new Error('超时'))
        });
      });
      state.retryCount = 0;
      state.counters.pushed += batch.length;
      updateUI();
      log(`推送成功 ${batch.length} 条，剩余队列 ${state.queue.length}`);
    } catch (e) {
      warn('推送失败，放回队列', e);
      state.queue.unshift(...batch);
      state.retryCount++;
      state.counters.failed += batch.length;
      updateUI();
      // 失败后 RETRY_INTERVAL 重试，最多 MAX_RETRY 次
      if (state.retryCount <= MAX_RETRY && !state.flushTimer) {
        state.flushTimer = setTimeout(flushQueue, RETRY_INTERVAL);
      } else {
        warn(`已达最大重试次数 ${MAX_RETRY}，停止重试，队列保留 ${state.queue.length} 条`);
      }
    }
  }

  /* ============================================================
   * 8. 启动 / 停止
   * ========================================================== */
  async function startCollecting() {
    const webhookUrl = GM_getValue(STORAGE_KEY_WEBHOOK, '');
    if (!webhookUrl) {
      showToast('请先在设置里配置 Webhook URL', 'error');
      openPanel();
      expandSettings();
      return;
    }
    if (state.isRunning) return;
    state.isRunning = true;
    state.counters = { scanned: 0, matched: 0, pushed: 0, failed: 0, pending: 0 };
    state.currentSku = null;
    state.seenSku.clear();
    state.queue = [];
    updateUI();
    log('采集已启动');
    // 立即扫一次 + 启动 observer
    await scanTiles();
    startObserver();
  }

  function stopCollecting() {
    if (!state.isRunning) return;
    state.isRunning = false;
    stopObserver();
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    // 停止前 flush 剩余队列
    flushQueue();
    updateUI();
    log('采集已停止');
  }

  /* ============================================================
   * UI 样式
   * ========================================================== */
  let $fab, $panel, $statusDot, $statusText, $scanned, $matched, $pending, $pushed, $failed, $curSku,
      $btnStart, $btnStop, $settingsToggle, $settingsContent, $webhookInput,
      $btnSave, $btnClear, $savedHint,
      $rulesToggle, $rulesInputs, $rulesBadge, $btnSaveRules, $btnClearRules, $rulesSavedHint,
      $styleEl;

  $styleEl = GM_addStyle(`
    #oz-fab {
      position: fixed; right: 24px; bottom: 24px; z-index: 2147483647;
      min-width: 110px; height: 44px; padding: 0 16px; border-radius: 22px;
      background: linear-gradient(135deg, #005bff 0%, #00a3ff 100%);
      color: #fff; font-size: 13px; font-weight: bold;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 4px 16px rgba(0,91,255,.45);
      cursor: grab; user-select: none; transition: transform .15s ease, box-shadow .15s ease;
      border: none; font-family: "Microsoft YaHei", sans-serif;
      white-space: nowrap;
    }
    #oz-fab:hover { transform: scale(1.05); box-shadow: 0 6px 20px rgba(0,91,255,.55); }
    #oz-fab:active { cursor: grabbing; }
    #oz-fab.dragging { transition: none; transform: none; }
    #oz-fab.running { background: linear-gradient(135deg, #ff7300 0%, #ff4d4f 100%); }

    #oz-panel {
      position: fixed; top: 80px; right: 24px; z-index: 2147483646;
      width: 280px; max-width: 90vw; background: #fff;
      border-radius: 8px; box-shadow: 0 8px 32px rgba(0,0,0,.18);
      display: none; flex-direction: column; overflow: hidden;
      font-family: "Microsoft YaHei", sans-serif;
      max-height: calc(100vh - 100px);
    }
    #oz-panel:not(.hidden) { display: flex; }

    #oz-panel header {
      padding: 10px 12px; background: #005bff; color: #fff;
      display: flex; align-items: center; justify-content: space-between;
      font-size: 13px; font-weight: bold; cursor: move; user-select: none;
    }
    #oz-panel header .close { cursor: pointer; font-size: 18px; line-height: 1; opacity: .85; }
    #oz-panel header .close:hover { opacity: 1; }

    #oz-panel .body { padding: 10px 12px; overflow-y: auto; flex: 1; }

    .oz-status {
      display: flex; align-items: center; gap: 6px;
      padding: 6px 8px; background: #f5f8ff; border-radius: 6px;
      font-size: 12px; color: #333; margin-bottom: 8px;
    }
    .oz-status .dot { width: 8px; height: 8px; border-radius: 50%; background: #999; flex-shrink: 0; }
    .oz-status .dot.idle { background: #999; }
    .oz-status .dot.running { background: #52c41a; box-shadow: 0 0 8px #52c41a; animation: ozpulse 1.5s infinite; }
    .oz-status .dot.error { background: #ff4d4f; }
    @keyframes ozpulse { 0%,100% { opacity: 1; } 50% { opacity: .5; } }

    .oz-counters {
      display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 4px 8px;
      margin-bottom: 6px; font-size: 11px; color: #666;
    }
    .oz-counters > div { display: flex; align-items: center; gap: 3px; }
    .oz-counters .num { font-weight: bold; color: #005bff; font-size: 14px; }
    .oz-counters .num.pending { color: #ff9500; }
    .oz-current-sku {
      font-size: 10px; color: #999; margin-bottom: 10px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .oz-current-sku .cur-sku { color: #005bff; font-weight: bold; }

    .oz-actions { display: flex; gap: 6px; margin-bottom: 10px; }
    .oz-actions button {
      flex: 1; padding: 6px 8px; border: 1px solid #005bff; background: #fff;
      color: #005bff; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold;
      transition: all .15s; font-family: "Microsoft YaHei", sans-serif;
    }
    .oz-actions button:hover:not(:disabled) { background: #005bff; color: #fff; }
    .oz-actions button:disabled { opacity: .4; cursor: not-allowed; border-color: #ccc; color: #999; }
    .oz-actions button.danger { border-color: #ff4d4f; color: #ff4d4f; }
    .oz-actions button.danger:hover:not(:disabled) { background: #ff4d4f; color: #fff; }

    .oz-settings { border-top: 1px solid #eee; padding-top: 8px; }
    .oz-settings .header {
      display: flex; align-items: center; justify-content: space-between;
      cursor: pointer; padding: 4px 0; font-size: 12px; font-weight: bold; color: #005bff;
    }
    .oz-settings .header:hover { color: #003999; }
    .oz-settings .header .arrow { transition: transform .2s; }
    .oz-settings.expanded .header .arrow { transform: rotate(180deg); }
    .oz-settings .content { display: none; padding-top: 8px; }
    .oz-settings.expanded .content { display: block; }

    .oz-settings input[type="text"] {
      width: 100%; padding: 6px 8px; border: 1px solid #ddd;
      border-radius: 4px; font-size: 11px; font-family: "Microsoft YaHei", sans-serif;
      box-sizing: border-box; margin-bottom: 6px;
    }
    .oz-settings input[type="text"]:focus { outline: none; border-color: #005bff; box-shadow: 0 0 0 2px rgba(0,91,255,.15); }
    .oz-settings .row { display: flex; gap: 6px; margin-bottom: 6px; }
    .oz-settings .row button { padding: 5px 10px; font-size: 11px; border-radius: 4px; cursor: pointer; border: 1px solid #ddd; background: #fff; color: #333; font-family: "Microsoft YaHei", sans-serif; }
    .oz-settings .row button.primary { background: #005bff; color: #fff; border-color: #005bff; }
    .oz-settings .row button.primary:hover { background: #003999; }
    .oz-settings .row button:hover:not(.primary) { background: #f5f5f5; }
    .oz-settings .hint { font-size: 10px; color: #999; margin-top: 4px; line-height: 1.5; }
    .oz-settings .saved { font-size: 10px; color: #52c41a; margin-top: 4px; }

    /* 选品规则区块：结构与 .oz-settings 一致，橙色提示"规则生效中" */
    .oz-rules { border-top: 1px solid #eee; padding-top: 8px; }
    .oz-rules .header {
      display: flex; align-items: center; justify-content: space-between;
      cursor: pointer; padding: 4px 0; font-size: 12px; font-weight: bold; color: #ff7300;
    }
    .oz-rules .header:hover { color: #d96000; }
    .oz-rules .header .arrow { transition: transform .2s; }
    .oz-rules.expanded .header .arrow { transform: rotate(180deg); }
    .oz-rules .content { display: none; padding-top: 8px; }
    .oz-rules.expanded .content { display: block; }
    .oz-rules .rule-row {
      display: flex; align-items: center; gap: 6px; margin-bottom: 6px;
      font-size: 11px; color: #333;
    }
    .oz-rules .rule-row label { width: 60px; flex-shrink: 0; color: #666; }
    .oz-rules .rule-row input {
      flex: 1; min-width: 0; padding: 5px 6px; border: 1px solid #ddd;
      border-radius: 4px; font-size: 11px; font-family: "Microsoft YaHei", sans-serif;
      box-sizing: border-box;
    }
    .oz-rules .rule-row input:focus { outline: none; border-color: #ff7300; box-shadow: 0 0 0 2px rgba(255,115,0,.15); }
    .oz-rules .rule-row .sep { color: #999; }
    .oz-rules .row { display: flex; gap: 6px; margin: 8px 0 6px; }
    .oz-rules .row button { padding: 5px 10px; font-size: 11px; border-radius: 4px; cursor: pointer; border: 1px solid #ddd; background: #fff; color: #333; font-family: "Microsoft YaHei", sans-serif; }
    .oz-rules .row button.primary { background: #ff7300; color: #fff; border-color: #ff7300; }
    .oz-rules .row button.primary:hover { background: #d96000; }
    .oz-rules .row button:hover:not(.primary) { background: #f5f5f5; }
    .oz-rules .hint { font-size: 10px; color: #999; margin-top: 4px; line-height: 1.5; }
    .oz-rules .saved { font-size: 10px; color: #52c41a; margin-top: 4px; }
    .oz-rules .badge {
      display: inline-block; padding: 1px 5px; font-size: 9px; font-weight: bold;
      border-radius: 8px; background: #ff7300; color: #fff; margin-left: 4px;
    }
    .oz-rules .badge.off { background: #ccc; }

    #oz-toast {
      position: fixed; top: 24px; left: 50%; transform: translateX(-50%);
      z-index: 2147483647; padding: 10px 24px;
      background: rgba(0,0,0,.85); color: #fff; border-radius: 4px;
      font-size: 13px; opacity: 0; transition: opacity .25s;
      pointer-events: none; font-family: "Microsoft YaHei", sans-serif;
    }
    #oz-toast.show { opacity: 1; }
    #oz-toast.error { background: rgba(255,77,79,.95); }
    #oz-toast.success { background: rgba(82,196,26,.95); }
  `);

  /* ============================================================
   * makeDraggable — 通用拖动函数（FAB 和面板 header 共用）
   * el: 要移动的元素
   * handle: 触发拖动的手柄（不传则用 el 本身）
   * ========================================================== */
  function makeDraggable(el, handle) {
    handle = handle || el;
    let dragging = false, moved = false, sx = 0, sy = 0, sL = 0, sT = 0;
    handle.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      // 点 close 按钮不触发拖动
      if (e.target.classList && e.target.classList.contains('close')) return;
      dragging = true;
      moved = false;
      sx = e.clientX;
      sy = e.clientY;
      const r = el.getBoundingClientRect();
      sL = r.left;
      sT = r.top;
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        if (!moved) {
          moved = true;
          el.classList.add('dragging');
          el.style.right = 'auto';
          el.style.bottom = 'auto';
          el.style.left = sL + 'px';
          el.style.top = sT + 'px';
        }
        const w = el.offsetWidth, h = el.offsetHeight;
        let nl = Math.max(0, Math.min(window.innerWidth - w, sL + dx));
        let nt = Math.max(0, Math.min(window.innerHeight - h, sT + dy));
        el.style.left = nl + 'px';
        el.style.top = nt + 'px';
      }
    });
    document.addEventListener('mouseup', () => {
      if (dragging) {
        dragging = false;
        if (moved) {
          el.classList.remove('dragging');
          // 拖动后吃掉 click 事件，防止误触发 FAB 点击
          const suppress = (ev) => { ev.stopPropagation(); el.removeEventListener('click', suppress, true); };
          el.addEventListener('click', suppress, true);
        }
      }
    });
  }

  /* ============================================================
   * UI 构建
   * ========================================================== */
  function buildUI() {
    // 幂等性：已存在则跳过（路由多次触发不重复构建）
    if (document.getElementById('oz-fab')) {
      updateUI();
      return;
    }
    // 浮动按钮
    $fab = document.createElement('button');
    $fab.id = 'oz-fab';
    $fab.textContent = 'Ozon 采集';
    document.body.appendChild($fab);

    // 面板
    $panel = document.createElement('div');
    $panel.id = 'oz-panel';
    $panel.className = 'hidden';
    $panel.innerHTML = `
      <header>
        <span>Ozon YW</span>
        <span class="close">×</span>
      </header>
      <div class="body">
        <div class="oz-status">
          <span class="dot idle"></span>
          <span class="text">状态: 待命</span>
        </div>
        <div class="oz-counters">
          <div>已扫描 <span class="num scanned">0</span></div>
          <div>已命中 <span class="num matched">0</span></div>
          <div>待抓 <span class="num pending">0</span></div>
          <div>已推送 <span class="num pushed">0</span></div>
          <div>失败 <span class="num failed">0</span></div>
        </div>
        <div class="oz-current-sku">正在抓: <span class="cur-sku">—</span></div>
        <div class="oz-actions">
          <button class="start">▶ 开始</button>
          <button class="stop danger" disabled>⏸ 停止</button>
        </div>
        <div class="oz-settings">
          <div class="header">
            <span>⚙ Webhook 设置</span>
            <span class="arrow">▼</span>
          </div>
          <div class="content">
            <input type="text" placeholder="https://your-n8n.example.com/webhook/ozon-collect" />
            <div class="row">
              <button class="primary save">保存</button>
              <button class="clear">清除</button>
            </div>
            <div class="hint">
              • 填入 n8n Webhook 节点的 URL<br/>
              • 测试模式 URL 是 webhook-test/ 路径，只在你点 Listen 时有效<br/>
              • 激活工作流后换成 webhook/ 路径，永久有效<br/>
              • 保存后"开始"按钮才可用
            </div>
            <div class="saved"></div>
          </div>
        </div>
        <div class="oz-rules">
          <div class="header">
            <span>🎯 选品规则 <span class="badge off">未设置</span></span>
            <span class="arrow">▼</span>
          </div>
          <div class="content">
            <div class="rule-row">
              <label>评分 ≥</label>
              <input type="text" data-rule="minRating" placeholder="不限" />
            </div>
            <div class="rule-row">
              <label>评论数</label>
              <input type="text" data-rule="reviewsMin" placeholder="最少" />
              <span class="sep">~</span>
              <input type="text" data-rule="reviewsMax" placeholder="最多" />
            </div>
            <div class="rule-row">
              <label>价格区间</label>
              <input type="text" data-rule="priceMin" placeholder="最低" />
              <span class="sep">~</span>
              <input type="text" data-rule="priceMax" placeholder="最高" />
            </div>
            <div class="rule-row">
              <label>跟卖数量</label>
              <input type="text" data-rule="followMin" placeholder="最少" />
              <span class="sep">~</span>
              <input type="text" data-rule="followMax" placeholder="最多" />
            </div>
            <div class="row">
              <button class="primary save-rules">保存规则</button>
              <button class="clear-rules">清除</button>
            </div>
            <div class="hint">
              • 留空 = 不限该项<br/>
              • 任一条件不满足即跳过该商品<br/>
              • 保存后立即生效，扫描中的下一批商品就会过滤
            </div>
            <div class="saved-rules"></div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild($panel);

    // 缓存 DOM 引用
    $statusDot = $panel.querySelector('.oz-status .dot');
    $statusText = $panel.querySelector('.oz-status .text');
    $scanned = $panel.querySelector('.scanned');
    $matched = $panel.querySelector('.matched');
    $pending = $panel.querySelector('.pending');
    $pushed = $panel.querySelector('.pushed');
    $failed = $panel.querySelector('.failed');
    $curSku = $panel.querySelector('.cur-sku');
    $btnStart = $panel.querySelector('.start');
    $btnStop = $panel.querySelector('.stop');
    $settingsToggle = $panel.querySelector('.oz-settings .header');
    $settingsContent = $panel.querySelector('.oz-settings .content');
    $webhookInput = $panel.querySelector('.oz-settings input[type="text"]');
    $btnSave = $panel.querySelector('.save');
    $btnClear = $panel.querySelector('.clear');
    $savedHint = $panel.querySelector('.saved');
    // 选品规则相关引用
    $rulesToggle = $panel.querySelector('.oz-rules .header');
    $rulesInputs = $panel.querySelectorAll('.oz-rules input[data-rule]');
    $rulesBadge = $panel.querySelector('.oz-rules .badge');
    $btnSaveRules = $panel.querySelector('.save-rules');
    $btnClearRules = $panel.querySelector('.clear-rules');
    $rulesSavedHint = $panel.querySelector('.saved-rules');

    // 恢复保存的 webhook URL
    const savedUrl = GM_getValue(STORAGE_KEY_WEBHOOK, '');
    if (savedUrl) $webhookInput.value = savedUrl;

    // 恢复保存的选品规则到输入框
    const savedRules = GM_getValue(STORAGE_KEY_RULES, null);
    if (savedRules && typeof savedRules === 'object') {
      $rulesInputs.forEach(inp => {
        const key = inp.getAttribute('data-rule');
        if (savedRules[key] != null) inp.value = savedRules[key];
      });
    }

    // 选品规则区默认展开（新功能首发，让用户看见）
    $rulesToggle.parentElement.classList.add('expanded');

    bindEvents();
    updateUI();
  }

  function bindEvents() {
    // 浮动按钮 → 变形成面板（FAB 消失，面板展开）
    $fab.onclick = () => {
      $fab.style.display = 'none';        // FAB 消失
      $panel.classList.remove('hidden');   // 面板展开
    };

    // 拖动浮动按钮 + 面板（通过 header 拖动）
    makeDraggable($fab);
    makeDraggable($panel, $panel.querySelector('header'));

    // 面板关闭 → 还原回 FAB
    $panel.querySelector('.close').onclick = () => {
      $panel.classList.add('hidden');     // 面板收起
      $fab.style.display = 'flex';        // FAB 还原
    };

    // 设置展开/收起
    $settingsToggle.onclick = () => {
      $settingsToggle.parentElement.classList.toggle('expanded');
    };

    // 保存
    $btnSave.onclick = () => {
      const url = $webhookInput.value.trim();
      if (!url) {
        showToast('请输入 Webhook URL', 'error');
        return;
      }
      if (!/^https?:\/\/.+/.test(url)) {
        showToast('URL 格式不正确', 'error');
        return;
      }
      GM_setValue(STORAGE_KEY_WEBHOOK, url);
      $savedHint.textContent = '✓ 已保存（推送将发往此 URL）';
      $savedHint.style.color = '#52c41a';
      showToast('Webhook 已保存', 'success');
      updateUI();
    };

    // 清除
    $btnClear.onclick = () => {
      $webhookInput.value = '';
      GM_deleteValue(STORAGE_KEY_WEBHOOK);
      $savedHint.textContent = '已清除';
      $savedHint.style.color = '#999';
      showToast('Webhook 已清除', '');
      updateUI();
    };

    // 选品规则展开/收起
    $rulesToggle.onclick = () => {
      $rulesToggle.parentElement.classList.toggle('expanded');
    };

    // 保存选品规则
    $btnSaveRules.onclick = () => {
      const rules = {};
      $rulesInputs.forEach(inp => {
        const key = inp.getAttribute('data-rule');
        const v = inp.value.trim();
        rules[key] = v;
      });
      // 至少一项非空才保存；全空则等价于删除
      const hasAny = Object.values(rules).some(v => v !== '');
      if (hasAny) {
        GM_setValue(STORAGE_KEY_RULES, rules);
        $rulesSavedHint.textContent = '✓ 规则已保存，下一批扫描立即生效';
        $rulesSavedHint.style.color = '#52c41a';
        showToast('选品规则已保存', 'success');
      } else {
        // 全空：删除规则，等同于"全推"
        GM_deleteValue(STORAGE_KEY_RULES);
        $rulesSavedHint.textContent = '所有字段留空 = 不限，全部推送';
        $rulesSavedHint.style.color = '#999';
        showToast('规则已清空（全部推送）', '');
      }
      updateUI();
    };

    // 清除选品规则
    $btnClearRules.onclick = () => {
      $rulesInputs.forEach(inp => { if (!inp.disabled) inp.value = ''; });
      GM_deleteValue(STORAGE_KEY_RULES);
      $rulesSavedHint.textContent = '已清除（全部推送）';
      $rulesSavedHint.style.color = '#999';
      showToast('选品规则已清除', '');
      updateUI();
    };

    // 开始 / 停止
    $btnStart.onclick = () => startCollecting();
    $btnStop.onclick = () => stopCollecting();
  }

  function openPanel() {
    $panel.classList.remove('hidden');
  }

  function expandSettings() {
    $settingsToggle.parentElement.classList.add('expanded');
    $webhookInput.focus();
  }

  function updateUI() {
    if (!$statusDot) return;
    // 状态点
    $statusDot.className = 'dot ' + (state.isRunning ? 'running' : 'idle');
    $statusText.textContent = '状态: ' + (state.isRunning ? '采集中' : '待命');
    // 计数
    $scanned.textContent = state.counters.scanned;
    if ($matched) $matched.textContent = state.counters.matched;
    if ($pending) $pending.textContent = state.counters.pending || 0;
    $pushed.textContent = state.counters.pushed;
    $failed.textContent = state.counters.failed;
    // 当前正在抓的 SKU
    if ($curSku) $curSku.textContent = state.currentSku || '—';
    // 按钮状态
    const hasWebhook = !!GM_getValue(STORAGE_KEY_WEBHOOK, '');
    $btnStart.disabled = state.isRunning || !hasWebhook;
    $btnStop.disabled = !state.isRunning;
    // 选品规则生效徽章：任一非 disabled 字段非空 → 生效中
    if ($rulesBadge) {
      const rules = GM_getValue(STORAGE_KEY_RULES, null);
      const active = rules && Object.values(rules).some(v => v !== '');
      $rulesBadge.textContent = active ? '生效中' : '未设置';
      $rulesBadge.className = 'badge ' + (active ? '' : 'off');
    }
    // 浮动按钮外观
    if (state.isRunning) {
      $fab.classList.add('running');
      $fab.textContent = '采集中…';
    } else {
      $fab.classList.remove('running');
      $fab.textContent = 'Ozon 采集';
    }
  }

  function showToast(msg, type = '') {
    let toast = document.getElementById('oz-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'oz-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.className = 'show ' + type;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toast.className = '', 2200);
  }

  /* ============================================================
   * 启动（适配 SPA 路由变化）
   *   Ozon 是 SPA，Tampermonkey 在 document-idle 时只注入一次。
   *   用户站内点链接跳到 /category/... 时，URL 走 history.pushState
   *   改变，但脚本不会重新执行。需要劫持 history API + 监听 popstate
   *   + MutationObserver 兜底，路由变化时动态构建/拆除 UI。
   * ========================================================== */
  let uiBuilt = false;
  let lastHref = location.href;
  let routeObserver = null;
  let routeDebounceTimer = null;

  function isSearchPage() {
    const p = location.pathname;
    return p.startsWith('/search') ||
           p.startsWith('/category') ||
           p.startsWith('/highlight') ||
           p.startsWith('/brand') ||
           p.startsWith('/publisher') ||
           p.startsWith('/seller');
  }

  function isOzonSite() {
    return /ozon\.(ru|kz|by)/i.test(location.hostname);
  }

  // 路由变化回调（防抖：路由短时间内多次触发只执行最后一次）
  function handleRouteChange() {
    if (routeDebounceTimer) clearTimeout(routeDebounceTimer);
    routeDebounceTimer = setTimeout(_handleRouteChange, 100);
  }

  function _handleRouteChange() {
    if (!isOzonSite()) return;
    lastHref = location.href;
    const isList = isSearchPage();

    if (isList && !uiBuilt) {
      // 进入列表页：构建 UI
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', buildUI);
      } else {
        buildUI();
      }
      uiBuilt = true;
      log('进入列表页，UI 已激活', location.pathname);
    } else if (!isList && uiBuilt) {
      // 离开列表页：拆除 UI + 停止采集
      stopCollecting();
      teardownUI();
      uiBuilt = false;
      log('离开列表页，UI 已拆除');
    } else if (isList && uiBuilt && state.isRunning) {
      // 在列表页且运行中，路由变了（如类目 A → 类目 B）
      // 重置已抓集合，等 SPA 渲染完重新查找分页容器 + 重启 observer
      stopObserver();
      state.seenSku.clear();
      state.pendingSku.clear();
      log('路由变化，重置采集状态', location.pathname);
      setTimeout(() => {
        if (state.isRunning) startObserver();
      }, 500);
    }
  }

  function teardownUI() {
    document.getElementById('oz-fab')?.remove();
    document.getElementById('oz-panel')?.remove();
    document.getElementById('oz-toast')?.remove();
    $styleEl?.remove();
    $fab = $panel = $statusDot = $statusText = $scanned = $matched = $pending = $pushed = $failed = $curSku =
      $btnStart = $btnStop = $settingsToggle = $settingsContent = $webhookInput =
      $btnSave = $btnClear = $savedHint =
      $rulesToggle = $rulesInputs = $rulesBadge = $btnSaveRules = $btnClearRules = $rulesSavedHint =
      $styleEl = null;
  }

  function setupRouteListener() {
    // 1. 劫持 history.pushState
    const origPush = history.pushState;
    history.pushState = function (...args) {
      origPush.apply(this, args);
      handleRouteChange();
    };

    // 2. 劫持 history.replaceState
    const origReplace = history.replaceState;
    history.replaceState = function (...args) {
      origReplace.apply(this, args);
      handleRouteChange();
    };

    // 3. popstate（浏览器前进/后退）
    window.addEventListener('popstate', handleRouteChange);

    // 4. MutationObserver 兜底（防某些 SPA 不走标准 history API）
    // 缩小到 body 子树，降低回调噪声
    routeObserver = new MutationObserver(() => {
      if (location.href !== lastHref) {
        handleRouteChange();
      }
    });
    if (document.body) {
      routeObserver.observe(document.body, {
        childList: true, subtree: true,
        attributes: false, characterData: false
      });
    }
  }

  // 启动：先做一次初始判断，再挂路由监听
  handleRouteChange();
  setupRouteListener();
})();
