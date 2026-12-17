// ==UserScript==
// @name         WB 商品详情与评论采集器
// @namespace    aspiration/wb-product-review-collector
// @version      2.0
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
  const reviewBody = '.feedback__content, .feedback__text, .feedback__text-wrap, [itemprop="reviewBody"]';
  const gallery = '.product-page__gallery img, .product-page__slider img, .swiper-product-photo img, [itemprop="image"]';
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
    const title = first(document, '.product-page__title, h1[itemprop="name"], main h1');
    const pageId = first(document, '#productNmId, [itemprop="sku"]');
    if (!title || (pageId && /^\d+$/.test(pageId) && pageId !== id)) return null;
    const attributes = Object.create(null);
    for (const row of document.querySelectorAll('.product-params__row, .product-params tr, .product-page__params tr')) {
      const name = first(row, '.product-params__cell-decor, .product-params__name, th');
      const value = first(row, '.product-params__value, td:last-child');
      if (name && value && name !== value) attributes[name] = value;
    }
    const photos = images(document, gallery);
    const cover = mediaUrl(first(document, 'meta[property="og:image"]'));
    return {
      nm_id: id,
      title,
      brand: first(document, '.product-page__header a[href*="/brands/"], .product-page__brand, [itemprop="brand"]'),
      seller: first(document, '.seller-info__name, .seller-info__title, .product-seller__name'),
      price_text: first(document, '.price-block__final-price, .red-price, [itemprop="price"]'),
      old_price_text: first(document, '.price-block__old-price'),
      rating_text: first(document, '.product-review__rating, [itemprop="ratingValue"]'),
      review_count_text: first(document, '.product-review__count-review, [itemprop="reviewCount"]'),
      description: first(document, '.product-page__description, .option__text, [itemprop="description"]'),
      attributes,
      images: photos.length ? photos : [cover].filter(Boolean),
    };
  }

  function collectReviews() {
    const cards = [...document.querySelectorAll(reviewCards)];
    return cards.filter(card => !card.querySelector(reviewCards)).map(card => {
      const body = card.querySelector(reviewBody);
      const content = text(body);
      const comment = first(card, '[itemprop="reviewBody"], .feedback__text') || content;
      const star = card.querySelector('.feedback__rating, .feedback__stars, [class*="star"]');
      const stars = star?.className?.toString().match(/(?:star|rating)(?:s)?[-_]+([1-5])\b/i)?.[1];
      const rating = first(card, '[itemprop="ratingValue"], [data-rating] meta') ||
        star?.getAttribute('data-rating') || stars || star?.getAttribute('aria-label') || null;
      const photos = images(card, '.feedback__photos img, .feedback__photo img, .feedback__media img');
      if (!content && !rating && !photos.length) return null;
      return {
        id: card.getAttribute('data-feedback-id') || card.getAttribute('data-review-id') || null,
        author: first(card, '.feedback__name, .feedback__author, [itemprop="author"]'),
        date: first(card, 'time, .feedback__date, [itemprop="datePublished"]'),
        rating,
        comment,
        content: content || null,
        seller_reply: first(card, '.feedback__answer-text, .feedback__answer, .feedback__reply'),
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
    const product = currentProduct || previous?.product;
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
    status.textContent = productStatus + '累计 ' + reviews.size + ' 条评论。展开或加载更多后可继续采集。';
    return result;
  }

  GM_addStyle(`
    #aspiration-wb-collector { position:fixed; right:20px; bottom:24px; z-index:2147483647;
      max-width:310px; padding:12px; border:1px solid #e3d9eb; border-radius:12px;
      background:#fff; color:#251732; font:14px/1.5 system-ui,sans-serif; box-shadow:0 4px 20px #25173225; }
    #aspiration-wb-collector button { margin:4px 6px 4px 0; padding:6px 9px; cursor:pointer;
      border:0; border-radius:6px; background:#7628a1; color:white; font:inherit; }
    #aspiration-wb-collector p { margin:4px 0 0; }
  `);

  const panel = document.createElement('details');
  panel.id = 'aspiration-wb-collector';
  const summary = document.createElement('summary');
  summary.textContent = 'WB 商品与评论采集';
  panel.append(summary);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = '先在详情页采集，再在同一标签页打开评论并采集。';

  function addButton(label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => {
      try {
        action(capture());
      } catch (error) {
        status.textContent = error.message;
      }
    });
    panel.append(button);
  }

  addButton('采集当前页', () => {});
  addButton('复制 JSON', result => {
    GM_setClipboard(JSON.stringify(result, null, 2), 'text');
    status.textContent += ' JSON 已复制。';
  });
  addButton('下载 JSON', result => {
    const blob = new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' });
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
  panel.append(status);
  document.body.append(panel);

  // WB 在同一文档内切换路由时，面板仍随当前地址更新。
  let activePath = location.pathname;
  setInterval(() => {
    if (activePath === location.pathname) return;
    activePath = location.pathname;
    panel.hidden = !productRoute.test(activePath);
    panel.open = false;
  }, 400);
  panel.hidden = !productRoute.test(location.pathname);
})();
