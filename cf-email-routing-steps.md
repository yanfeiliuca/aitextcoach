# aitextcoach.com · 切换到 Cloudflare Email Routing 操作步骤

- 撰写时间：2026-11-29 CST
- 前置事实（实测）：当前 MX = Namecheap eforward1–5；SPF = `v=spf1 include:spf.efwd.registrar-servers.com ~all`；NS = Cloudflare
- 回滚基线：`dns-snapshot-2026-11-29.md`（改之前先确认这个文件在）

## 第 0 步：先盘点，别急着点启用

在 Namecheap 面板 `Domain List → aitextcoach.com → Email Forwarding` 截图当前**所有**转发规则
（哪些前缀、各自转到哪个邮箱）。切到 CF 后这些规则不会自动迁移，必须逐条在 CF 重建。

## 第 1 步：在 Cloudflare 添加并验证目标收件地址

1. Cloudflare Dashboard → 选中 **aitextcoach.com** → 左侧 **Email** → **Email Routing**
2. 点 **Destination addresses** → **Add destination address**
3. 填入你的真实收件邮箱（Gmail 等）→ **Send verification email**
4. 去该邮箱点验证链接 → 回到面板确认状态变成 **Verified**

> 没有已验证的目标地址，下一步的 routing rule 建不了。

## 第 2 步：启用 Email Routing（会改 MX）

1. 回到 **Email Routing** 概览页 → **Enable Email Routing**
2. CF 会尝试自动写入：
   - MX：`route1.mx.cloudflare.net` / `route2.mx.cloudflare.net` / `route3.mx.cloudflare.net`
     （优先级由 CF 自动设置，**不要手改**）
   - TXT（根域）：SPF 相关记录
3. 如果 CF 提示"存在冲突的 MX 记录"，进入 **DNS → Records**，
   **删除全部 5 条 `eforward*.registrar-servers.com` 的 MX**（10/10/10/15/20），
   再回到 Email Routing 点启用。

## 第 3 步：修正 SPF（最容易被忽略的一步）

CF 通常会**新增**一条 `v=spf1 include:_spf.mx.cloudflare.net ~all`，而原来那条
`v=spf1 include:spf.efwd.registrar-servers.com ~all` 还在 → **同一域名两条 SPF = 不合规**。

处理：在 **DNS → Records** 里删除旧的那条 eforward SPF，只保留 CF 这条。
（如果 CF 没自动加，就手动建一条 TXT：名称 `@`，值 `v=spf1 include:_spf.mx.cloudflare.net ~all`）

## 第 4 步：建 support@ 路由规则

1. Email Routing → **Routing rules** → **Custom addresses** → **Add address**
2. 自定义地址填 `support`（即 support@aitextcoach.com）→ Action 选 **Send to an email**
   → 目标选第 1 步验证过的地址
3. 按第 0 步的清单，把其他要保留的地址**逐条重建**
4. 可选：开 **Catch-all**（`*@aitextcoach.com` → 你的邮箱），避免漏掉 info@ 之类的来信

## 第 5 步：验证（3 个检查）

1. 用外部邮箱（Gmail）发一封信到 `support@aitextcoach.com`
2. 在收件箱确认收到，展开原始邮件看头信息含 `mx.cloudflare.net`
3. 从命令行核对记录（在服务器上跑即可）：

```bash
dig +short MX aitextcoach.com @1.1.1.1      # 应只剩 3 条 *.mx.cloudflare.net
dig +short TXT aitextcoach.com @1.1.1.1 | grep spf
# 期望：只有一条，含 include:_spf.mx.cloudflare.net
```

## 第 6 步：清理 Namecheap 侧

确认 CF 收信正常**之后**，再去 Namecheap 的 Email Forwarding 把旧规则停用/删除，
避免以后误以为还在用那套。切换期间不要两边同时"以为"自己生效。

## 重要边界：Email Routing 只负责收，不负责发

- 你**无法**直接用 support@aitextcoach.com 对外发信。回复客户要用：
  (a) 在 Gmail 里配置 "Send mail as"（需要 SMTP，通常用 Gmail 自己的 SMTP + 验证码），或
  (b) 另接一个发信服务（Resend / Postmark / Amazon SES 等，均非免费无限）。
- 如果退款流程里承诺"2 个工作日回复"，先确保回信通道真的能发出去。

## 回滚（出问题 10 分钟内恢复）

1. DNS 删除 3 条 `route*.mx.cloudflare.net`
2. 按快照重建 5 条 MX：`eforward1/2/3`（10）、`eforward4`（15）、`eforward5`（20）
3. SPF TXT 恢复 `v=spf1 include:spf.efwd.registrar-servers.com ~all`
4. 外部邮箱再发一封测试信确认
