# aitextcoach.com · 一次性付费打通方案（练手站）

- 建立：2026-11-29 CST
- 目标：把订阅制（PayPal Subscription $0.99/月，且仍 sandbox）改成**一次性付费**，并让付费真的能走通
- 状态：方案 + 代码已就绪；**执行被 3 项外部凭据阻塞**（见 §7）

## 1. 定价与真实成本（先把账算清）

PayPal 美国商户费率（官方费率页，2026-11 版）：
- PayPal Checkout：**3.49% + $0.49**
- 标准信用卡：2.99% + $0.49
- 国际卡附加 **+1.5%**

净收测算（按 3.49% + $0.49）：

| 售价 | PayPal 费 | 净收 | 备注 |
|---|---|---|---|
| $0.99 | $0.52 | **$0.47** | 现有月订阅价；一次性收 $0.99 会被手续费吃掉一半，且显得不可信 |
| $4.90 | $0.66 | $4.24 | 低门槛测试档 |
| **$9.90** | $0.84 | **$9.07** | **推荐主档** |
| $19.00 | $1.15 | $17.85 | 高价值档（含更高额度） |

DeepSeek 成本上限（官方定价页，deepseek-flash，峰时最高价）：
- 输入 cache miss $0.30 / 1M，输出 $1.20 / 1M
- 单次请求估算：约 1,550 输入 token + 1,300 输出 token ≈ **$0.002 / 次**
- Pro 5000 字符/天 × 365 天 ≈ **$0.73 / 年 / 用户**（极端满额使用）

结论：**$9.90 一次性 + 5000 字符/天** 在最坏情况下也要 12 年以上才亏 —— 一次性付费在成本上完全可行。
$0.99 一次性反而不可行（费率占比 53%）。

**推荐定价结构**

| 档位 | 价格 | 权益 |
|---|---|---|
| Free | $0 | 500 字符/次 · 每日 1 次 · 2 种风格（Casual / Concise） |
| Pro（一次性） | **$9.90** | 5,000 字符/次 · 每日 20 次 · 全部 5 种风格 · 无账号密码，凭邮箱识别 |

## 2. 付费流程设计（PayPal Orders v2，一次性）

```
用户点 Buy → 输邮箱 → POST /api/order {email}
  → Worker 建单（intent=CAPTURE, amount=9.90 USD, custom_id=email）
  → 返回 order id → 前端 paypal.Buttons({createOrder, onApprove})
用户 PayPal 授权 → onApprove → POST /api/capture {orderId, email}
  → Worker capture 订单 → 校验 status=COMPLETED 且金额=9.90
  → 写入 D1 purchases(email, order_id, amount, captured_at) → 返回 pro=true
```

关键设计点（与现在的订阅版不同）：
1. **不再用 vault/subscription**，`intent=CAPTURE`；
2. **服务端校验金额与状态**，不信任前端传的 pro 标记（现有实现靠前端 `isPro`，可被绕过）；
3. **幂等**：`order_id` 唯一索引，重复 capture 直接返回已激活；
4. **webhook 兜底** `PAYMENT.CAPTURE.COMPLETED`：用户关页面也能激活；
5. **退款路径**：PayPal 后台退款后，人工/定时把 D1 记录标记 `refunded`，Pro 失效。

## 3. 需要改动的文件（两处）

- 前端（CF Pages 静态页）：替换 PayPal 订阅按钮为一次性按钮；价格卡文案改 Pro $9.90 one-time。
  → 见 `paypal-one-time-frontend-snippet.js`
- 后端（CF Worker）：新增 `/api/order`、`/api/capture`、`/api/webhook/paypal`，改 `/api/check-pro` 读 D1。
  → 见 `worker-paypal-one-time.js`

## 4. 合规与风险（上线前必须处理）

- **P0 功能**：`/api/enhance` 当前 503（DeepSeek 402）。**卖一个用不了的产品 = 退款与纠纷**，必须先修。
- **P1 文案**：现有页面有 "AI Humanizer That Passes Turnitin" 这类规避检测的主张。改为付费产品后，
  这属于 PayPal AUP 与学术诚信的高风险表述，建议改为"改写机械感 / 提升自然度"，去掉"通过检测"承诺。
