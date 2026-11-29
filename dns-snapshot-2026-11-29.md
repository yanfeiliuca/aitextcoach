# aitextcoach.com · 邮件/DNS 现状快照（改 CF Email Routing 前的回滚基线）

- 抓取时间：2026-11-29 03:5x CST
- 解析器：1.1.1.1
- 用途：一旦在 Cloudflare 启用 Email Routing 导致 MX/SPF 被替换，可据此逐条恢复

## 当前记录

**NS**
```
poppy.ns.cloudflare.com.
yadiel.ns.cloudflare.com.
```

**A（Cloudflare 代理）**
```
172.67.176.216
104.21.17.146
```

**MX（Namecheap 邮件转发，5 条）**
```
10 eforward1.registrar-servers.com.
10 eforward2.registrar-servers.com.
10 eforward3.registrar-servers.com.
15 eforward4.registrar-servers.com.
20 eforward5.registrar-servers.com.
```

**TXT（根域）**
```
"google-site-verification=KLf1E57V-AahQDgl-WO7TuDxMQN9K6EWZPed0HO1hJ8"
"v=spf1 include:spf.efwd.registrar-servers.com ~all"
```

**DMARC**
```
（无 _dmarc 记录）
```

## 启用 Cloudflare Email Routing 会改什么

- CF 会要求把 MX 换成 `route1.mx.cloudflare.net` / `route2` / `route3`（优先级 12/18/21 一类的 CF 指定值），
  现有 5 条 `eforward*` 必须移除或会被替换。
- CF 会新增/改写根域 SPF TXT 为 `v=spf1 include:_spf.mx.cloudflare.net ~all`。
  若保留 `include:spf.efwd...` 会变成双 SPF（不合规），需要合并成一条。
- 切换期间（DNS TTL + 生效）**收信可能中断数分钟到数十分钟**。
- 现有 Namecheap 面板里已配置的其他转发地址，在 CF 里需要**逐条重建**，否则失效。

## 回滚步骤（10 分钟内可完成）

1. 在 Cloudflare DNS 删除 `route1/2/3.mx.cloudflare.net` MX
2. 按上面 5 条 `eforward*` 原样重建 MX（注意优先级 10/10/10/15/20）
3. 根域 SPF TXT 恢复为 `v=spf1 include:spf.efwd.registrar-servers.com ~all`
4. 用外部邮箱（Gmail）发一封测试信到 support@aitextcoach.com，确认收到

## 零风险替代路径（推荐先走这条）

不改任何 DNS：登录 Namecheap → Domain List → aitextcoach.com → **Email Forwarding**，
新增 `support@aitextcoach.com` → 你的收件邮箱。现有 eforward MX 已经在工作，加一条规则即可，
不动 Cloudflare、不影响现有邮件、没有切换空窗。
