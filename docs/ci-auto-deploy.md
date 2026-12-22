# CI 自动部署设置（GitHub Actions）

2026-12-23 起，`main` 分支的 push 会自动触发部署，不再需要本地手动 `wrangler deploy`。

## 架构

```
push main → GitHub Actions
  ├─ 改了 src/** / wrangler.toml / migrations/**
  │    → .github/workflows/deploy-worker.yml
  │    → npx tsc --noEmit → node tests/worker.test.mjs → wrangler deploy
  │
  └─ 改了 public/**
       → .github/workflows/deploy-pages.yml
       → wrangler pages deploy public
```

两个工作流**互相独立**（路径过滤），改前端文案不会重新部署 Worker，改后端逻辑不会重新部署静态页。

**D1 migrations 不自动跑。** `migrations/*.sql` 的变更会触发 Worker 工作流重新部署代码，
但建表/改表本身仍是手动命令：

```bash
npx wrangler d1 execute aitextcoach-db --remote --file ./migrations/000X_xxx.sql
```

原因：migration 可能是破坏性操作（删列、改类型），必须由人在当下决定要不要跑，
不能因为"顺手改了一行代码"就自动执行。

## Owner 需要做的一次性设置

### 1. 创建 Cloudflare API Token

Cloudflare Dashboard → 右上角头像 → **My Profile → API Tokens → Create Token**
→ 用 **Custom token**，权限给到刚好够用（不要用 Global API Key）：

| Permission | 级别 |
|---|---|
| Account → Workers Scripts | Edit |
| Account → Cloudflare Pages | Edit |
| Account → D1 | （可选，若想让 CI 也能跑 migration，当前方案不需要） |

Account Resources 限定到这一个账户即可，Zone Resources 可留空（Worker/Pages 不需要 Zone 权限）。

生成后复制 token（只显示一次）。

### 2. 写入 GitHub 仓库 Secrets

`https://github.com/yanfeiliuca/aitextcoach` → **Settings → Secrets and variables → Actions**
→ **New repository secret**，添加两条：

| Name | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 上一步生成的 token |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Dashboard 右侧栏 "Account ID" |

**这两个值只有 Owner 能看到和填写**——GitHub Secrets 对仓库协作者和 Deploy Key 都不可读，
服务器和 AI 代理永远碰不到它们。这是本方案比"服务器直连 CF"更安全的核心原因。

### 3. 合并本分支到 main 验证

合并后观察 `https://github.com/yanfeiliuca/aitextcoach/actions`，应看到两个工作流
（因为这次改动同时碰到 `.github/workflows/**`、不会碰 `src/`/`public/`，所以实际上
**这次合并不会触发部署**——这是预期行为，路径过滤生效）。

真正验证自动部署，等下一次改 `src/` 或 `public/` 的 PR 合并时看 Actions 页签。

## 回滚

- 删除 Secrets 即可让工作流失败（不会误部署，只是部署步骤会报错退出）
- 删除 `.github/workflows/*.yml` 文件即可完全关闭自动部署，恢复手动 `wrangler deploy`
- 任何一次自动部署出问题，`npx wrangler rollback` 仍然可用（不受 CI 影响）

## 风险与边界

- P1：Token 权限范围决定了"CI 能做多大的坏事"——按上表最小化권限，不要给 Account-level 的全部权限
- P2：`concurrency: cancel-in-progress: false` 是故意的——避免两次部署互相打断导致线上处于半新半旧状态；
  代价是如果连续推两次，第二次要等第一次跑完才开始
- 不影响服务器侧工作流：Deploy Key 权限不变，AI 依旧只能推分支/PR，不能碰 GitHub Secrets
