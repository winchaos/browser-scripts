// ==UserScript==
// @name         西之月产品详情采集器
// @namespace    https://kuajing12345.com/
// @version      1.1.2
// @description  在西之月(westmonth.com)商品详情页注入浮动面板，通过前端 API 抓取产品完整信息（标题/品牌/属性表/SKU库存/类目/月销/图片/描述/批次号/价格），一键复制完整JSON或精简JSON。价格从下单结算区 DOM 提取（需登录态）。
// @author       昆仑
// @match        https://westmonth.com/products/*
// @run-at       document-idle
// @grant        GM_setClipboard
// @grant        GM_addStyle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 常量 & 状态
   * ========================================================== */
  const API_BASE = 'https://api-x.westmonth.com/product-center/shop/products';
  const log = (...a) => console.log('[西之月采集]', ...a);
  const warn = (...a) => console.warn('[西之月采集]', ...a);

  const state = {
    productId: null,
    currentHref: null,
    loading: false,
    detail: null,      // detail API 原始 data
    batches: {},       // { skuId: batchData }
    error: null,
  };

  /* ============================================================
   * 工具函数
   * ========================================================== */
  function extractProductId() {
    const m = location.pathname.match(/\/products\/(\d+)/);
    return m ? m[1] : null;
  }

  function extractSkuIdFromUrl() {
    const m = location.search.match(/[?&]skuId=(\d+)/);
    return m ? m[1] : null;
  }

  // 请求详情 API（credentials 带上登录 cookie，登录态可拿到价格字段）
  async function fetchJSON(url) {
    const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (j.code !== 0) throw new Error(j.message || 'API 返回非0 code');
    return j.data;
  }

  // 深度扫描对象中疑似价格/费用的字段
  function scanPriceFields(obj, prefix = '') {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (/price|amount|freight|fee|cost/i.test(k) && (typeof v === 'number' || typeof v === 'string') && v !== '') {
        out[key] = v;
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        Object.assign(out, scanPriceFields(v, key));
      }
    }
    return out;
  }

  function stripHtml(html) {
    const div = document.createElement('div');
    div.innerHTML = html || '';
    return div.textContent.trim().replace(/\s+/g, ' ');
  }

  // 详情图 = 描述 HTML 内的图 + images 数组中的 detail 路径图
  function extractDetailImages(detail) {
    const urls = [];
    const re = /<img[^>]+src="([^"]+)"/g;
    let m;
    while ((m = re.exec(detail.description || ''))) urls.push(m[1]);
    for (const img of detail.images || []) {
      if (/\/detail\//.test(img.popup) || /%2Fdetail%2F/.test(img.popup)) urls.push(img.popup);
    }
    return [...new Set(urls)];
  }

  // 从下单结算区 DOM 提取价格信息（API 详情接口不下发价格，只能取 DOM）
  function extractPriceInfo() {
    const items = [...document.querySelectorAll('.advance__item')]
      .map(el => el.textContent.trim().replace(/\s+/g, ' '));
    const get = (label) => items.find(t => t.startsWith(label))?.replace(label, '').trim() || null;
    const num = (s) => { const n = parseFloat((s || '').replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : null; };
    const qty = parseInt((get('合计数量:') || '1').replace(/[^\d]/g, '')) || 1;
    const total = num(get('商品总价:'));
    return {
      quantity: qty,
      unit_price: total ? +(total / qty).toFixed(2) : null,
      total_price: total,
      shipping_fee: num(get('预估运费:')),
      grand_total: num(get('预估应付总额:')),
    };
  }

  /* ============================================================
   * 数据组装
   * ========================================================== */
  function buildFullJSON() {
    return {
      collection_source_platform: 'westmonth',
      westmonth_url: location.href,
      scraped_at: new Date().toISOString(),
      price_info: extractPriceInfo(),
      detail: state.detail,
      batch_numbers: state.batches,
    };
  }

  function buildLiteJSON() {
    const d = state.detail;
    if (!d) return null;
    const attrs = {};
    for (const group of d.attributes || []) {
      for (const a of group.attributes || []) {
        attrs[a.attribute] = a.attribute_value + (a.attribute_value_extend?.conversion_inch ? ` (${a.attribute_value_extend.conversion_inch})` : '');
      }
    }
    const skus = (d.skus || []).map(s => {
      const regionKey = Object.keys(s.delivery_regions || {})[0];
      const dr = s.delivery_regions?.[regionKey] || {};
      return {
        sku: s.sku,
        sku_id: s.id,
        qty: dr.qty ?? s.quantity,
        stock_text: dr.stock_text,
        region: dr.delivery_region_name || s.region_name,
        is_default: s.is_default,
        onsale_at: dr.onsale_at,
        price_fields: scanPriceFields(s),   // 登录态下若有价格会出现在这里
      };
    });
    return {
      collection_source_platform: 'westmonth',
      westmonth_url: location.href,
      scraped_at: new Date().toISOString(),
      price_info: extractPriceInfo(),
      product_id: d.id,
      title: d.name,
      brand: d.brand_name,
      brand_company: d.brand_main_name,
      platform: d.platform_name,
      categories: (d.product_categories || []).sort((a, b) => a.level - b.level).map(c => c.category_name),
      month_sale: d.month_sale,
      onsale_at: d.onsale_at,
      is_new: !!d.is_new,
      is_hot_sale: !!d.is_hot_sale,
      is_seckill: !!d.is_seckill,
      attributes: attrs,
      skus,
      batch_numbers: state.batches,
      main_images: (d.images || []).map(i => i.popup).filter(u => !/\/detail\//.test(u) && !/%2Fdetail%2F/.test(u)),
      description_text: stripHtml(d.description).slice(0, 2000),
      detail_images: extractDetailImages(d),
    };
  }

  /* ============================================================
   * 抓取主流程
   * ========================================================== */
  async function loadProduct() {
    const pid = extractProductId();
    if (!pid) return;
    state.productId = pid;
    state.currentHref = location.href;
    state.loading = true;
    state.error = null;
    state.detail = null;
    state.batches = {};
    renderPanel();

    try {
      const detail = await fetchJSON(`${API_BASE}/detail?product_id=${pid}&locale=zh_cn`);
      state.detail = detail;

      // 并发拉每个 SKU 的批次号
      const skuIds = (detail.skus || []).map(s => s.id);
      const results = await Promise.allSettled(
        skuIds.map(id => fetchJSON(`${API_BASE}/get-batch-number?sku_id=${id}`))
      );
      results.forEach((r, i) => { if (r.status === 'fulfilled') state.batches[skuIds[i]] = r.value; });

      log('抓取完成', detail.name);
    } catch (e) {
      state.error = e.message;
      warn('抓取失败:', e);
    }
    state.loading = false;
    renderPanel();
  }

  /* ============================================================
   * UI
   * ========================================================== */
  const PANEL_ID = 'xzy-collector-panel';
  const BALL_ID = 'xzy-collector-ball';

  GM_addStyle(`
    #${BALL_ID} {
      position: fixed; right: 12px; top: 45%; z-index: 999999;
      width: 42px; height: 42px; border-radius: 50%;
      background: linear-gradient(135deg, #6a5cff, #8f7bff);
      color: #fff; font-size: 13px; font-weight: 700;
      display: flex; align-items: center; justify-content: center;
      cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.25);
      user-select: none; font-family: system-ui, sans-serif;
    }
    #${PANEL_ID} {
      position: fixed; right: 62px; top: 45%; transform: translateY(-50%);
      width: 360px; max-height: 72vh; z-index: 999999;
      background: #fff; border-radius: 10px;
      box-shadow: 0 4px 24px rgba(0,0,0,.22);
      font-family: system-ui, sans-serif; font-size: 13px; color: #333;
      display: none; flex-direction: column; overflow: hidden;
    }
    #${PANEL_ID}.open { display: flex; }
    .xzy-head {
      padding: 10px 12px; background: linear-gradient(135deg, #6a5cff, #8f7bff);
      color: #fff; display: flex; justify-content: space-between; align-items: center;
      font-weight: 700; flex-shrink: 0;
    }
    .xzy-head span.xzy-close { cursor: pointer; font-weight: 400; opacity: .85; }
    .xzy-body { padding: 10px 12px; overflow-y: auto; flex: 1; }
    .xzy-row { display: flex; margin-bottom: 6px; line-height: 1.45; }
    .xzy-row .k { color: #888; min-width: 64px; flex-shrink: 0; }
    .xzy-row .v { flex: 1; word-break: break-all; }
    .xzy-attrs { width: 100%; border-collapse: collapse; margin: 6px 0; font-size: 12px; }
    .xzy-attrs td { border: 1px solid #eee; padding: 3px 6px; }
    .xzy-attrs td:first-child { color: #888; white-space: nowrap; background: #fafafa; }
    .xzy-status { color: #999; text-align: center; padding: 20px 0; }
    .xzy-error { color: #d33; }
    .xzy-btns { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid #f0f0f0; flex-shrink: 0; }
    .xzy-btns button {
      flex: 1; padding: 8px 0; border: none; border-radius: 6px;
      background: #6a5cff; color: #fff; font-size: 13px; cursor: pointer;
    }
    .xzy-btns button.ghost { background: #f0efff; color: #6a5cff; }
    .xzy-btns button:disabled { opacity: .5; cursor: not-allowed; }
    .xzy-toast {
      position: fixed; top: 18%; left: 50%; transform: translateX(-50%);
      background: rgba(0,0,0,.75); color: #fff; padding: 8px 18px;
      border-radius: 6px; font-size: 13px; z-index: 1000000; font-family: system-ui;
    }
  `);

  function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'xzy-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 1600);
  }

  function copyJSON(builder, label) {
    const data = builder();
    if (!data) { toast('数据尚未加载'); return; }
    GM_setClipboard(JSON.stringify(data, null, 2));
    toast(`${label}已复制`);
  }

  function renderPanel() {
    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
      panel = document.createElement('div');
      panel.id = PANEL_ID;
      document.body.appendChild(panel);
      const ball = document.createElement('div');
      ball.id = BALL_ID;
      ball.textContent = '采集';
      document.body.appendChild(ball);

      // 可拖动悬浮球：拖动时不触发 click，短按才切换面板
      let drag = { active: false, moved: false, sx: 0, sy: 0, ox: 0, oy: 0 };
      ball.addEventListener('mousedown', (e) => {
        drag.active = true; drag.moved = false;
        drag.sx = e.clientX; drag.sy = e.clientY;
        const rect = ball.getBoundingClientRect();
        drag.ox = rect.left; drag.oy = rect.top;
        e.preventDefault();
      });
      document.addEventListener('mousemove', (e) => {
        if (!drag.active) return;
        const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
        const nx = Math.max(0, Math.min(window.innerWidth - ball.offsetWidth, drag.ox + dx));
        const ny = Math.max(0, Math.min(window.innerHeight - ball.offsetHeight, drag.oy + dy));
        ball.style.left = nx + 'px';
        ball.style.top = ny + 'px';
        ball.style.right = 'auto';
      });
      document.addEventListener('mouseup', () => {
        if (!drag.active) return;
        drag.active = false;
        if (!drag.moved) panel.classList.toggle('open');
      });
    }

    let body = '';
    if (state.loading) {
      body = `<div class="xzy-status">加载中…</div>`;
    } else if (state.error) {
      body = `<div class="xzy-status xzy-error">抓取失败：${esc(state.error)}</div>`;
    } else if (state.detail) {
      const d = state.detail;
      const firstSku = (d.skus || [])[0] || {};
      const regionKey = Object.keys(firstSku.delivery_regions || {})[0];
      const dr = firstSku.delivery_regions?.[regionKey] || {};
      const priceInfo = extractPriceInfo();
      const priceText = priceInfo.unit_price
        ? `单价 ¥${priceInfo.unit_price} / 总价 ¥${priceInfo.total_price} / 运费 ¥${priceInfo.shipping_fee}`
        : '未返回（需登录态）';
      const cats = (d.product_categories || []).sort((a, b) => a.level - b.level).map(c => c.category_name).join(' > ');
      const attrRows = (d.attributes || []).flatMap(g => g.attributes || [])
        .map(a => `<tr><td>${esc(a.attribute)}</td><td>${esc(a.attribute_value)}${a.attribute_value_extend?.conversion_inch ? ` (${esc(a.attribute_value_extend.conversion_inch)})` : ''}</td></tr>`).join('');
      const batchText = Object.entries(state.batches)
        .map(([id, b]) => b?.batch_number || b?.batch_no || JSON.stringify(b).slice(0, 60))
        .join('，') || '无';

      body = `
        <div class="xzy-row"><div class="k">标题</div><div class="v">${esc(d.name)}</div></div>
        <div class="xzy-row"><div class="k">SKU</div><div class="v">${esc(firstSku.sku)}（skuId: ${esc(firstSku.id)}）</div></div>
        <div class="xzy-row"><div class="k">价格</div><div class="v">${esc(priceText)}</div></div>
        <div class="xzy-row"><div class="k">库存</div><div class="v">${esc(dr.stock_text ?? dr.qty ?? '-')}（${esc(dr.delivery_region_name || '-')}）</div></div>
        <div class="xzy-row"><div class="k">月销量</div><div class="v">${esc(d.month_sale)}</div></div>
        <div class="xzy-row"><div class="k">上架时间</div><div class="v">${esc(d.onsale_at)}</div></div>
        <div class="xzy-row"><div class="k">品牌</div><div class="v">${esc(d.brand_name)} / ${esc(d.brand_main_name)}</div></div>
        <div class="xzy-row"><div class="k">类目</div><div class="v">${esc(cats)}</div></div>
        <div class="xzy-row"><div class="k">批次号</div><div class="v">${esc(batchText)}</div></div>
        <div class="xzy-row"><div class="k">图片</div><div class="v">主图 ${(d.images || []).length} 张，详情图 ${extractDetailImages(d).length} 张</div></div>
        ${attrRows ? `<table class="xzy-attrs">${attrRows}</table>` : ''}
      `;
    }

    panel.innerHTML = `
      <div class="xzy-head">
        <span>西之月采集（ID: ${esc(state.productId || '-')})</span>
        <span class="xzy-close">✕</span>
      </div>
      <div class="xzy-body">${body}</div>
      <div class="xzy-btns">
        <button class="ghost" id="xzy-copy-lite" ${state.detail ? '' : 'disabled'}>复制精简JSON</button>
        <button id="xzy-copy-full" ${state.detail ? '' : 'disabled'}>复制完整JSON</button>
      </div>
    `;
    panel.querySelector('.xzy-close').addEventListener('click', () => panel.classList.remove('open'));
    panel.querySelector('#xzy-copy-lite')?.addEventListener('click', () => copyJSON(buildLiteJSON, '精简JSON'));
    panel.querySelector('#xzy-copy-full')?.addEventListener('click', () => copyJSON(buildFullJSON, '完整JSON'));
  }

  /* ============================================================
   * 启动 & SPA 路由监听
   * ========================================================== */
  loadProduct();

  // Nuxt 客户端路由切换时（URL 变化）自动重新抓取
  setInterval(() => {
    if (location.href !== state.currentHref && location.pathname.startsWith('/products/')) {
      log('检测到路由切换，重新抓取');
      loadProduct();
    }
  }, 1500);
})();