- **P1 消费者法**：不要写 "Lifetime" 绝对承诺。建议措辞 `one-time payment · access while the service is
  available`，并写明 14 天退款政策。
- **P2**：`/api/stats` 目前公开无鉴权，暴露调用量与预算上限，需加 token。

## 5. 验收标准（GO 前必须全绿）

- [ ] sandbox 端到端：建单 → 授权 → capture → D1 有记录 → 刷新页面 Pro 生效
- [ ] 重复 capture 同一 order 不重复激活
- [ ] 伪造 orderId 返回 400，不激活
- [ ] 金额不符（≠9.90）拒绝激活
- [ ] webhook 签名校验通过，伪造请求被拒
- [ ] live 模式小额自购 1 单，确认能收钱且到账（真实扣费，需 Owner 授权）
- [ ] 退款后 Pro 失效

## 6. 回滚

- Cloudflare 保留上一版 Worker/Pages 部署，出问题 `wrangler rollback` 一键回退
- D1 只增不删：purchases 表独立，回滚不影响
- 前端：静态页有版本备份，可直接回传旧版

## 7. 阻塞项（需要你操作，不要在聊天里贴值）

1. **Cloudflare API Token**（含 Workers + Pages + D1 编辑权限）→ 写入服务器 .env 或 `wrangler login`
2. **PayPal Live app 的 client_id / secret**（当前是 sandbox）；同时确认收款账户能收 USD
3. **DeepSeek 余额**（当前 402 不足）→ 否则产品交付不了
4. **源码位置**（可选）：原始 `aitextcoach-cf` 目录若在你 Mac 上，给我路径我直接在原件上改；
   拿不到就按本方案重建 Worker（我这边可从线上页面还原前端）

---

## 8. 退款环节（已实现，可直接用于实验）

### 8.1 入口
- 全站页脚加 `Refund request` → `/refund`（片段见 `footer-refund-link.html`，10 个页面都要加）
- 定价卡下方可选一行：`14-day refund policy · one-time payment, no subscription`

### 8.2 退款页（`refund.html`）
字段：下单邮箱（必填）、PayPal order ID（选填）、**5 个退款理由单选**、补充说明（选填，≤500 字符）。
提交 → `POST /api/refund-request` → 页面直接显示结果（已退款 / 已受理 / 超出窗口 / 查无订单）。

### 8.3 五个退款理由（code / 英文文案 / 中文含义）

| code | 英文（客户看到） | 中文含义 |
|---|---|---|
| `not_better` | The rewritten text was not better than my original | 改写结果没比原文好 |
| `used_once` | I only needed it for a single task | 只用到一次，不需要长期 |
| `free_enough` | The free plan turned out to be enough for me | 免费额度已经够用 |
| `not_working` | Something did not work (errors, wrong style, or limits) | 功能有问题（报错/风格不对/额度限制） |
| `changed_mind` | I bought by mistake or changed my mind | 误购或改变主意 |

设计说明：五条覆盖「价值不符 / 使用频率 / 免费替代 / 产品缺陷 / 非理性购买」五类真实退款动因，
措辞中性不诱导，既降低争议成本，也让退款数据可用于后续判断"产品到底哪里不成立"。

### 8.4 退款执行策略（可切换）
- `AUTO_REFUND=true`（默认）：**14 天内提交即自动退款**，调 PayPal
  `POST /v2/payments/captures/{capture_id}/refund`，成功后 `purchases.status='refunded'`、Pro 立即失效。
- `AUTO_REFUND=false`：只登记 `requested`，你人工审批 `POST /api/refund/approve`（需 `STATS_TOKEN`）。
- 超出 `REFUND_DAYS`：拒绝自动退款，落库 `rejected`，页面提示邮件联系。

### 8.5 幂等与安全
- 同一 `order_id` 重复提交只退一次；
- 退款按 `capture_id` 发起，金额取库内实际成交额，前端无法指定金额；
- 退款失败落 `failed`，**不撤销 Pro**（避免"退了钱的没退款"）；
- PayPal 退款接口带 `PayPal-Request-Id`，防重复扣款。

### 8.6 验收（已用离线测试覆盖）
25 项测试全绿，含：理由枚举、非法理由、查无订单、自动退款并撤销 Pro、重复申请幂等、
人工审批需 token、超窗拒绝、PayPal 退款失败 502 且 Pro 保留。

