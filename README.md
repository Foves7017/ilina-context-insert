# dsh-plugin-ilina-context-insert

> 配套项目：[Foves7017/ilina-plugins · ilina-context-insert](https://github.com/Foves7017/ilina-plugins/tree/master/ilina-context-insert) —— 使用本插件的那一端，不是本插件的源码仓库。

在 dsh 的 webServer 上开一个 HTTP 端点，把外部文本投递到指定会话，并唤醒 Agent 开始新一轮。

消息以自有来源 `ilina-http-content` 落盘，界面上呈现为「上下文注入 · ilina-http-content」折叠行，**不是用户气泡**。

> 它只做「收文本 → 投递」，不创建会话、不把回复转发回去、不做内容过滤。

**0.5.0**：请求字段 `summary` 已删除（它被内部生成的 `source.summary` 取代，同名不同义容易混淆），`text` 变为必填；`wake` 默认值改为 `false`，静默成为默认投递方式。
**0.4.0**：新增请求参数 `wake`。`wake: true` 唤醒 Agent、界面渲染为执行请求卡片；`wake: false` 静默写日志、界面渲染为上下文注入折叠行。
**0.3.0**：来源改为自有 kind `ilina-http-content`，界面呈现为上下文注入行；正文首行直接用 `title`，未给 `title` 时是 `来自外部的上下文`。

## 安装

插件同时是 bundle 和插件。从 GitHub 直接装：

```sh
dsh plugin --profile desktop add github:Richard2091/dsh-plugin-ilina-context-insert
```

也可以打开 Web 界面的 **Plugins** 页安装，spec 填同一条。
要锁死到某次提交，用 `github:Richard2091/dsh-plugin-ilina-context-insert#<完整 SHA>`。

包是纯 JavaScript，没有 `prepare` 构建脚本，安装时不会要求 pnpm 的 `allowBuilds` 授权。
本地开发时可以用 `link:` 装一份 checkout。

装好后重启 profile，bundle 的 patch 层会插入一条插件行；要改 `path` 等配置，
在 profile 自己的 `cordis.patch.yml` 里按 `id` 覆盖这一行。

## 配套

投递本身不依赖别的插件。但如果外部来源要通过 MCP 回读「是哪个会话在说话」，
先装 [`dsh-plugin-mcp-session-meta`](https://github.com/Richard2091/dsh-plugin-mcp-session-meta)——
它负责把会话身份写进 MCP 请求的 `params._meta`。顺序上它是前置。


## 必须先设置 token

插件启动时读取 `ILINA_CONTEXT_INSERT_TOKEN`（变量名可配）。**缺失时插件激活失败，dsh 启动会报错**——这是刻意的，避免无认证端点悄悄上线。

```sh
export ILINA_CONTEXT_INSERT_TOKEN="$(openssl rand -hex 32)"
```

Windows PowerShell：

```powershell
$env:ILINA_CONTEXT_INSERT_TOKEN = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Max 256) })
```

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `path` | `/ilina/context/insert` | exact 路径；不能是根、不能带尾斜杠/query/fragment |
| `tokenEnv` | `ILINA_CONTEXT_INSERT_TOKEN` | 读取 Bearer token 的环境变量名 |
| `maxBodyBytes` | `1048576` | 请求体上限 |
| `maxTextChars` | `65536` | `text` 的字符上限 |
| `frame` | `true` | 是否加默认前缀行 `来自外部的上下文` |
| `queueTimeoutMs` | `5000` | 同一会话排队上限；`0` 关闭 |
| `wake` | `false` | 默认投递方式：`false` 只写日志，`true` 唤醒 Agent。请求里的 `wake` 可逐次覆盖 |

配置写进 `cordis.patch.yml` 的插件行；token 不进配置文件。

## 调用

请求体：

```json
{
  "sessionId": "session-<uuid>",
  "title": "可选，替换默认前缀行",
  "text": "正文（必填）",
  "wake": false
}
```

正文与前缀的规则：

- 默认前缀行是 `来自外部的上下文`，换行后接正文。
- 提供 `title` 时，前缀行就是 `title` 原文（单行，最长 200 字符），不再加 `Ilina - ` 之类的壳。
- 正文即 `text`，必填。
- `frame: false` 且未提供 `title` 时，不加前缀行。

`sessionId` 形如 `session-e567970a-d033-4c08-8667-d74cfb7e7a6d`，**必须带 `session-` 前缀**；裸 uuid 会返回 404。可以从 dsh 的会话目录名或会话列表里取。

```sh
curl -X POST http://127.0.0.1:3080/ilina/context/insert \
  -H "Authorization: Bearer $ILINA_CONTEXT_INSERT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sessionId":"session-<uuid>","text":"部署已完成，可以继续了"}'
```

成功返回 `202`：

```json
{ "sessionId": "<id>", "messageId": "<message id>" }
```

`sessionId` 必须显式给出。Web UI 的会话 id 可以从地址栏或会话列表里取；子 agent 会话会被拒绝。

## 错误码

| 状态 | `error.code` | 含义 |
|---|---|---|
| 400 | `invalid_request` | JSON、字段类型或必填字段有问题 |
| 401 | `unauthorized` | token 缺失或不匹配 |
| 404 | `session_not_found` | 会话不存在 |
| 405 | —（空体） | 非 POST |
| 409 | `session_busy` | 会话被子 agent 占用或被其他 writer 持有 |
| 409 | `session_archived` | 会话已归档 |
| 413 | `payload_too_large` | body 或 `text` / `title` 超限 |
| 415 | `unsupported_media_type` | Content-Type 不是 JSON |
| 500 | `internal` | 未预期异常 |
| 503 | `unavailable` | token 环境变量缺失、无会话服务、排队超时 |

## 投递语义

两种模式由 `wake` 决定（请求里的 `wake` 优先，缺省取插件 config，默认 `false`）：

**`wake: false`（默认）—— 静默**
- 直接 `session.append('user/message', message, { surfaceOp: 'append' })`，**不进 inbox**，不触发新一轮；消息仍在模型可见的历史里，下次有人说话时一并被读到。
- 界面呈现为普通的**上下文注入折叠行**（「上下文注入 · ilina-http-content · <前缀行>」）。
- 会话不可写时返回 `503 unavailable`，不静默丢弃。

**`wake: true` —— 唤醒**
- 走 `agent.followup(message)`，消息进 inbox，成为**下一轮的唯一普通消息**，Agent 会因此开始新一轮回复。
- 界面呈现为**执行请求卡片**（标注「这条通知触发了本轮回复」）。原因：它 claim 了这一轮，聊天投影把它归为 `turn-trigger` 节点。
- 每条请求独占一轮；连续推送会产生多轮回复，不做合并。

**两者共同**
- 消息 `source` 为 `{ kind: 'ilina-http-content', form: 'notice', summary }`，其中 `summary` 是**内部生成的**界面摘要，不是请求字段。
- `summary` 取前缀行——即 `title` 或默认的 `来自外部的上下文`，截断到 120 字符。
- 模型读到的仍然是 `content`（前缀行 + 正文）；`summary` 不增加任何模型可见文本。
- 同一会话的请求按到达顺序串行投递；不同会话并行。

## 安全

- 只接受 `Authorization: Bearer`，比较使用 `timingSafeEqual`。
- 路由挂在 webServer 上，**不经过** `/api` 的浏览器认证；token 是唯一防线。若 dsh 绑定非 loopback 地址，请自行确认网络边界。
- 外部文本会进入模型上下文，属于 prompt injection 面：默认用 `来自外部的上下文` 前缀标明来源；可用 `title` 自定义或 `frame: false` 关闭。
- `source.kind` 是 `ilina-http-content`，所以它不会被当成「用户指令」：Auto review 把它归为事实（不可授权风险动作），会话标题与轮次大纲也跳过它。改动这个 kind 会改变授权级别。
- 日志只记会话 id、字符数、messageId，不记正文和 token。

## 测试

```sh
node test.mjs
```

沙箱环境下 `node --test` 可能因禁止 spawn 报 `EPERM`，直接运行 `node test.mjs` 会在当前进程内执行同一组测试。

## 限制

- 依赖 Web/桌面 profile 的 `webServer`；headless / sdk / acp 组合没有该服务，插件保持 PENDING，不提供端点。
- 子 agent 会话不支持外部注入（`resolveAgent` 会拒绝）。
- 静默模式下若该会话正在运行，消息会写进当前这轮的历史，但**不会**在模型正在生成时被读到；要让它参与推理，得等下一次请求组装。
- 不做幂等键、速率限制、审计日志；失败不自动重试。
