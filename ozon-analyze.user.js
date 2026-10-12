// ==UserScript==
// @name         ozon analyze
// @namespace    https://kuajing12345.com/
// @version      1.2.0
// @description  Ozon 透视眼：在 Ozon 卖家后台数据分析页面解锁 Premium Plus 数据（拦截 premium status 接口并伪造返回值，自动刷新表格）。
// @author       昆仑
// @match        https://seller.ozon.ru/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  // @grant none → 脚本直接运行在页面真实上下文，等同 bookmarklet
  // window 就是页面自己的 window，原型劫持无跨上下文问题

  function inject() {
    if (window.__ozon_persp_unlocked) {
      showToast('👁 Perspective Eye 已启用');
      return;
    }

    const toPath = (u) => {
      try {
        return new URL(String(u), location.origin).pathname.replace(/\/+$/, '') || '/';
      } catch {
        return String(u || '').split('?')[0].split('#')[0];
      }
    };

    const isP = (u, m) => {
      if (String(m || 'GET').toUpperCase() !== 'POST') return false;
      const p = toPath(u).toLowerCase();
      return (
        p === '/api/premium/status' ||
        p.endsWith('/get-seller-premium-status') ||
        p.endsWith('/seller-analytics/premium/status')
      );
    };

    const fake = (u) =>
      toPath(u).toLowerCase().endsWith('/seller-analytics/premium/status')
        ? { premiumContentAvailable: true, current: 'PREMIUM_PLUS' }
        : {
            result: {
              status: 'offer_good',
              penalty_score_exceeded: false,
              will_exit_premium: false,
              is_premium: true,
              is_offer: false,
              grace_period_available: false,
              grace_period_end_at: null,
              subscription: {
                current: 'PREMIUM_PLUS',
                next: 'NONE',
                available: ['PREMIUM_LITE', 'PREMIUM', 'PREMIUM_PLUS', 'PREMIUM_PRO'],
                is_change_cancellable: false,
                blockers: [],
                period_start: null,
                until: null,
              },
              grace_periods: [
                { subscription: 'PREMIUM_LITE', available: false, end_at: null },
                { subscription: 'PREMIUM', available: true, end_at: null },
                { subscription: 'PREMIUM_PLUS', available: false, end_at: null },
                { subscription: 'PREMIUM_PRO', available: false, end_at: null },
              ],
              rko_gifts: [],
              bad_indicators: false,
            },
          };

    const oO = XMLHttpRequest.prototype.open;
    const oS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) {
      this.__u = u;
      this.__m = m;
      return oO.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const u = this.__u || this.__url || '';
      if (isP(u, this.__m)) {
        const txt = JSON.stringify(fake(u));
        const p = {
          responseText: txt,
          response: this.responseType === 'json' ? fake(u) : txt,
          status: 200,
          statusText: 'OK',
          readyState: 4,
        };
        Object.keys(p).forEach((k) => {
          try {
            Object.defineProperty(this, k, {
              configurable: true,
              enumerable: true,
              get: () => p[k],
            });
          } catch {
            try {
              Object.defineProperty(this, k, { configurable: true, value: p[k] });
            } catch {}
          }
        });
        this.getResponseHeader = (h) =>
          String(h).toLowerCase() === 'content-type' ? 'application/json' : null;
        this.getAllResponseHeaders = () => 'content-type: application/json\r\n';
        setTimeout(() => {
          try { this.onreadystatechange && this.onreadystatechange.call(this); } catch {}
          try { this.onload && this.onload.call(this); } catch {}
          try {
            this.dispatchEvent(new Event('readystatechange'));
            this.dispatchEvent(new Event('load'));
            this.dispatchEvent(new Event('loadend'));
          } catch {}
        }, 0);
        return;
      }
      return oS.apply(this, arguments);
    };

    const oF = window.fetch;
    window.fetch = function (i, s) {
      const u = i instanceof Request ? i.url : i;
      const m = (s && s.method) || (i instanceof Request ? i.method : 'GET');
      if (isP(u, m)) {
        return Promise.resolve(
          new Response(JSON.stringify(fake(u)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return oF.apply(this, arguments);
    };

    const getStore = () => {
      const el = document.querySelector('#app');
      if (!el) return null;
      if (el.__vue__ && el.__vue__.$store) return el.__vue__.$store;
      const a = el.__vue_app__;
      if (a && a.config && a.config.globalProperties && a.config.globalProperties.$store) {
        return a.config.globalProperties.$store;
      }
      try {
        const i = a && a._instance && a._instance.proxy;
        if (i && i.$store) return i.$store;
      } catch {}
      return null;
    };

    const FLAGS = {
      isPremiumSeller: true,
      isPremiumLiteSeller: true,
      isPremiumPlusSeller: true,
      isAnalyticsPremiumSeller: true,
      isAnalyticsPlusSeller: true,
    };

    const patch = () => {
      const s = getStore();
      const pr = s && s.state && s.state.analytics && s.state.analytics.premium;
      if (!pr) return false;
      Object.keys(FLAGS).forEach((k) => {
        try { pr[k] = FLAGS[k]; } catch {}
      });
      try { pr.subscription = 'PREMIUM_PLUS'; } catch {}
      return true;
    };

    const refetch = () => {
      const s = getStore();
      if (!s) return;
      try {
        const p = s.dispatch('analytics/graphs/graphsV3/fetchTable');
        if (p && p.catch) p.catch(() => {});
      } catch (e) { console.warn(e); }
    };

    const tick = (n) => {
      if (n > 60) return;
      if (patch() && document.querySelector('table tbody tr')) {
        refetch();
        return;
      }
      setTimeout(() => tick(n + 1), 400);
    };

    tick(0);
    window.__ozon_persp_unlocked = true;
    showToast('👁 Perspective Eye ON · table refreshing as Premium Plus');
  }

  function showToast(msg) {
    const show = () => {
      const t = document.createElement('div');
      t.textContent = msg;
      t.style.cssText =
        'position:fixed;top:24px;left:50%;transform:translateX(-50%);background:#1677FF;color:#fff;padding:10px 18px;border-radius:6px;font:13px Arial;box-shadow:0 4px 12px rgba(0,0,0,.2);z-index:9999999';
      (document.body || document.documentElement).appendChild(t);
      setTimeout(() => t.remove(), 3500);
    };
    if (document.body) show();
    else setTimeout(show, 200);
  }

  inject();
})();
