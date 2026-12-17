# 旧版酒馆卡兼容手册

本文档说明 `kohaku-roleplay` 对存量 SillyTavern / MagVarUpdate / TavernHelper 角色卡的受限兼容范围、资源准备流程与安全边界。

> **边界说明**：本扩展并非完整的 SillyTavern、EJS 或 Tavern Helper 浏览器运行时；脚本求值在独立受限 QuickJS 进程中运行，状态栏与作者网页统一通过 KT 原生 `kt.app` / `show_card` 沙箱渲染。

## 酒馆 MVU 初始变量与更新结算

- **静态初值（`[InitVar]`）**：新开酒馆时自动识别卡内世界书名称或备注含 `[InitVar]` 的 JSON / YAML 条目写入本局存档，无需启用该条目的普通触发。可在侧栏「MVU 变量」面板勾选需要公开显示的路径（仅控制界面投影，不影响模型可见性）。
- **只读世界书模板与变量宏**：支持世界书中的 `<% … %>`、`<%= … %>` / `<%- … %>`、`@@if`、单次渲染作用域内的 `setLocalVar` / `getLocalVar` 与沙箱内 `await`，在独立 QuickJS 进程中通过 `getvar('stat_data.路径')`、`_.has` 与 `<user>` 只读求值，并在动态世界书条目中展开 `{{get_message_variable::stat_data...}}` / `{{getvar::...}}`；不执行模型回复中的脚本，也不提供文件或网络访问。
- **变量更新与 `$meta` 模板**：统一工具 `rp_update_mvu` 支持 `set` / `add` / `assign` / `remove` 四种结构化操作；带 `<UpdateVariable>` 协议的旧版/MVU Beta 卡在 `inline` 模式下直接由正文末尾的 `<UpdateVariable>` 块（支持 `_.set`、`_.add`、`_.assign`、`_.insert`、`_.remove`、`_.unset` 及 `<JSONPatch>`）原子结算并剥离，不再重复暴露工具。`[InitVar]` 中的 `$meta`（`extensible`、`template`、`strictTemplate`、`strictSet`）会提取为旁路 schema 并从可见变量树中剥离，向带 `template` 的可扩展对象新增子项时自动深合并补齐默认字段；批次失败不保存中间状态。
- **集合与初值**：两参 `assign` / `insert` 浅合并对象或向数组追加一个元素；三参指定对象键或数组插入位置。`remove(path, n)` 以整数作为数组索引，其他字面值匹配首个元素。`set` 对 `[值, 说明]` 的标量写入只改第 0 项，除非 `$meta.strictSet` 为 `true`。合法的空初值 `{}` 同样可用。新局仅执行选中开场的更新，恢复旧局保留最后结算值，不重跑开场、不加载历史专有脚本。
- **单路径回合结算**：`fork` 模式隐藏 MVU 写工具，主模型只写正文，由独立结算请求更新变量；`legacy_mvu` 卡在 `inline` 模式下同样隐藏 MVU 写工具，直接结算正文末尾的 `<UpdateVariable>` 块；普通 MVU 卡在 `inline` 模式下仅暴露单一 `rp_update_mvu`。无效块、失败及并发冲突显示于最近尝试，不改变量；失败的当前回合 fork 可以显式重试。
- **管理与可见性**：`role` 的树编辑、回滚及模式切换使用版本号防止覆盖并发修改；多步回滚记录改动路径与旧值，删除对象键时附带原位置；键顺序改变或数组长度改变时保存受影响的子树。新版支持与旧快照连续回滚；含增量历史的存档不能交给旧版插件读取。`role` 侧栏与原生 `kt.app` / `show_card` 仅投影公开变量路径。

## 酒馆卡片脚本（本地 QuickJS）

可识别 `TavernHelper_scripts` 与 `tavern_helper.scripts` 声明（导入时不执行）：

- **受限事件与 API**：在独立受限 QuickJS 进程中按会话回合去重运行，支持 `eventOn`、`getVariables`、`replaceVariables`、`updateVariablesWith`、`getButtonEvent` / `eventOnButton`、`appendInexistentScriptButtons` 及当前事件消息只读片段 `getChatMessages(-1)`，并依次触发 `Mvu.events` 相关回调。不提供 DOM、网络、文件系统或其他楼层历史。
- **外部 ESM 引用处理**：仅含纯副作用 `MagVarUpdate` 框架 `import` 且卡片使用 MVU 数据协议的引导脚本会标记为 `builtin_mvu`（提示由内置 MVU 接管、外部脚本未执行）；其他含外部 `import` 或自定义逻辑的脚本仍标记为 `dependency_missing` 并跳过，不会发起后台下载，也不会阻断原生 MVU 变量结算。

## 会话内聊天流状态栏与画布网页（KT 原生 `kt.app` / `show_card`）

- **CHARX 与内嵌网页**：CHARX 在 `data.extensions["kohaku-roleplay"].webPanel` 声明的 HTML 面板通过 `open_card_web_app` 直接打开到 KT 原生 `kt.app`（`surface="canvas"`）沙箱；展示层正则产出的可视化 HTML 状态栏在回合结束后自动以 `kt.app`（`surface="chat"`）嵌入聊天流。
- **CDN 白名单与薄桥接**：原生 `kt.app` 复用 KT 宿主沙箱（允许加载常见前端 CDN 资源，`connect-src 'none'` 禁止外发请求），帧内注入轻量 `TavernHelper` 桥接（`getVariables`、`getChatMessages`、`eventOn`、`triggerSlash`），支持 `/send` 推进对话与 `/setvar` 回写公开字段/MVU 状态。
- **原生状态卡兜底**：纯 MVU / 状态字段卡在无自定义 HTML 状态栏时自动推送 KT 原生 `show_card`（`surface="chat"`）；切换至「纯文风（`prose`）」或关闭 Dock 开关时自动静默。
- **制品与扩展只读诊断**：`tavernArtifacts` 可静态识别内嵌 GameLogic / StatusMenu Pack 版本与缺失宿主适配器提示；`preview_tavern_extension` 可只读检查 SillyTavern UI 扩展清单与入口语法，不安装或执行代码。
