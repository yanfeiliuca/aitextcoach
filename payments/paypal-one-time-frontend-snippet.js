// aitextcoach · 前端一次性付费片段（替换现有订阅版 PayPal 逻辑）
// 假设页面已有：EMAIL input (#email)、按钮容器 (#paypal-button-container)、
//              错误提示 (#payPalError)、成功提示 (#payPalSuccess)
// 与现有实现的差别：intent=CAPTURE（一次性），不是 vault/subscription

const API_BASE = 'https://api.aitextcoach.com';

let appConfig = { price: '9.90', currency: 'USD' };
let isPro = false;

async function loadConfig() {
  const res = await fetch(API_BASE + '/api/config');
  appConfig = await res.json();          // { paypalClientId, paypalMode, price, currency, billing }
  loadPayPalSDK(appConfig.paypalClientId, appConfig.currency);
}

function loadPayPalSDK(clientId, currency) {
  if (window.paypal) return renderPayPalButton();
  const s = document.createElement('script');
  // 一次性收款：只要 currency，不需要 vault / intent=subscription
  s.src = `https://www.paypal.com/sdk/js?client-id=${clientId}&currency=${currency}&components=buttons`;
  s.onload = () => renderPayPalButton();
  s.onerror = () => showError('PayPal 加载失败，请刷新重试');
  document.head.appendChild(s);
}

function currentEmail() {
  return (document.getElementById('email')?.value || '').trim().toLowerCase();
}

function renderPayPalButton() {
  const box = document.getElementById('paypal-button-container');
  if (!box || box.dataset.rendered === '1') return;
  box.dataset.rendered = '1';

  window.paypal.Buttons({
    style: { shape: 'rect', color: 'gold', layout: 'vertical', label: 'paypal' },

    // 1) 建单：服务端定价，前端不传金额
    createOrder: async () => {
      const email = currentEmail();
      if (!email) { showError('请先填写邮箱，付费后会绑定到该邮箱'); throw new Error('email required'); }
      const res = await fetch(API_BASE + '/api/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'order failed');
      return data.id;
    },

    // 2) 捕获：服务端校验金额与状态后落库
    onApprove: async (data) => {
      const res = await fetch(API_BASE + '/api/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: data.orderID, email: currentEmail() }),
      });
      const out = await res.json();
      if (!res.ok || !out.pro) { showError(out.error || '支付未完成'); return; }

      isPro = true;
      applyProUI();
      document.getElementById('payPalSuccess')?.classList.remove('hidden');
      setTimeout(() => document.getElementById('paypalModal')?.classList.add('hidden'), 1500);
    },

    onError: (err) => showError(String(err?.message || err)),
  }).render('#paypal-button-container');
}

function applyProUI() {
  document.querySelectorAll('[data-pro-locked]').forEach((el) => {
    el.classList.remove('opacity-50', 'pointer-events-none');
    el.querySelector('.lock-badge')?.remove();
  });
  const badge = document.getElementById('proBadge');
  if (badge) badge.classList.remove('hidden');
}

function showError(msg) {
  const el = document.getElementById('payPalError');
  if (el) { el.textContent = msg; el.classList.remove('hidden'); }
}

// 页面加载后：查配置 + 若本地记住邮箱则查 Pro 状态（不记住则每次输邮箱）
loadConfig();
