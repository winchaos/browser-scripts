// ==UserScript==
// @name         WB 商品详情与评论采集器
// @namespace    aspiration/wb-product-review-collector
// @version      2.2
// @updateURL    https://raw.githubusercontent.com/winchaos/browser-scripts/main/wb-product-review-collector.user.js
// @downloadURL  https://raw.githubusercontent.com/winchaos/browser-scripts/main/wb-product-review-collector.user.js
// @description  采集 Wildberries 商品页与评论页内容，可复制或下载 JSON
// @match        https://www.wildberries.ru/catalog/*
// @match        https://wildberries.ru/catalog/*
// @run-at       document-idle
// @grant        GM_setClipboard
// @grant        GM_addStyle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const productRoute = /^\/catalog\/(\d+)\/(detail\.aspx|feedbacks(?:\.aspx)?)(?:\/|$)/;
  const reviewCards = '.feedbacks__item, .feedback, [data-testid="review-card"], [itemprop="review"]';
  const reviewBody = '[itemprop="reviewBody"], .feedback__content, .feedback__text, .feedback__text-wrap';
  const gallery = 'img[alt^="Product image"], .product-page__gallery img, .product-page__slider img, .swiper-product-photo img, [itemprop="image"]';
  const text = node => (node?.innerText ?? node?.textContent ?? '').replace(/\s+/g, ' ').trim();

  function first(root, selectors) {
    for (const selector of selectors.split(',')) {
      const node = root.querySelector(selector.trim());
      const value = node?.getAttribute('content') || node?.getAttribute('datetime') || text(node);
      if (value) return value;
    }
    return null;
  }

  function mediaUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, location.href);
      return /^https?:$/.test(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  function images(root, selector) {
    return [...new Set([...root.querySelectorAll(selector)]
      .map(node => mediaUrl(node.getAttribute('data-src') || node.currentSrc || node.src || node.getAttribute('content')))
      .filter(Boolean))];
  }

  function productData(id) {
    const title = first(document, 'h2[class*="productTitle--"], .product-page__title, h1[itemprop="name"], main h1');
    const pageId = first(document, '#productNmId, [itemprop="sku"]');
    if (!title || (pageId && /^\d+$/.test(pageId) && pageId !== id)) return null;
    const attributes = Object.create(null);
    for (const key of document.querySelectorAll('th[class*="cellKey--"], .product-params__row th, .product-params tr th, .product-page__params tr th')) {
      const name = text(key);
      const value = first(key.parentElement, 'td[class*="cellValue--"], .product-params__value, td:last-child');
      if (name && value && name !== value) attributes[name] = value;
    }
    const photos = images(document, gallery);
    const cover = mediaUrl(first(document, 'meta[property="og:image"]'));
    const feedback = document.querySelector('a[href^="/catalog/' + id + '/feedbacks"]');
    const seller = document.querySelector('a[href^="/seller/"]');
    return {
      nm_id: id,
      title,
      brand: first(document, 'a[class*="brandBadgeWrapper--"], .product-page__header a[href*="/brands/"], .product-page__brand, [itemprop="brand"]'),
      seller: first(document, '[class*="sellerAndBrandItemName--"], .seller-info__name, .seller-info__title, .product-seller__name'),
      seller_url: mediaUrl(seller?.href),
      price_text: first(document, '[class*="priceBlockFinalPrice--"], .price-block__final-price, .red-price, [itemprop="price"]'),
      old_price_text: first(document, '[class*="priceBlockOldPrice--"], .price-block__old-price'),
      rating_text: first(feedback || document, '[class*="ratingValue--"], .product-review__rating, [itemprop="ratingValue"]'),
      rating_count_text: feedback && first(feedback, '[class*="reviewsRating--"] > :last-child'),
      feedback_url: mediaUrl(feedback?.href),
      review_count_text: first(document, '.product-review__count-review, [itemprop="reviewCount"]'),
      description: first(document, '[class*="mdDescriptionText--"], .product-page__description, .option__text, [itemprop="description"]'),
      attributes,
      images: photos.length ? photos : [cover].filter(Boolean),
    };
  }

  function collectReviews() {
    const cards = [...document.querySelectorAll(reviewCards)];
    return cards.filter(card => !card.querySelector(reviewCards)).map(card => {
      const body = card.querySelector('[itemprop="reviewBody"]') || card.querySelector(reviewBody);
      const content = text(body);
      const comment = first(card, '[itemprop="reviewBody"], .feedback__text') || content;
      const star = card.querySelector('[aria-label^="Оценка"]') ||
        card.querySelector('.feedback__rating, .feedback__stars, [class*="star"]');
      const stars = star?.className?.toString().match(/(?:star|rating)(?:s)?[-_]+([1-5])\b/i)?.[1];
      const ariaRating = star?.getAttribute('aria-label');
      const rating = first(card, '[itemprop="ratingValue"], [data-rating] meta') ||
        star?.getAttribute('data-rating') || stars || ariaRating?.match(/Оценка\s+([1-5])/i)?.[1] || ariaRating || null;
      const author = first(card, '[itemprop="author"], .feedback__name, .feedback__author');
      const nameAndDate = first(card, '[class*="nameRow--"]');
      const photos = images(card, '.feedback__photos img, .feedback__photo img, .feedback__media img');
      if (!content && !rating && !photos.length) return null;
      return {
        id: card.getAttribute('data-feedback-id') || card.getAttribute('data-review-id') || null,
        author,
        date: first(card, 'time, .feedback__date, [itemprop="datePublished"]') ||
          (author && nameAndDate?.startsWith(author) ? nameAndDate.slice(author.length).trim() || null : null),
        rating,
        comment,
        content: content || null,
        seller_reply: first(card, '[class*="replySection--"] [class*="textItem--"], .feedback__answer-text, .feedback__answer, .feedback__reply'),
        images: photos,
      };
    }).filter(Boolean);
  }

  function reviewKey(review) {
    return review.id || JSON.stringify([review.author, review.date, review.rating, review.content, review.images]);
  }

  const captures = new Map();
  function readCapture(id) {
    if (captures.has(id)) return captures.get(id);
    try {
      return JSON.parse(sessionStorage.getItem('aspiration-wb-capture:' + id));
    } catch {
      return null;
    }
  }

  function capture() {
    const route = location.pathname.match(productRoute);
    if (!route) throw new Error('请打开 WB 商品详情页或评论页');
    const [, id, page] = route;
    const previous = readCapture(id);
    const currentProduct = page === 'detail.aspx' ? productData(id) : null;
    const savedProduct = previous?.product;
    const product = currentProduct ? {
      ...currentProduct,
      description: currentProduct.description || savedProduct?.description || null,
      attributes: { ...savedProduct?.attributes, ...currentProduct.attributes },
    } : savedProduct;
    const visibleReviews = collectReviews();
    if (!product && !visibleReviews.length) throw new Error('页面尚未读到商品或评论，请等页面加载后重试');

    const reviews = new Map((previous?.reviews || []).map(review => [reviewKey(review), review]));
    for (const review of visibleReviews) reviews.set(reviewKey(review), review);
    const result = {
      platform: 'wildberries',
      nm_id: id,
      product_url: new URL('/catalog/' + id + '/detail.aspx', location.origin).href,
      collected_at: new Date().toISOString(),
      product: product || null,
      review_scope: 'rendered_on_captured_pages',
      review_count_captured: reviews.size,
      reviews: [...reviews.values()],
    };
    captures.set(id, result);
    try {
      sessionStorage.setItem('aspiration-wb-capture:' + id, JSON.stringify(result));
    } catch {
      status.textContent = '浏览器暂存不可用，请先导出再离开当前页面。';
      return result;
    }
    const productStatus = product ? '已保存商品详情。' : '尚未采集商品详情。';
    status.textContent = productStatus + '累计 ' + reviews.size + ' 条评论。';
    if (currentProduct && !product.description && document.querySelector('[class*="moreAboutButton--"]')) {
      status.textContent += '展开「о товаре」后再次采集可补齐详情。';
    } else if (page !== 'detail.aspx' && !visibleReviews.length) {
      status.textContent += '当前页未读到评论，请等待加载或刷新后重试。';
    }
    return result;
  }

  GM_addStyle(`
    #wb-capture-fab, #aspiration-wb-collector { font: 14px/1.5 Inter, system-ui, sans-serif; }
    #wb-capture-fab[hidden], #aspiration-wb-collector[hidden] { display: none !important; }
    #wb-capture-fab { position: fixed; right: 24px; bottom: 24px; z-index: 2147483647;
      border: 0; border-radius: 999px; padding: 11px 18px; font-weight: 700; color: white;
      background: linear-gradient(125deg, #8724bb, #67129c); box-shadow: 0 5px 18px #64109c55;
      cursor: grab; touch-action: none; user-select: none; }
    #wb-capture-fab.dragging { cursor: grabbing; }
    #aspiration-wb-collector { position: fixed; z-index: 2147483646;
      right: 24px; bottom: 80px; width: min(680px, calc(100vw - 48px));
      max-height: calc(100dvh - 100px); display: flex; flex-direction: column;
      border: 1px solid #e7daef; border-radius: 16px; overflow: hidden;
      color: #291638; background: #fff; box-shadow: 0 16px 54px #32114538; }
    #aspiration-wb-collector header { display: flex; align-items: center; justify-content: space-between;
      padding: 12px 16px; background: linear-gradient(105deg, #781dab, #951bc4); color: white; font-weight: 700; }
    #aspiration-wb-collector .actions { display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 16px 0; }
    #aspiration-wb-collector button { border: 1px solid #e5d5ee; border-radius: 8px; padding: 6px 11px;
      background: #fff; color: #63238a; font: inherit; cursor: pointer; }
    #aspiration-wb-collector button:hover { background: #f7effc; }
    #aspiration-wb-collector button.primary { background: #7720aa; border-color: #7720aa; color: white; }
    #aspiration-wb-collector button.primary:hover { background: #64198f; }
    #aspiration-wb-collector button.close { padding: 0 8px; border-color: transparent;
      background: transparent; color: white; font-size: 22px; line-height: 1.2; }
    #aspiration-wb-collector button.close:hover { background: #ffffff26; }
    #aspiration-wb-collector p { margin: 8px 16px; color: #64506f; }
    #aspiration-wb-collector pre { margin: 0 16px 16px; padding: 12px; min-height: 0; overflow: auto;
      max-height: 55dvh; border-radius: 9px; background: #201b28; color: #f1e8ff;
      white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 monospace; }
    @media (max-width: 480px) {
      #aspiration-wb-collector { right: 12px; width: calc(100vw - 24px); }
    }
  `);

  const fab = document.createElement('button');
  fab.id = 'wb-capture-fab';
  fab.type = 'button';
  fab.textContent = 'WB 采集';
  fab.setAttribute('aria-controls', 'aspiration-wb-collector');
  fab.setAttribute('aria-expanded', 'false');

  const panel = document.createElement('section');
  panel.id = 'aspiration-wb-collector';
  panel.setAttribute('aria-label', 'WB 商品与评论采集结果');
  panel.hidden = true;
  panel.innerHTML = `
    <header><span>采集结果 · WB 商品与评论</span>
      <button type="button" class="close" aria-label="收起面板">×</button>
    </header>
    <div class="actions"></div>
    <p role="status"></p>
    <pre hidden></pre>
  `;
  const actions = panel.querySelector('.actions');
  const status = panel.querySelector('[role="status"]');
  const preview = panel.querySelector('pre');

  function setPanel(open) {
    panel.hidden = !open;
    fab.setAttribute('aria-expanded', String(open));
  }

  function runCapture(action) {
    preview.hidden = true;
    try {
      const result = capture();
      preview.textContent = JSON.stringify(result, null, 2);
      preview.hidden = false;
      action?.(result);
    } catch (error) {
      status.textContent = error.message;
    }
  }

  function addButton(label, action, primary = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.classList.toggle('primary', primary);
    button.addEventListener('click', () => runCapture(action));
    actions.append(button);
  }

  addButton('采集当前页');
  addButton('复制 JSON', () => {
    GM_setClipboard(preview.textContent, 'text');
    status.textContent += ' JSON 已复制。';
  }, true);
  addButton('复制图片链接', result => {
    const links = result.product?.images || [];
    if (!links.length) {
      status.textContent += ' 暂无商品图片。';
      return;
    }
    GM_setClipboard(links.join('\n'), 'text');
    status.textContent += ' 已复制 ' + links.length + ' 个图片链接。';
  });
  addButton('下载 JSON', result => {
    const blob = new Blob([preview.textContent], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'wb-' + result.nm_id + '.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status.textContent += ' 已发起下载。';
  });

  panel.querySelector('.close').addEventListener('click', () => {
    setPanel(false);
    fab.focus();
  });
  document.addEventListener('pointerdown', event => {
    if (event.button === 0 && !panel.hidden && !panel.contains(event.target) && !fab.contains(event.target)) {
      setPanel(false);
    }
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) {
      setPanel(false);
      fab.focus();
    }
  });

  let drag;
  let suppressClick = false;
  function positionButton(left, top) {
    fab.style.left = Math.max(0, Math.min(innerWidth - fab.offsetWidth, left)) + 'px';
    fab.style.top = Math.max(0, Math.min(innerHeight - fab.offsetHeight, top)) + 'px';
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
  }

  fab.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    const { left, top } = fab.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left, top, moved: false };
    suppressClick = false;
    fab.setPointerCapture(event.pointerId);
  });
  fab.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    fab.classList.add('dragging');
    positionButton(drag.left + dx, drag.top + dy);
  });
  function finishDrag(event) {
    if (drag?.id !== event.pointerId) return;
    suppressClick = drag.moved;
    drag = null;
    fab.classList.remove('dragging');
  }
  fab.addEventListener('pointerup', finishDrag);
  fab.addEventListener('lostpointercapture', finishDrag);
  window.addEventListener('resize', () => {
    if (fab.hidden || !fab.style.left) return;
    positionButton(parseFloat(fab.style.left), parseFloat(fab.style.top));
  });
  fab.addEventListener('click', event => {
    if (suppressClick && event.detail > 0) {
      suppressClick = false;
      return;
    }
    const open = panel.hidden;
    setPanel(open);
    if (open) runCapture();
  });

  document.body.append(fab, panel);
  let activePath = '';
  function syncRoute() {
    if (activePath === location.pathname) return;
    activePath = location.pathname;
    fab.hidden = !productRoute.test(activePath);
    if (!fab.hidden && fab.style.left) {
      positionButton(parseFloat(fab.style.left), parseFloat(fab.style.top));
    }
    setPanel(false);
  }
  syncRoute();
  setInterval(syncRoute, 400);
})();
