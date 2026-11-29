# aitextcoach 一次性付费 · 交付说明

| 文件 | 作用 |
|---|---|
| `one-time-payment-spec.md` | 定价、费率、成本、流程、合规、验收与回滚 |
| `worker-paypal-one-time.js` | Worker 实现（Orders v2 一次性 + DeepSeek + D1 配额） |
| `paypal-one-time-frontend-snippet.js` | 前端 PayPal 按钮改造（替换订阅版） |
| `schema.sql` | D1 表：purchases / usage / refund_requests / click_log |
| `refund.html` | 退款申请页（5 个退款理由 + 选填说明） |
| `footer-refund-link.html` | 全站页脚退款链接片段 |
| `wrangler.toml.example` | 部署配置模板 |
| `tests/worker.test.mjs` | 离线回归测试（16 项，无网络无凭据无花费） |

## 本地验证（已通过）

```bash
node tests/worker.test.mjs
# 25 通过 / 0 失败
```

测试覆盖：config 返回 one_time、订单需合法邮箱、建单、capture 落库激活、重复 capture 幂等、
金额不符拒绝、未完成订单拒绝、免费风格锁、字符上限、每日次数上限、Pro 解锁、上游 503 透传、
stats 鉴权、webhook 坏签名拒绝、webhook 激活、退款事件失效；
以及退款全链路：理由枚举、非法理由、查无订单、14 天内自动退款并撤销 Pro、重复申请幂等、
人工审批需 token、超出窗口拒绝、PayPal 退款失败 502 且 Pro 保留。

## 部署前必须准备好的三样（缺一不可）

1. `wrangler login` 或 `CLOUDFLARE_API_TOKEN`
2. PayPal **live** app 的 client_id / secret + webhook id（当前是 sandbox）
3. DeepSeek 余额（否则 `/api/enhance` 依旧 503，收钱等于交付不了）

## 部署顺序

```bash
npx wrangler d1 execute aitextcoach-db --remote --file ./schema.sql
npx wrangler secret put DS_API_KEY          # 依次设置 5 个 secret
npx wrangler deploy
# 再用 sandbox 跑一遍端到端，最后把 PAYPAL_MODE 改 live 重新 deploy
```
