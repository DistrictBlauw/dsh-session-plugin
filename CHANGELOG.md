# 更新日志 / Changelog

所有对外可见的变更都记录在这里。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本遵循语义化版本。

## [0.1.6] - 2026-09-01

### 修复

- **↑/↓ 在 DSH 2.0.4 之后恢复可用**：DSH 2.0.4 把 composer 从受控 `<textarea data-phase>` 换成了 shell 所有的 Lexical 编辑器（`<div contenteditable role="textbox" data-composer-input data-phase>`），而按键守卫硬编码要求 `activeElement.tagName === 'TEXTAREA'`，于是每次 ↑/↓ 都在守卫处 return——不回填、不弹提示，表现为完全无响应。现在所有 composer 表面判定统一走 `isComposerSurface` / `findComposerSurface`，同时接受 textarea 与 Lexical contenteditable 两种形态，跨这次升级都可用。
- **不再对 contenteditable 强写 DOM**：`programmaticSet` / `programmaticClear` 的值核查与「原生 value setter + 冒泡 `input` 事件」兜底只在真正的 `<textarea>` 上执行。Lexical 形态下 `inputActions.setDraft()` 本身就是权威写入（它重写编辑器并已 `selectEnd()` 落好光标），强写 `.value` 只会和编辑器抢 DOM。
- **不劫持输入法候选**：合成进行中（`isComposing` 或 `keyCode === 229`）的 ↑/↓ 一律放行给 IME 候选栏，避免在 contenteditable 上草稿仍读作空时把候选选择误当成回填。

### 变更

- **点「↑ 历史」按钮回填后焦点跟随**：此前按钮触发时焦点仍停在按钮上，下一次 ↑/↓ 就不再生效；现在回填后把焦点移到 composer（键盘触发路径本就聚焦，等于无操作）。

## [0.1.5] - 2026-08-27

### 修复

- **↑/↓ 回填恢复可用**：修复 0.1.4 引入的作用域错误——程序化写入辅助函数引用了调用方局部变量，导致每次按键抛出 `ReferenceError`、按键完全无响应。（0.1.4 内部版本，未发布）
- **↓ 导航走到底正确落到空输入框**：受控 textarea 上程序化 `setDraft('')` 偶发不生效（DOM 值追踪器竞态），现在微任务核查 DOM 实际值，必要时通过原生 value setter + 冒泡 `input` 事件强制回写——与用户手动清空走同一条被证明可靠的通道；落空后再次按 ↑ 会重新回到最新一条。
- **↓ 落空不再产生幽灵消息**：导航终点清空前设置一次性抑制锁存，发送监听不再把撤下的消息误判为"刚发送"，回填历史不会瞬时出现重复尾巴。

## [0.1.4] - 2026-08-27

内部版本（因 ↑/↓ 无响应回归未进入使用），其有效变更并入 0.1.5。

### 修复

- **↓ 导航终点清空**的首次尝试（含验证与兜底机制）及发送监听抑制锁存。
- 存在上述作用域回归缺陷，由 0.1.5 取代。

## [0.1.3] - 2026-08-27

### 修复

- **右键删除改用 React fiber 权威定位 sessionId**：读取 DSH 工作区 UI 渲染行时使用的记录对象（`SessionNodeItem({ node })` 的 `node.id`），不再依赖"标题字符串反查"；搜索结果行（`result.id`）同样支持。
- **重名会话保护**：当 fiber 定位不可用而必须退回标题匹配时，只有唯一匹配才允许归档；存在多个同名会话时明确提示「无法确定目标」而不是猜测删除列表第一个。
- **右键目标收紧**：选择器限定为 `[role="treeitem"][aria-selected]`，排除工作区分组行（`aria-expanded`），右键项目分组不会再误触发会话归档菜单。
- `_owner` 快路径：优先从元素 owner 直接命中渲染组件，减少祖先爬取。

## [0.1.2] - 2026-08-27

### 新增

- **archive 路由 CSRF 双重防护**：要求自定义头 `x-dsh-csrf: 1` 且 `Origin` 为空或与本机同源；跨站简单 POST 无法满足，返回 403。（纵深防御——DSH webServer 上游本身已有同源鉴权层）

### 变更

- 「删除该会话」增加二次确认：第一次点击将菜单项翻转为红色加粗「确认删除该会话」，第二次点击才真正执行归档。
- 会话历史改为双层模型（confirmed/pending）：草稿清空先入暂挂区，250ms 后与 Host 日志对账，只有日志中确实存在的文本才转正；暂挂条目 10 秒兜底过期——**未发送即手动清空的输入不再永久污染回填历史**。
- 右键监听范围收敛到工作区会话列表容器。
- 首次拉取历史失败时增加两次退避重试；toast 计数防互踩。
- 文档修正：README 补充真实配置项（`dsh-session-plugin.json` 的 `historyLimit`）与缓存文件说明，纠正"无可配置项"的错误描述。

## [0.1.1] - 2026-08-21

### 变更

- 包元数据规范：npm 强制小写，scope 规范为 `@heeweelee/dsh-session-plugin`。
- 完善 README（快速上手/安装/卸载/配置/权限/架构/故障排查章节）。
- 补充 1024Store 条目格式说明与仓库链接一致性要求。

## [0.1.0] - 2026-08-21

### 新增

- 输入框历史回填：输入框聚焦时按 `↑` 回填上一条发出的消息，`↑/↓` 在历史里切换，走到底落到空输入框；会话标题栏新增「↑ 历史」按钮。
- 会话右键归档：工作区左侧会话列表条目右键 →「删除该会话」，经确认后走 DSH 原生 `archiveSession`（仅隐藏，不删除磁盘文件）。
- Host 三路由：`GET /history`（只读会话 user/message 文本）、`GET /sessions`（会话 id+标题列表）、`POST /archive`（归档会话）；内存 TTL + 磁盘两级缓存让重启后的首次召回免于全量重放会话日志。
- 可选配置 `~/.dsh/dsh-session-plugin.json` 的 `historyLimit`（默认 100，上限 10000）。

[0.1.6]: ../../releases/tag/v0.1.6
[0.1.5]: ../../releases/tag/v0.1.5
[0.1.3]: ../../releases/tag/v0.1.3
[0.1.2]: ../../releases/tag/v0.1.2
[0.1.1]: ../../releases/tag/v0.1.1
[0.1.0]: ../../releases/tag/v0.1.0
