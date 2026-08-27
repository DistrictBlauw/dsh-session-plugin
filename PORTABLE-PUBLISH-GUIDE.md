# 发布随身包使用说明（在另一台电脑上执行）

生成时间：2026-08-27
目标：发布 @heeweelee/dsh-session-plugin@0.1.5 到 npm，并推送 GitHub v0.1.5 标签

## 随身包含两个文件

1. `heeweelee-dsh-session-plugin-0.1.5.tgz` — 官方发布 tarball（pnpm pack 产物，
   与仓库工作区逐字节一致）。**npm publish 就用它。**
2. `dsh-session-plugin-v0.1.5.bundle` — git bundle（含全部提交 + v0.1.5 标签）。
   用于在那台电脑上还原完整 git 历史。

## 第 1 步：npm 发布（核心动作）

那台电脑上 token 应已就位（~/.npmrc）。验证并发布：

```bash
npm whoami                       # 应显示你的 npm 用户名（之前 401 = token 失效）
npm publish heeweelee-dsh-session-plugin-0.1.5.tgz --access public
```

如果 whoami 提示 401：先 `npm login` 重新登录再 publish。

发布后验证：

```bash
npm view @heeweelee/dsh-session-plugin versions   # 应出现 0.1.5
```

## 第 2 步：GitHub 推送（需要网络能访问 github.com）

```bash
# 从 bundle 还原/更新本地仓库（已有仓库则加 remote fetch；全新则 clone）
git clone dsh-session-plugin-v0.1.5.bundle dsh-session-plugin
cd dsh-session-plugin
git push origin main
git push origin v0.1.5
```

若这台电脑访问 GitHub 也受限：把网络切到可直连 GitHub 的环境再执行，
或者用 gh CLI（`gh auth status` 确认登录）+ 有代理时给 git 配 proxy。

## 第 3 步：1024Store 上架 PR

浏览器打开 https://github.com/imsai-sh/awesome-deepseek-harness-plugins
fork 后把 `1024store-entry.json` 的内容按 registry 格式合并进目录（开 PR）。
条目文件我已随仓库带过去（bundle 里 main 分支的最新版本）。

如果第 3 步要在这台电脑做：告诉我一声，我可以直接帮你 fork + 改文件 + 开 PR
（前提是 GitHub 网络通）。

## 本机未完成事项备忘

- [ ] npm publish 0.1.5（本机 token 失效 → 换机发布）
- [ ] git push origin main + v0.1.5（本机网络到 GitHub 不稳）
- [ ] 1024Store PR（依赖前两项完成后）
