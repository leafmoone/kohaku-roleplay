# 旧版酒馆卡兼容手册

本文档说明 `kohaku-roleplay` 对存量 SillyTavern / MagVarUpdate / TavernHelper 角色卡的受限兼容范围、资源准备流程与安全边界。

> **边界说明**：本扩展并非完整的 SillyTavern、EJS 或 Tavern Helper 浏览器运行时；脚本求值在独立受限 QuickJS 进程中运行，状态栏与作者网页统一通过 KT 原生 `kt.app` / `show_card` 沙箱渲染。

## 酒馆 MVU 初始变量与更新结算

- **静态初值（`[InitVar]`）**：新开酒馆时自动识别卡内世界书名称或备注含 `[InitVar]` 的 JSON / YAML 条目写入本局存档，无需启用该条目的普通触发。可在侧栏「MVU 变量」面板勾选需要公开显示的路径（仅控制界面投影，不影响模型可见性）。
- **只读世界书模板**：支持世界书中的 `<% … %>`、`<%= … %>` / `<%- … %>`、`@@if` 与沙箱内 `await`，在独立 QuickJS 进程中通过 `getvar('stat_data.路径')`、`_.has` 与 `<user>` 只读求值后参与提示词筛选；不执行模型回复中的脚本，也不提供文件或网络访问。
- **变量更新**：`rp_update_mvu` 更新已有同类型字段。`rp_apply_mvu_update` 接受字面量 `_.set`（可带预期旧值）、`_.add`、`_.assign`、`_.insert`、`_.remove`、`_.unset`，或 `<JSONPatch>` 内按顺序执行的 `add` / `replace` / `remove` / `test`。对象和数组都可以编辑；JSON Pointer 用 `~1` 表示 `/`、`~0` 表示 `~`。不执行表达式；批次失败不保存中间状态。
- **集合与初值**：两参 `assign` / `insert` 浅合并对象或向数组追加一个元素；三参指定对象键或数组插入位置。`remove(path, n)` 以整数作为数组索引，其他字面值匹配首个元素。`set` 对 `[值, 说明]` 的标量写入只改第 0 项，除非 `$meta.strictSet` 为 `true`。合法的空初值 `{}` 同样可用。新局仅执行选中开场的更新，恢复旧局保留最后结算值，不重跑开场、不加载历史专有脚本。
- **回合结算**：同回合已成功使用变量工具（含无变化）时，不重复结算。否则先处理最终正文中独立、非代码围栏的 `<UpdateVariable>`；仅在没有显式更新且玩家为该局开启 **fork** 时，通过可独立派生的模型再请求一次 JSON Patch。该请求可能产生额外费用。无效块、失败及并发冲突显示于最近尝试，不改变量；失败的当前回合 fork 可以显式重试。
- **管理与可见性**：`role` 的树编辑、回滚及模式切换使用版本号防止覆盖并发修改；最多保留最近 20 份变更前快照。`Play` / 作者页面只投影已勾选的公开路径。旧存档里的专有建角页与派生 schema 不再执行，普通网页、脚本与已授权的通用开场计数器仍可使用。

## 酒馆卡片脚本（本地 QuickJS）

可识别 `TavernHelper_scripts` 与 `tavern_helper.scripts` 声明（导入时不执行）：

- **受限事件与 API**：在独立受限 QuickJS 进程中按会话回合去重运行，支持 `eventOn`、`getVariables`、`replaceVariables`、`updateVariablesWith`、`getButtonEvent` / `eventOnButton`、`appendInexistentScriptButtons` 及当前事件消息只读片段 `getChatMessages(-1)`，并依次触发 `Mvu.events` 相关回调。不提供 DOM、网络、文件系统或其他楼层历史。
- **外部 ESM 引用处理**：包含外部 `import` 语句的脚本会标记为 `dependency_missing` 并跳过，不会发起后台下载，也不会阻断原生 MVU 变量结算。

## 会话内聊天流状态栏与画布网页（KT 原生 `kt.app` / `show_card`）

- **CHARX 与内嵌网页**：CHARX 在 `data.extensions["kohaku-roleplay"].webPanel` 声明的 HTML 面板通过 `open_card_web_app` 直接打开到 KT 原生 `kt.app`（`surface="canvas"`）沙箱；展示层正则产出的可视化 HTML 状态栏在回合结束后自动以 `kt.app`（`surface="chat"`）嵌入聊天流。
- **CDN 白名单与薄桥接**：原生 `kt.app` 复用 KT 宿主沙箱（允许加载常见前端 CDN 资源，`connect-src 'none'` 禁止外发请求），帧内注入轻量 `TavernHelper` 桥接（`getVariables`、`getChatMessages`、`eventOn`、`triggerSlash`），支持 `/send` 推进对话与 `/setvar` 回写公开字段/MVU 状态。
- **原生状态卡兜底**：纯 MVU / 状态字段卡在无自定义 HTML 状态栏时自动推送 KT 原生 `show_card`（`surface="chat"`）；切换至「纯文风（`prose`）」或关闭 Dock 开关时自动静默。
- **制品与扩展只读诊断**：`tavernArtifacts` 可静态识别内嵌 GameLogic / StatusMenu Pack 版本与缺失宿主适配器提示；`preview_tavern_extension` 可只读检查 SillyTavern UI 扩展清单与入口语法，不安装或执行代码。
