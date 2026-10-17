// ==UserScript==
// @name         1688 商品采集器
// @namespace    https://kuajing12345.com/
// @version      2.1
// @description  在 detail.1688.com 商品页注入浮动按钮，一键采集商品信息（标题/图片/视频/SKU/属性/描述/重量/起订量/阶梯价/供应商）。修复顿号分隔符/单值维度/sku-filter-button 文本兜底等多维度识别 bug。
// @author       昆仑
// @match        https://detail.1688.com/offer/*
// @run-at       document-idle
// @grant        GM_setClipboard
// @grant        GM_download
// @grant        GM_addStyle
// @grant        unsafeWindow
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 工具函数
   * ========================================================== */

  // 日志开关（需要排障时改成 true）
  const DEBUG = false;
  const log = (...args) => DEBUG && console.log('[1688采集]', ...args);

  // 还原 1688 图片压缩后缀 → 原图
  // 例：xxx.jpg_sum.jpg / xxx.jpg_b.jpg → xxx.jpg
  function restoreOriginUrl(url) {
    if (!url) return url;
    if (url.endsWith('.jpg_sum.jpg')) return url.replace('.jpg_sum.jpg', '.jpg');
    if (url.endsWith('.jpg_b.jpg'))   return url.replace('.jpg_b.jpg', '.jpg');
    return url;
  }

  // 价格字符串 → 数字
  function parsePrice(text) {
    if (!text) return 0;
    const cleaned = String(text).replace(/[^\d.]/g, '');
    return parseFloat(cleaned) || 0;
  }

  // 判断元素是否在按钮内（排除图标/箭头）
  function isInButton(el) {
    return el.closest('button') !== null ||
           el.closest('.button') !== null ||
           el.closest('[role="button"]') !== null ||
           el.closest('.od-gallery-button') !== null ||
           el.closest('.gallery-button') !== null ||
           el.closest('.video-icon') !== null ||
           el.closest('.btn') !== null;
  }

  // 判断图片是否有效（排除占位符/箭头/按钮/icon/过小图片）
  function isValidImage(el, src) {
    return !!src &&
           !src.includes('data:image') &&
           !src.includes('placeholder') &&
           !src.includes('arrow') &&
           !src.includes('button') &&
           !src.includes('icon') &&
           !src.includes('logo') &&
           !isInButton(el) &&
           el.width > 20 &&
           el.height > 20;
  }

  // 获取图片 src（支持懒加载兜底）
  function getImageSrc(img) {
    let src = img.src ||
              img.getAttribute('data-src') ||
              img.getAttribute('data-lazyload-src') ||
              img.getAttribute('data-original') ||
              img.getAttribute('data-lazy') ||
              '';
    return src;
  }

  /* ============================================================
   * 等待关键 DOM 渲染完成（SKU / 属性等异步加载）
   * ========================================================== */
  function waitForKeyDom(timeout = 8000, interval = 300) {
    return new Promise((resolve) => {
      const keySelectors = [
        '.sku-item-wrapper', '.expand-view-item', '.sku-list-item',
        '.single-sku-list-wrap', '.prop-item-inner-wrapper',
        '.sku-filter-button', '.offer-attr-item', '#productAttributes',
        '.title-text', '.discountPrice-price'
      ];
      const start = Date.now();
      (function check() {
        const found = keySelectors.some(s => document.querySelector(s));
        // runParams 存在也算就绪（更准确的数据源）
        let win;
        try { win = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window; } catch (e) { win = window; }
        const rpReady = !!(win.runParams || win.__INIT_DATA__);
        if (found || rpReady) return resolve(true);
        if (Date.now() - start > timeout) {
          log('等待关键 DOM 超时，继续尝试采集');
          return resolve(false);
        }
        setTimeout(check, interval);
      })();
    });
  }

  /* ============================================================
   * 从 window.runParams 提取 SKU / MOQ / 阶梯价（最准确的数据源）
   * 失败时返回 null，由调用方回退到 DOM 解析
   * ========================================================== */
  function extractFromRunParams() {
    try {
      let win;
      try { win = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window; } catch (e) { win = window; }
      const rp = win.runParams || win.__INIT_DATA__ || win.__initial_data__;
      if (!rp || !rp.data) return null;
      const data = rp.data;

      // SKU 模型（字段名因 1688 页面版本而异，做兼容）
      const skuModel = data.skuModel || data.skuParam || data.skuPropsModel;
      if (!skuModel) return null;

      const skuProps = skuModel.skuProps || skuModel.props || [];
      const skuInfoMap = skuModel.skuInfoMap || skuModel.skuList || {};

      // 构建 "propId:valueId" → 变体值描述
      const propDict = {};
      skuProps.forEach(prop => {
        const propId = prop.propId || prop.id;
        const propName = prop.prop || prop.name || '';
        (prop.value || prop.values || []).forEach(v => {
          const valueId = v.valueId || v.vid || v.id;
          const key = `${propId}:${valueId}`;
          propDict[key] = {
            propName,
            propValue: v.propValue || v.value || v.name || '',
            imageUrl: v.imageUrl || v.image || v.img || ''
          };
        });
      });

      // skuInfoMap 的 key 格式可能是 "propId:valueId&propId:valueId" 或 ";" 分隔
      const skus = [];
      const isMap = Object.prototype.toString.call(skuInfoMap) === '[object Object]';
      const entries = isMap
        ? Object.keys(skuInfoMap).map(k => [k, skuInfoMap[k]])
        : (Array.isArray(skuInfoMap) ? skuInfoMap.map(i => [i.skuId, i]) : []);

      entries.forEach(([key, info]) => {
        if (!info) return;
        const price = parsePrice(info.price || info.discountPrice || info.amount || '');
        if (!price && !info.skuId) return;
        // 解析变体名
        let name = info.skuName || info.name || '';
        if (!name) {
          const parts = String(key).split(/[&;]/).filter(Boolean);
          name = parts.map(p => propDict[p]?.propValue || '').filter(Boolean).join(' / ');
        }
        // 取该 SKU 的主图（任一变体维度的 imageUrl）
        const image = String(key).split(/[&;]/)
          .map(p => propDict[p]?.imageUrl)
          .find(Boolean) || '';
        skus.push({
          name: name || `规格${skus.length + 1}`,
          price,
          image,
          moq: parsePrice(info.beginAmount || info.minOrder || 0),
          stock: parsePrice(info.canBookAmount || info.stock || info.amount || 0),
          skuId: info.skuId || info.sku || ''
        });
      });

      // 全局起订量 MOQ
      const orderParam = data.orderParam || data.orderInfo || {};
      const globalMoq = parsePrice(
        orderParam.beginAmount || orderParam.minOrder || orderParam.unitMatch || 0
      );

      // 阶梯价
      const priceModel = data.priceModel || data.priceInfo || {};
      let ladder = priceModel.ladderPrice || priceModel.ladderPrice || data.ladderPrice || null;
      if (Array.isArray(ladder)) {
        ladder = ladder.map(l => ({
          quantity: parseInt(l.beginAmount || l.quantity || l.minQuantity || 0, 10),
          price: parsePrice(l.price || l.amount || '')
        })).filter(l => l.quantity > 0);
      } else {
        ladder = null;
      }

      log('runParams 解析成功: SKU', skus.length, '个, MOQ', globalMoq, '阶梯', ladder);
      return {
        skus,
        globalMoq,
        ladder: (Array.isArray(ladder) && ladder.length) ? ladder : null
      };
    } catch (e) {
      log('runParams 解析失败:', e);
      return null;
    }
  }

  /* ============================================================
   * DOM 兜底：起订量 MOQ
   * ========================================================== */
  function extractMoqFromDom() {
    const sels = [
      '.begin-amount', '.beginAmount', '#beginAmount',
      '.price-title .begin', '.quantity-start', '.order-min-quantity'
    ];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (el) {
        const m = (el.textContent || '').match(/(\d+(\.\d+)?)/);
        if (m) return parseInt(m[1], 10) || 0;
      }
    }
    // 兜底：从价格区域父节点文本里抓 "≥N件" / "起批N件"
    const priceArea = document.querySelector('.price, .discountPrice-price, .price-info');
    if (priceArea) {
      const m = (priceArea.parentElement?.textContent || '').match(/(?:≥|起批|起订|最少)\s*(\d+)/);
      if (m) return parseInt(m[1], 10) || 0;
    }
    return 0;
  }

  /* ============================================================
   * DOM 兜底：阶梯价
   * ========================================================== */
  function extractLadderPriceFromDom() {
    const sels = ['.price-ladder', '.ladder-price', '.quantity-price', '.qp-wrapper'];
    for (const s of sels) {
      const container = document.querySelector(s);
      if (!container) continue;
      const items = container.querySelectorAll('.ladder-item, .qp-item, tr');
      const ladder = [];
      items.forEach(item => {
        const text = item.textContent || '';
        const qm = text.match(/(\d+)\s*(?:件|个|起)?/);
        const pm = text.match(/(\d+(?:\.\d+)?)\s*元?/);
        if (qm && pm) {
          ladder.push({ quantity: parseInt(qm[1], 10), price: parseFloat(pm[1]) });
        }
      });
      if (ladder.length) return ladder;
    }
    return null;
  }

  /* ============================================================
   * 1. y() — 提取标题 + 图片 + 视频
   * ========================================================== */
  function extractBasicInfo() {
    const titleEl = document.querySelector('.title-text') ||
                    document.querySelector('.title-content');
    const title = (titleEl?.textContent || '').trim() || '';

    const images = [];

    // 主图
    document.querySelectorAll('.gallery-img img, .main-image img, .detail-gallery-img img').forEach(el => {
      const src = getImageSrc(el);
      if (isValidImage(el, src)) images.push(restoreOriginUrl(src));
    });

    // 缩略图
    document.querySelectorAll('.thumb-img img, .thumbnail img').forEach(el => {
      const src = getImageSrc(el);
      if (isValidImage(el, src)) images.push(restoreOriginUrl(src));
    });

    // 各种细节图容器
    ['.detail-gallery img', '.preview-list img', '.fd-clr img', '.od-pc-offer-tab img',
     '.offer-detail-tab img', '.main-pic img', '.pic-view img', '.preview-wrap img',
     '.detail-pic img', '.product-image img', '.offer-image img'].forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        const src = getImageSrc(el);
        if (isValidImage(el, src)) images.push(restoreOriginUrl(src));
      });
    });

    // 兜底：上面都没拿到时，遍历所有 img，只保留 1688/alibaba/alicdn 域名的
    if (images.length === 0) {
      document.querySelectorAll('img').forEach(el => {
        const src = el.src;
        if (src && !src.includes('data:image') &&
            !src.includes('placeholder') && !src.includes('logo') &&
            !src.includes('icon') && !src.includes('arrow') &&
            !src.includes('button') && !isInButton(el) &&
            el.width > 20 && el.height > 20 &&
            (src.includes('1688') || src.includes('alibaba') || src.includes('alicdn'))) {
          images.push(restoreOriginUrl(src));
        }
      });
    }

    // 视频
    const videoSourceEl = document.querySelector('video source, .video-player source');
    const videoEl = document.querySelector('video');
    const video = videoSourceEl?.src || videoEl?.src || '';

    return { title, images: [...new Set(images)], video };
  }

  /* ============================================================
   * 2. w() — 提取规格选项（按维度分组，颜色/尺码等独立返回）
   * ========================================================== */
  function extractSpecOptions() {
    const result = [];

    // 取单个维度容器下的选项（不带维度名）
    function pickItemFromContainer(container) {
      const nameEl = container.querySelector('.prop-name, .prop-item-text, .label-name');
      const name = (nameEl?.textContent || '').trim();
      if (!name) return null;
      let image = '';
      const imgEl = container.querySelector('.prop-img, img');
      if (imgEl) {
        if (imgEl.src && imgEl.src.startsWith('http')) {
          image = restoreOriginUrl(imgEl.src);
        } else {
          const bg = window.getComputedStyle(imgEl).backgroundImage;
          const m = bg && bg.match(/http.*\.(jpg|png|jpeg)/);
          image = m ? m[0] : '';
        }
      }
      return { name, image };
    }

    // 方法1：按维度容器分组（1688 多维度 SKU 真实结构）
    // 每个维度是一个独立容器，维度名在容器头部，选项在容器内
    const dimensionContainerSelectors = [
      '.sku-prop',                       // Ant Design 通用维度
      '.sku-selection-module',           // 1688 新版
      '.obj-level3-color',               // 旧版颜色维度
      '.sku-props-list .selector-prop', // 旧版 selector
      '.prop-block'                      // 兜底
    ];
    let dimensionContainers = [];
    for (const sel of dimensionContainerSelectors) {
      const found = document.querySelectorAll(sel);
      if (found.length >= 2) { // 至少 2 个维度才用这个方法（单维度走后面）
        dimensionContainers = Array.from(found);
        log('按维度容器采集规格:', sel, '维度数:', found.length);
        break;
      }
    }

    for (const container of dimensionContainers) {
      // 维度名（颜色/规格/款式...）
      let groupName = '';
      const nameSelCandidates = [
        '.sku-prop-name', '.sku-selection-name', '.prop-name',
        '.prop-title', '.sku-prop-title', '.obj-level3-name'
      ];
      for (const sel of nameSelCandidates) {
        const el = container.querySelector(sel);
        if (el) { groupName = (el.textContent || '').trim().replace(/[:：]\s*$/, ''); break; }
      }
      // 选项
      const itemSelectors = [
        '.prop-item-inner-wrapper', '.sku-selection-opt',
        '.sku-filter-button', '.selector-prop-item'
      ];
      let values = [];
      for (const sel of itemSelectors) {
        const items = container.querySelectorAll(sel);
        if (items.length) {
          items.forEach(it => {
            const v = pickItemFromContainer(it);
            if (v) values.push(v);
          });
          break;
        }
      }
      if (values.length) {
        result.push({ name: groupName || `维度${result.length + 1}`, values });
      }
    }

    if (result.length === 0) {
      // 方法2：旧版整组混在一起（兜底，无法区分维度）
      const values = [];
      document.querySelectorAll('.prop-item-inner-wrapper').forEach(item => {
        const v = pickItemFromContainer(item);
        if (v) values.push(v);
      });
      if (values.length === 0) {
        document.querySelectorAll('.sku-filter-button').forEach(item => {
          const nameEl = item.querySelector('.label-name, .prop-name, .prop-item-text, .sku-label');
          // Bug3 fix: 找不到子元素时直接读按钮自身文本
          let name = (nameEl?.textContent || '').trim();
          if (!name) name = (item.innerText || item.textContent || '').trim();
          const imgEl = item.querySelector('img');
          let image = '';
          if (imgEl) {
            image = restoreOriginUrl(imgEl.src) || '';
          } else {
            const bg = window.getComputedStyle(item).backgroundImage;
            const m = bg && bg.match(/http[^'")]*\.(jpg|png|jpeg|webp)/i);
            image = m ? m[0] : '';
          }
          if (name) values.push({ name, image });
        });
      }
      if (values.length === 0) {
        document.querySelectorAll('.sku-props-list .selector-prop-item').forEach(item => {
          const v = pickItemFromContainer(item);
          if (v) values.push(v);
        });
      }
      if (values.length) result.push({ name: '规格选项', values });
    }

    // 方法3：从属性表反推变体维度（DOM 选择器不灵时的终极兜底）
    // 1688 详情页的"颜色"/"规格"等变体维度通常会出现在属性表里，
    // value 是逗号/顿号分隔的多个值。直接从属性表反推，最稳。
    if (result.length < 2) {
      const attrs = extractAttributes();
      const variantKeywords = ['颜色', '规格', '尺寸', '款式', '容量', '版本', '型号', '材质', '质地', '图案', '花色', '分类'];
      const fromAttrs = [];
      attrs.forEach(a => {
        // Bug1 fix: 分隔符增加顿号"、"（属性表大量用顿号）
        const parts = (a.value || '').split(/[,，、;；\/|]/).map(s => s.trim()).filter(Boolean);
        if (parts.length >= 1 && parts.length <= 50) {
          const isVariant = variantKeywords.some(k => a.name.includes(k));
          if (isVariant) {
            // Bug2 fix: 单值维度也允许推入，但要满足：
            //   a) parts 长度 ≥ 2（多选项）直接推入，或
            //   b) parts 长度 == 1 但值本身含有分隔符（如 "A、B、C" 被上游吞了），
            //      这里再用顿号二次拆分；或者作为"辅助"维度在有其他多值维度时并入。
            if (parts.length >= 2) {
              fromAttrs.push({
                name: a.name,
                values: parts.map(v => ({
                  name: v,
                  image: findVariantImageFromDom(v)
                }))
              });
            } else if (parts.length === 1) {
              // 二次尝试：单值内部是否还含有顿号分隔（某些属性表写法怪异）
              const innerSplit = parts[0].split(/、/).map(s => s.trim()).filter(Boolean);
              if (innerSplit.length >= 2) {
                fromAttrs.push({
                  name: a.name,
                  values: innerSplit.map(v => ({
                    name: v,
                    image: findVariantImageFromDom(v)
                  }))
                });
              } else {
                // 单值先暂存，后面判断是否和多值维度一起放行
                // （避免一堆 1 项维度污染；只有和真实变体量搭配时才加进来凑笛卡尔积）
                a._singleValueDim = parts[0];
                fromAttrs.push({
                  name: a.name,
                  values: [{ name: parts[0], image: findVariantImageFromDom(parts[0]) }],
                  _isSingle: true
                });
              }
            }
          }
        }
      });
      // Bug2 fix: 返回条件从 ≥ 2 改为 ≥ 1
      // 但如果全是单值维度，不做笛卡尔积（没意义），保留 1 维路径
      const multiCount = fromAttrs.filter(d => !d._isSingle).length;
      const validDims = fromAttrs.filter(d => !d._isSingle || multiCount >= 1);
      if (validDims.length >= 1) {
        // 清理临时标记
        validDims.forEach(d => { delete d._isSingle; });
        log('从属性表反推变体维度:',
          validDims.map(d => `${d.name}(${d.values.length}/${d.values.filter(v => v.image).length}有图)`).join(' '),
          multiCount >= 2 ? '(多维→笛卡尔积)' : multiCount === 1 ? '(含单值辅助维度→笛卡尔积)' : '(单维)');
        return validDims;
      }
    }

    log('采集到的规格维度:', result.length,
      result.map(r => `${r.name}(${r.values.length})`));
    return result;
  }

  /* ------------------------------------------------------------
   * findVariantImageFromDom(name)
   * 根据"白色"等变体值，在 DOM 找对应的可点击按钮，取其内部图
   * 用于属性反推分支补充变体图
   * ---------------------------------------------------------- */
  function findVariantImageFromDom(variantName) {
    if (!variantName) return '';
    // 所有可能含变体按钮的容器
    const selectors = [
      '.prop-item-inner-wrapper',
      '.sku-filter-button',
      '.selector-prop-item',
      '.sku-selection-opt',
      '.obj-level3-color > *',
      '.obj-level3 > *',
      '.sku-props-list .selector-prop-item',
      '[class*="prop-item"]',
      '[class*="sku-item"]',
      '[class*="selector-item"]'
    ];
    const candidates = new Set();
    selectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => candidates.add(el));
    });

    // 优先精确匹配，再模糊匹配
    // 1. 精确：button 的 textContent === "白色"
    for (const el of candidates) {
      const text = (el.textContent || '').trim();
      if (text === variantName) {
        const img = extractImageFromElement(el);
        if (img) return img;
      }
    }
    // 2. 精确：button 内某个子元素的 textContent === "白色"
    for (const el of candidates) {
      const sub = el.querySelector('.prop-name, .prop-item-text, .label-name, span, div');
      const text = (sub?.textContent || '').trim();
      if (text === variantName) {
        const img = extractImageFromElement(el);
        if (img) return img;
      }
    }
    // 3. 模糊：button 的 textContent 包含 "白色"
    for (const el of candidates) {
      const text = (el.textContent || '').trim();
      if (text.length < 20 && text.includes(variantName)) {
        const img = extractImageFromElement(el);
        if (img) return img;
      }
    }
    return '';
  }

  /* 从元素提取图片（img.src 或 background-image） */
  function extractImageFromElement(el) {
    if (!el) return '';
    // 1. img 标签
    const img = el.querySelector('img');
    if (img && img.src && img.src.startsWith('http') && !/svg|placeholder|lazyload|loading/i.test(img.src)) {
      return restoreOriginUrl(img.src);
    }
    // 2. 带背景图的元素（颜色按钮常用）
    const bgEls = el.querySelectorAll('.prop-img, .sku-img, [class*="prop-img"], [class*="sku-img"], div, span');
    for (const bgEl of bgEls) {
      const bg = window.getComputedStyle(bgEl).backgroundImage;
      const m = bg && bg.match(/http.*\.(jpg|png|jpeg|webp)/);
      if (m && !/svg|placeholder|lazyload|loading/i.test(m[0])) {
        return restoreOriginUrl(m[0]);
      }
    }
    return '';
  }

  /* ============================================================
   * 3. C() — 提取 SKU 详情（5 种选择器兜底）
   * ========================================================== */
  function extractSkuDetails() {
    const result = [];

    // 方法1：标准 SKU 列表
    const skuWrappers = document.querySelectorAll('.sku-item-wrapper');
    if (skuWrappers.length) {
      log('方法1：标准SKU列表，找到', skuWrappers.length, '个');
      skuWrappers.forEach((item, idx) => {
        let image = '';
        const imgEl = item.querySelector('.sku-item-image');
        if (imgEl) {
          const bg = window.getComputedStyle(imgEl).backgroundImage;
          const m = bg && bg.match(/http.*\.(jpg|png|jpeg)/);
          image = m ? m[0] : '';
        }
        if (!image) {
          const img = item.querySelector('.sku-item-wrapper-img img, .sku-item-img img') ||
                       item.querySelector('img');
          if (img) image = restoreOriginUrl(img.src);
        }
        const nameEl = item.querySelector('.sku-item-name');
        const name = (nameEl?.textContent || '').trim() || `规格${idx + 1}`;
        const priceEl = item.querySelector('.discountPrice-price');
        const price = parsePrice(priceEl?.textContent || '0');
        result.push({ name, price, image });
        log(`添加SKU ${idx + 1}:`, { name, price, image });
      });
      if (result.length) return result;
    }

    // 方法2：展开视图
    const expandItems = document.querySelectorAll('.expand-view-item');
    if (expandItems.length) {
      log('方法2：展开视图SKU，找到', expandItems.length, '个');
      expandItems.forEach((item, idx) => {
        let image = '';
        const img = item.querySelector('img');
        if (img) image = restoreOriginUrl(img.src || img.getAttribute('data-src') || '');
        const nameEl = item.querySelector('.item-label');
        const name = (nameEl?.textContent || '').trim() || `规格${idx + 1}`;
        const priceEl = item.querySelector('.item-price-stock');
        const price = parsePrice(priceEl?.textContent || '0');
        result.push({ name, price, image });
      });
      if (result.length) return result;
    }

    // 方法3：SKU 列表项
    const listItems = document.querySelectorAll('.sku-list-item');
    if (listItems.length) {
      log('方法3：SKU列表项，找到', listItems.length, '个');
      listItems.forEach((item, idx) => {
        let image = '';
        const img = item.querySelector('img');
        if (img) image = restoreOriginUrl(img.src || '');
        const nameEl = item.querySelector('.sku-item-name-text');
        const name = (nameEl?.textContent || '').trim() || `规格${idx + 1}`;
        const priceEl = item.querySelector('.sku-item-price');
        const price = parsePrice(priceEl?.textContent || '0');
        result.push({ name, price, image });
      });
      if (result.length) return result;
    }

    // 方法4：单 SKU 列表包装
    const singleWrap = document.querySelectorAll('.single-sku-list-wrap');
    if (singleWrap.length) {
      log('方法4：单SKU列表包装，找到', singleWrap.length, '个');
      const priceWrap = document.querySelectorAll('.single-price-warp');
      singleWrap.forEach((item, idx) => {
        let image = '';
        const popEl = item.querySelector('.single-sku-img-pop');
        if (popEl) {
          const bg = window.getComputedStyle(popEl).backgroundImage;
          const m = bg && bg.match(/http.*\.(jpg|png|jpeg)/);
          image = m ? restoreOriginUrl(m[0]) : '';
        }
        let name = `规格${idx + 1}`;
        const spanEls = item.querySelectorAll('.single-sku-title span');
        if (spanEls.length > 1 && spanEls[1]) {
          const t = (spanEls[1].textContent || '').trim();
          if (t) name = t;
        }
        let price = 0;
        if (priceWrap[idx]) {
          const titleEl = priceWrap[idx].querySelector('.price-title');
          price = parsePrice(titleEl?.textContent || '0');
        }
        result.push({ name, price, image });
      });
      if (result.length) return result;
    }

    // 方法5：表格 SKU（next-table）
    const tableBody = document.querySelector('.next-table-body table');
    if (tableBody) {
      const rows = tableBody.querySelectorAll('tr');
      if (rows.length) {
        log('方法5：表格SKU，找到', rows.length, '行');
        rows.forEach((row, idx) => {
          let image = '';
          const skuSel = row.querySelector('.od-gyp-pc-sku-selection-sku');
          if (skuSel) {
            const bg = window.getComputedStyle(skuSel).backgroundImage;
            const m = bg && bg.match(/http.*\.(jpg|png|jpeg)/);
            image = m ? m[0] : '';
          }
          const nameEl = row.querySelector('span.normal-text');
          const name = (nameEl?.textContent || '').trim() || `规格${idx + 1}`;
          const priceEl = row.querySelector('.price');
          const price = parsePrice(priceEl?.textContent || '0');
          result.push({ name, price, image });
        });
        if (result.length) return result;
      }
    }

    // Bug5 方法6：兜底 - 用页面上的 sku-filter-button 直接生成 SKU（只填 name 和 图，价格用页面默认价）
    if (result.length === 0) {
      const btns = document.querySelectorAll('.sku-filter-button');
      if (btns.length > 0) {
        log('方法6：用sku-filter-button按钮兜底生成SKU，找到', btns.length, '个');
        const defaultPrice = parsePrice(
          document.querySelector('.price, .current-price, .discountPrice-price, .item-price-stock, [class*="price"]')?.textContent || '0'
        );
        btns.forEach((btn, idx) => {
          let name = (btn.querySelector('.label-name, .prop-name, .sku-label, span, div')?.textContent || '').trim();
          if (!name) name = (btn.innerText || btn.textContent || '').trim();
          let image = '';
          const imgEl = btn.querySelector('img');
          if (imgEl) image = restoreOriginUrl(imgEl.src || '');
          if (!image) {
            const bg = window.getComputedStyle(btn).backgroundImage;
            const m = bg && bg.match(/http[^'")]*\.(jpg|png|jpeg|webp)/i);
            if (m) image = m[0];
          }
          if (name) result.push({ name, price: defaultPrice, image });
        });
        if (result.length) return result;
      }
    }

    log('所有方法都没有采集到SKU详情');
    return result;
  }

  /* ============================================================
   * 4. S() — 提取商品属性（3 种选择器兜底）
   * ========================================================== */
  function extractAttributes() {
    const result = [];

    // 方法1：.offer-attr-item
    const offerAttrs = document.querySelectorAll('.offer-attr-item');
    if (offerAttrs.length) {
      log('属性方法1：offer-attr-item，找到', offerAttrs.length, '个');
      offerAttrs.forEach(item => {
        const nameEl = item.querySelector('.offer-attr-item-name');
        const valueEl = item.querySelector('.offer-attr-item-value');
        const name = (nameEl?.textContent || '').trim();
        const value = (valueEl?.textContent || '').trim();
        if (name && value) result.push({ name, value });
      });
      if (result.length) return result;
    }

    // 方法2：Ant Design 描述列表
    const descRows = document.querySelectorAll('#productAttributes .ant-descriptions-row, .ant-descriptions-row');
    if (descRows.length) {
      log('属性方法2：ant-descriptions，找到', descRows.length, '行');
      descRows.forEach(row => {
        const labels = row.querySelectorAll('.ant-descriptions-item-label span');
        const values = row.querySelectorAll('.ant-descriptions-item-content .field-value');
        const count = Math.min(labels.length, values.length);
        for (let i = 0; i < count; i++) {
          const name = (labels[i]?.textContent || '').trim();
          const value = (values[i]?.textContent || '').trim();
          if (name && value) result.push({ name, value });
        }
      });
      if (result.length) return result;
    }

    // 方法3：标准属性列表
    const attrItems = document.querySelectorAll('.attr-item, .product-attr-item');
    if (attrItems.length) {
      log('属性方法3：标准属性列表，找到', attrItems.length, '个');
      attrItems.forEach(item => {
        const nameEl = item.querySelector('.attr-name, .attr-key');
        const valueEl = item.querySelector('.attr-value, .attr-val');
        const name = (nameEl?.textContent || '').trim();
        const value = (valueEl?.textContent || '').trim();
        if (name && value) result.push({ name, value });
      });
      if (result.length) return result;
    }

    log('所有方法都没有采集到属性');
    return result;
  }

  /* ============================================================
   * 5. _() — 提取描述文本 + 详情图（含 shadow DOM 穿透）
   * ========================================================== */
  function extractDescription() {
    const textArr = [];
    const imgArr = [];
    const containers = ['#detailContentContainer', '.html-description'];

    // 文本
    containers.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        const text = (el.textContent || '').trim();
        if (text.length > 10) textArr.push(text);
      });
      const root = document.querySelector(sel);
      if (root?.shadowRoot) {
        const richText = root.shadowRoot.querySelector('.rich-text-component');
        const text = (richText?.textContent || '').trim();
        if (text.length > 10) textArr.push(text);
        root.shadowRoot.querySelectorAll('div, p, span').forEach(el => {
          const text = (el.textContent || '').trim();
          if (text.length > 10 && !textArr.includes(text)) textArr.push(text);
        });
      }
    });

    // 详情图
    containers.forEach(sel => {
      document.querySelectorAll(`${sel} img`).forEach(img => {
        let src = img.src;
        if (!src || /data:image|placeholder|loading|lazyload\.png/.test(src)) {
          src = img.getAttribute('data-lazyload-src') ||
                img.getAttribute('data-src') ||
                img.getAttribute('data-original') ||
                img.getAttribute('data-lazy') || '';
        }
        if (src && !/data:image|placeholder|loading|lazyload\.png/.test(src) && src.startsWith('http')) {
          imgArr.push(src);
        }
      });
      const root = document.querySelector(sel);
      if (root?.shadowRoot) {
        root.shadowRoot.querySelectorAll('img').forEach(img => {
          let src = img.src;
          if (!src || /data:image|placeholder|loading|lazyload\.png/.test(src)) {
            src = img.getAttribute('data-lazyload-src') ||
                  img.getAttribute('data-src') ||
                  img.getAttribute('data-original') ||
                  img.getAttribute('data-lazy') || '';
          }
          if (src && !/data:image|placeholder|loading|lazyload\.png/.test(src) && src.startsWith('http')) {
            imgArr.push(src);
          }
        });
      }
    });

    return { text: [...new Set(textArr)].join('\n'), images: [...new Set(imgArr)] };
  }

  /* ============================================================
   * 6. T() — SKU 笛卡尔积组合
   * ========================================================== */
  function composeSkus(specs, skuDetails, basicInfo) {
    log('生成SKU组合，规格维度数:', specs.length, '详情数量:', skuDetails.length);

    // 多维度 SKU（≥2 个维度，如颜色 × 规格）→ 笛卡尔积
    // 1688 详情页 DOM 通常只渲染一个维度的 SKU 行（规格维度），
    // 颜色等维度需做笛卡尔积；价格用 skuDetails 中规格维度对应的价格
    if (specs.length >= 2) {
      log('检测到多维度 SKU，执行笛卡尔积:',
        specs.map(s => `${s.name}×${s.values.length}`).join(' '));

      // 笛卡尔积所有维度
      let combos = [{ names: [], images: [] }];
      specs.forEach(spec => {
        const next = [];
        combos.forEach(c => {
          (spec.values || []).forEach(v => {
            next.push({
              names: [...c.names, v.name],
              images: [...c.images, v.image]
            });
          });
        });
        combos = next;
      });
      log('笛卡尔积生成 SKU 组合数:', combos.length);

      return combos.map(combo => {
        const name = combo.names.join('; ');
        // 反向匹配价格：skuDetails.name 包含组合的所有维度值
        // （同规格不同颜色通常同价，用规格维度的价格即可）
        let price = 0;
        let matchedImage = '';
        if (skuDetails.length > 0) {
          const matched = skuDetails.find(sd =>
            combo.names.every(n => (sd.name || '').includes(n))
          );
          if (matched) {
            price = matched.price;
            matchedImage = matched.image || '';
          } else {
            // 兜底：用最后一个维度（通常是规格维度）的值做模糊匹配
            const lastDim = combo.names[combo.names.length - 1];
            const fuzzy = skuDetails.find(sd => (sd.name || '').includes(lastDim));
            if (fuzzy) {
              price = fuzzy.price;
              matchedImage = fuzzy.image || '';
            } else {
              // 再兜底：skuDetails 中第一个非 0 的价格（只要能匹配到维度值中的任一项）
              const anyMatch = skuDetails.find(sd =>
                combo.names.some(n => (sd.name || '').includes(n)) && sd.price > 0
              );
              if (anyMatch) {
                price = anyMatch.price;
                matchedImage = anyMatch.image || '';
              }
            }
          }
        }
        // Bug5 最终兜底：价格仍为 0 时，用页面默认价（商品主显示价格）
        if (price === 0) {
          const def = parsePrice(
            document.querySelector('.price, .current-price, .discountPrice-price, .item-price-stock, [class*="price"]')?.textContent || '0'
          );
          if (def > 0) price = def;
        }
        // 图优先级：颜色维度图 > 规格维度图 > skuDetails 匹配图 > 商品主图
        // 所有图都要过滤 svg/icon/lazyload/placeholder（避免拿到小图标）
        const isRealImage = (url) => url && !/svg|placeholder|lazyload|loading|tps-\d+-\d+/i.test(url);
        const image =
          combo.images.find(isRealImage) ||
          (isRealImage(matchedImage) ? matchedImage : '') ||
          basicInfo.images.find(isRealImage) ||
          basicInfo.images[0] ||
          '';
        return {
          name,
          price,
          primary_image: image,
          video: basicInfo.video
        };
      });
    }

    // 单维度或无维度 → 用 skuDetails（已包含完整变体组合）
    // ⚠️ 不应再与规格选项做笛卡尔积，否则会生成不存在的虚假组合
    // （例如 3 颜色 × 5 行 = 15 个虚假 SKU）
    if (skuDetails.length > 0) {
      log('使用 SKU 详情作为最终列表（已包含完整变体组合）');
      return skuDetails.map(sku => ({
        name: sku.name,
        price: sku.price,
        primary_image: sku.image || basicInfo.images[0] || '',
        video: basicInfo.video
      }));
    }

    // 没有 SKU 详情，只有规格选项 → 用默认价
    const flatSpecs = [];
    specs.forEach(spec => {
      (spec.values || []).forEach(v => flatSpecs.push({ name: v.name, image: v.image || '' }));
    });
    if (flatSpecs.length > 0) {
      log('只有规格选项，使用默认价格');
      const priceEl = document.querySelector('.price, .current-price, .item-price-stock');
      const defaultPrice = parsePrice(priceEl?.textContent || '0');
      return flatSpecs.map(spec => ({
        name: spec.name,
        price: defaultPrice,
        primary_image: spec.image || basicInfo.images[0] || '',
        video: basicInfo.video
      }));
    }

    // 都没有 → 单 SKU 兜底
    log('生成默认SKU');
    const priceEl = document.querySelector('.price, .current-price, .item-price-stock, .discountPrice-price');
    const defaultPrice = parsePrice(priceEl?.textContent || '0');
    return [{
      name: basicInfo.title || '未命名',
      price: defaultPrice,
      primary_image: basicInfo.images[0] || '',
      video: basicInfo.video
    }];
  }

  /* ============================================================
   * 主采集函数：组装最终数据结构
   * ========================================================== */
  function collectProduct() {
    const basic    = extractBasicInfo();
    const specs    = extractSpecOptions();
    const skuDom   = extractSkuDetails();
    const attrs    = extractAttributes();
    const desc     = extractDescription();

    // 优先从 window.runParams 提取（最准确），失败则回退到 DOM 解析
    const rp = extractFromRunParams();
    let skuList, moq, ladderPrice, source;
    if (rp && rp.skus.length > 0) {
      log('使用 runParams 数据源');
      skuList = rp.skus.map(sku => ({
        name: sku.name,
        price: sku.price,
        primary_image: sku.image || basic.images[0] || '',
        video: basic.video,
        moq: sku.moq || 0,
        stock: sku.stock || 0,
        sku_id: sku.skuId || ''
      }));
      moq = rp.globalMoq || 0;
      ladderPrice = rp.ladder || null;
      source = 'runParams';
    } else {
      log('runParams 不可用，回退到 DOM 解析');
      skuList = composeSkus(specs, skuDom, basic);
      moq = extractMoqFromDom();
      ladderPrice = extractLadderPriceFromDom();
      source = 'dom_parser';
    }

    // 提取重量：先从 #productPackInfo 取，再扫描属性名含"重量"/"净重"
    let weight = 0;
    const packWeightEl = document.querySelector('#productPackInfo td.field-value');
    if (packWeightEl) {
      weight = parseFloat((packWeightEl.textContent || '').replace(/[^\d.]/g, '')) || 0;
    }
    if (!weight) {
      for (const attr of attrs) {
        if (attr.name.includes('重量') || attr.name.includes('净重')) {
          const m = attr.value.match(/([\d.]+)/);
          if (m) { weight = parseFloat(m[1]); break; }
        }
      }
    }

    // 提取供应商信息
    const supplierInfo = extractSupplierInfo();

    const goodsId = (window.location.pathname.split('/').pop() || '').replace(/\.html$/, '');

    const payload = {
      collection_source_platform: '1688',
      origin_data: {
        collected_by: source,
        timestamp: Date.now(),
        collected_from: 'userscript'
      },
      data: {
        url: window.location.href,
        goods_id: goodsId,
        goods_name: basic.title,
        supplier: supplierInfo,
        description: desc,
        images: basic.images,
        video: basic.video,
        skus: skuList,
        attributes: attrs,
        productPackInfo: { weight },
        moq,
        ladder_price: ladderPrice
      },
      collect_from: '1688'
    };

    log('采集到的数据:', payload);
    return payload;
  }

  /* ============================================================
   * 提取供应商信息（shop_id / shop_url / company_name）
   * 查找优先级：页脚区域 > 供应商模块 > 页面底部文本
   * 排除商品标题/描述中的误匹配（如"公司年会"）
   * ========================================================== */
  function extractSupplierInfo() {
    const info = { shop_id: '', shop_url: '', company_name: '' };

    // 1. shop_id & shop_url
    const shopLink = document.querySelector('a[href*="shop"]');
    if (shopLink) {
      info.shop_url = shopLink.href || '';
      const m = info.shop_url.match(/shop([a-zA-Z0-9]+)\.1688\.com/);
      if (m) info.shop_id = m[1];
    }

    const companyPats = [
      /([\u4e00-\u9fa5A-Za-z0-9]{2,40}(?:股份有限公司|有限责任公司|有限公司|集团公司|分公司))/,
      /([\u4e00-\u9fa5]{2,30}(?:加工厂|制造厂|工厂|商行|门市部|门市|经营部))/,
    ];
    // 单字"公司""厂"风险高，单独处理（加上下文过滤）
    const riskyPats = [
      /([\u4e00-\u9fa5A-Za-z0-9]{4,40}(?:公司|厂|店))/,
    ];
    // 排除关键词：匹配到这些肯定不是公司名
    const excludePhrases = /年会|礼品|礼盒|套装|套装全套|高档礼品|活动|促销|优惠|满减|抵扣|红包|代金券|券|套餐|批发|批发价|采购|跨境|出口|供货|商品|产品|茶具|餐具|文具|玩具|服装|箱包|家电|数码|饰品|食品|零食|百货|礼品|家居|家装|建材|五金|工具|机械|设备|原料|配件|零件|模型|模具|包装|物流|快递|运费|发货|售后|保修|维修|质保|服务|价格|报价|优惠|折扣|满减|红包|代金|礼品卡|储值|充值|会员|积分|抽奖|赠送|秒杀|团购|定制|订做|OEM|ODM|样品|样品费|起订|MOQ|交期|生产|加工|定制|打样/;

    function findName(text) {
      for (const p of companyPats) {
        const m = text.match(p);
        if (m && !excludePhrases.test(m[1])) return m[1];
      }
      for (const p of riskyPats) {
        const m = text.match(p);
        if (m && !excludePhrases.test(m[1]) && m[1].length >= 5) return m[1];
      }
      return '';
    }

    // 2. 优先查找页脚/供应商信息模块（精准区域）
    const footerSelectors = [
      '[class*="footer"]', '[id*="footer"]', '[class*="member-info"]',
      '[class*="shopinfo"]', '[class*="shop-info"]', '#module-memberInfo',
      '[class*="company-info"]', '[class*="supplier"]', '[data-spm="memberinfo"]',
      '[class*="bc-username"]', '[class*="username"]', '[class*="user-name"]'
    ];
    for (const sel of footerSelectors) {
      const el = document.querySelector(sel);
      if (el) {
        const txt = el.innerText || '';
        const name = findName(txt);
        if (name) { info.company_name = name; break; }
      }
    }

    // 3. 扫 shop 链接附近的文本（兄弟/父节点）
    if (!info.company_name && shopLink) {
      let node = shopLink;
      for (let i = 0; i < 4 && node; i++) {
        const txt = node.innerText || '';
        const name = findName(txt);
        if (name) { info.company_name = name; break; }
        node = node.parentElement;
      }
    }

    // 4. 兜底：整页逐行扫，但排除标题、描述、促销类行
    if (!info.company_name) {
      const allLines = (document.body.innerText || '').split('\n').map(l => l.trim());
      const candidates = allLines.filter(l => {
        if (l.length < 4 || l.length > 80) return false;
        if (excludePhrases.test(l)) return false;
        if (/价格|￥|¥|元|起批|起订|优惠|促销|活动|包邮|快递|发货|成交|评价|销量/.test(l)) return false;
        return /有限公司|公司|工厂|厂|商行|门市|经营部/.test(l);
      });
      if (candidates.length) {
        const best = candidates.find(l => /有限公司|工厂|商行|门市|经营部|加工厂|制造厂/.test(l)) || candidates[0];
        const name = findName(best);
        info.company_name = name || best.slice(0, 60);
      }
    }

    log('供应商信息:', info);
    return info;
  }

  /* ============================================================
   * UI：浮动按钮 + 数据预览面板
   * ========================================================== */

  GM_addStyle(`
    #mz1688-fab {
      position: fixed; right: 24px; bottom: 24px; z-index: 2147483647;
      min-width: 96px; height: 44px; padding: 0 16px; border-radius: 22px;
      background: linear-gradient(135deg, #ff7300 0%, #ff4d4f 100%);
      color: #fff; font-size: 13px; font-weight: bold;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 4px 16px rgba(255,77,79,.45);
      cursor: grab; user-select: none; transition: transform .15s ease, box-shadow .15s ease;
      border: none; font-family: -apple-system, "Microsoft YaHei", sans-serif;
      white-space: nowrap;
    }
    #mz1688-fab:hover { transform: scale(1.05); box-shadow: 0 6px 20px rgba(255,77,79,.55); }
    #mz1688-fab:active { cursor: grabbing; }
    #mz1688-fab.dragging { transition: none; transform: none; }
    #mz1688-fab.loading { opacity: .7; pointer-events: none; }

    #mz1688-panel {
      position: fixed; top: 0; right: 0; bottom: 0; z-index: 2147483646;
      width: 480px; max-width: 90vw; background: #fff;
      box-shadow: -4px 0 24px rgba(0,0,0,.15);
      display: flex; flex-direction: column;
      transform: translateX(100%); transition: transform .25s ease;
      font-family: -apple-system, "Microsoft YaHei", sans-serif;
    }
    #mz1688-panel.open { transform: translateX(0); }

    #mz1688-panel header {
      padding: 14px 18px; background: #1f1f1f; color: #fff;
      display: flex; align-items: center; justify-content: space-between;
      font-size: 14px; font-weight: bold;
    }
    #mz1688-panel header .close {
      cursor: pointer; font-size: 18px; opacity: .8;
    }
    #mz1688-panel header .close:hover { opacity: 1; }

    #mz1688-panel .actions {
      padding: 10px 14px; background: #fafafa; border-bottom: 1px solid #eee;
      display: flex; gap: 8px; flex-wrap: wrap;
    }
    #mz1688-panel .actions button {
      padding: 6px 14px; border: 1px solid #ddd; background: #fff;
      border-radius: 4px; cursor: pointer; font-size: 12px;
      color: #333; transition: all .15s;
    }
    #mz1688-panel .actions button:hover { background: #ff7300; color: #fff; border-color: #ff7300; }
    #mz1688-panel .actions button.primary { background: #ff7300; color: #fff; border-color: #ff7300; }
    #mz1688-panel .actions button.primary:hover { background: #ff4d4f; border-color: #ff4d4f; }

    #mz1688-panel pre {
      flex: 1; overflow: auto; padding: 12px 14px; margin: 0;
      font-family: "Cascadia Code", "Consolas", monospace;
      font-size: 11px; line-height: 1.5; color: #333;
      background: #fff; white-space: pre-wrap; word-break: break-all;
    }

    #mz1688-toast {
      position: fixed; top: 24px; left: 50%; transform: translateX(-50%);
      z-index: 2147483647; padding: 10px 24px;
      background: rgba(0,0,0,.85); color: #fff; border-radius: 4px;
      font-size: 13px; opacity: 0; transition: opacity .25s;
      pointer-events: none; font-family: -apple-system, "Microsoft YaHei", sans-serif;
    }
    #mz1688-toast.show { opacity: 1; }
    #mz1688-toast.error { background: rgba(255,77,79,.95); }
    #mz1688-toast.success { background: rgba(82,196,26,.95); }
  `);

  let lastPayload = null;

  function showToast(msg, type = '') {
    let toast = document.getElementById('mz1688-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'mz1688-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.className = 'show ' + type;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toast.className = '', 2200);
  }

  function showPanel(payload) {
    let panel = document.getElementById('mz1688-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'mz1688-panel';
      panel.innerHTML = `
        <header>
          <span>采集结果 — 1688 商品数据</span>
          <span class="close">×</span>
        </header>
        <div class="actions">
          <button class="primary" data-act="copy">复制 JSON</button>
          <button data-act="download">下载 JSON</button>
          <button data-act="copyimg">复制图片链接</button>
          <button data-act="log">打印到 Console</button>
        </div>
        <pre></pre>
      `;
      document.body.appendChild(panel);

      panel.querySelector('.close').onclick = () => panel.classList.remove('open');
      // 点击面板和采集按钮以外的区域时收起；不影响面板操作或下载触发的 click。
      document.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || !panel.classList.contains('open')) return;
        const fab = document.getElementById('mz1688-fab');
        if (panel.contains(event.target) || (fab && fab.contains(event.target))) return;
        panel.classList.remove('open');
      }, true);
      panel.querySelector('[data-act="copy"]').onclick = () => {
        if (!lastPayload) return;
        GM_setClipboard(JSON.stringify(lastPayload, null, 2), 'text');
        showToast('JSON 已复制到剪贴板', 'success');
      };
      panel.querySelector('[data-act="download"]').onclick = () => {
        if (!lastPayload) return;
        const goodsId = lastPayload.data.goods_id || '1688';
        const blob = new Blob([JSON.stringify(lastPayload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `1688_${goodsId}_${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast('JSON 文件已下载', 'success');
      };
      panel.querySelector('[data-act="copyimg"]').onclick = () => {
        if (!lastPayload) return;
        const imgs = lastPayload.data.images || [];
        if (!imgs.length) { showToast('未找到图片', 'error'); return; }
        GM_setClipboard(imgs.join('\n'), 'text');
        showToast(`已复制 ${imgs.length} 张图片链接`, 'success');
      };
      panel.querySelector('[data-act="log"]').onclick = () => {
        if (!lastPayload) return;
        console.log('【1688 采集结果】', lastPayload);
        showToast('已打印到 Console (F12 查看)', 'success');
      };
    }

    panel.querySelector('pre').textContent = JSON.stringify(payload, null, 2);
    panel.classList.add('open');
  }

  function createFab() {
    const fab = document.createElement('button');
    fab.id = 'mz1688-fab';
    fab.textContent = '1688采集';

    // 拖动逻辑：区分"点击"与"拖动"——移动超过 4px 视为拖动，不触发点击
    let dragging = false;
    let dragMoved = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;

    fab.addEventListener('mousedown', (e) => {
      // loading 状态下不响应拖动
      if (fab.classList.contains('loading')) return;
      // 左键才拖动
      if (e.button !== 0) return;
      dragging = true;
      dragMoved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = fab.getBoundingClientRect();
      startLeft = rect.left;
      startTop = rect.top;
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
        if (!dragMoved) {
          dragMoved = true;
          fab.classList.add('dragging');
          // 切换为 left/top 定位，脱离 right/bottom
          fab.style.right = 'auto';
          fab.style.bottom = 'auto';
          fab.style.left = startLeft + 'px';
          fab.style.top = startTop + 'px';
        }
        // 边界约束，防止拖出视口
        const w = fab.offsetWidth;
        const h = fab.offsetHeight;
        let newLeft = Math.max(0, Math.min(window.innerWidth - w, startLeft + dx));
        let newTop  = Math.max(0, Math.min(window.innerHeight - h, startTop + dy));
        fab.style.left = newLeft + 'px';
        fab.style.top  = newTop + 'px';
      }
    });

    document.addEventListener('mouseup', () => {
      if (dragging) {
        dragging = false;
        if (dragMoved) {
          fab.classList.remove('dragging');
        }
      }
    });

    fab.onclick = async () => {
      // 拖动过则不触发点击
      if (dragMoved) { dragMoved = false; return; }
      if (fab.classList.contains('loading')) return;
      fab.classList.add('loading');
      fab.textContent = '采集中...';
      try {
        // 等待关键 DOM（SKU/属性异步加载）或 window.runParams 就绪
        await waitForKeyDom();
        // 再等一帧让 UI 刷新
        await new Promise(r => setTimeout(r, 50));
        const payload = collectProduct();
        lastPayload = payload;
        showPanel(payload);
        showToast('采集成功', 'success');
      } catch (e) {
        console.error('[1688采集] 失败:', e);
        showToast('采集失败: ' + (e.message || e), 'error');
      } finally {
        fab.classList.remove('loading');
        fab.textContent = '1688采集';
      }
    };

    document.body.appendChild(fab);
  }

  /* ============================================================
   * 启动
   * ========================================================== */
  function start() {
    if (!/detail\.1688\.com\/offer/i.test(location.href)) return;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', createFab);
    } else {
      createFab();
    }
  }

  start();
})();
