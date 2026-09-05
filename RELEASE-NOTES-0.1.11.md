# dsh-session-plugin 0.1.11 发布说明

发布日期：2026-09-05　·　版本：0.1.11　·　上一版本：0.1.10

> 规则变更版：删除从“挂载即拒”改为“忙才拒”——空闲的当前会话不用再先切换，直接就能删；只有真正在生成或跑后台任务的会话才会被 409。

## 变更一览

- Host：新增 `agentBusyReason` 探针——`agent.status === 'running'` 拒（`reason: running`），空闲但 `jobs.list(agent)` 有未完结任务拒（`reason: jobs`，完结态 `completed/killed/failed` 除外）；挂载但空闲无任务 → flush + 复查后删除。未知形态 fail-closed，无 `agents` 服务的宿主保持严格模式。
- Host：409 body 新增 `reason` 字段（`running/jobs/busy`），`SessionLiveError` 同步携带。
- Client：`api()` 保留 409 的 `reason` 进错误文本；`deleteErrorText` 按原因分别提示；确认框在目标为当前会话时追加提醒行，删后 toast 提示切换会话。
- 文档：README 删除语义/快速上手/故障排查同步，CHANGELOG 补 0.1.11。

## 升级

```bash
dsh plugin add @heeweelee/dsh-session-plugin@0.1.11
```

重启生效。无数据迁移，无破坏性变更（0.1.10 的客户端配 0.1.11 的 Host 也能工作，只是 409 提示走通用“正忙”文案）。

## 验收（建议在测试会话上做）

1. 打开一个测试会话，不发送任何消息，直接右键删除它 → 应成功删除、无需切换（0.1.10 会 409）。
2. 在测试会话里发一条消息、等回复生成**过程中**右键删除 → 应 409“正在生成中”。
3. 删除当前正在查看的空闲会话 → 确认框出现“这是当前正在查看的会话”提醒；成功后 toast 提示切换；切换走后该行消失且重启不回魂。
4. `↑` 历史、右键菜单、节流（连打两次 `refresh=1` 第二次 `throttled:true`）行为不变。

## 给审核者：0.1.10 → 0.1.11 包内差异

| 文件 | 变化 |
| --- | --- |
| `index.js` | 新增 `agentBusyReason`（status+jobs 探针）；删除门禁与 flush 后复查改用忙闲探针；409 body 加 `reason`；注释同步 |
| `dist/client.js` | `api()` 保留 409 reason；409 精确提示；`currentSidRef` 当前会话跟踪；确认框当前会话提醒行；删后 toast 区分 |
| `package.json` | 0.1.10 → 0.1.11 |
| `README.md` / `CHANGELOG.md` | 删除语义、409 reason、当前会话提醒同步 |
| `RELEASE-NOTES-0.1.11.md` | 新增（本文件） |
