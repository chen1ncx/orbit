# Orbit protocol v1

UTF-8 JSON。控制端 REST 使用 `Authorization: Bearer <owner-token>`；不要在 URL 放 token。所有响应 `Cache-Control: no-store`。非健康检查请求默认拒绝浏览器 Origin；本协议面向原生客户端/CLI。远程部署必须使用 HTTPS/WSS。

## 配对

1. `POST /v1/invites {}`（owner）→ `201 {invite, expiresAt}`，毫秒 Unix epoch，默认5分钟，一次性。
2. `POST /v1/pair {invite,name,adapter}`（无需 owner，但必须邀请）→ `201 {id,token,status:"pending_approval"}`。
3. `GET /v1/agents`（owner）→ `{agents:[{id,name,adapter,approved,online}]}`，不会返回 agent token。
4. `POST /v1/agents/:id/approve {}`（owner）或 `/revoke`。撤销会删除身份并关闭连接。

adapter: `dsh | claude | codex | command`。name 是自报标签，不是认证身份。应通过可信渠道核对配对来源。

## 任务

- `POST /v1/tasks {agentId,prompt}` → `201` task；仅限 approved+online，每 Agent 一条在途任务。
- `GET /v1/tasks/:id` → task。
- `POST /v1/tasks/:id/cancel {}` → task。running 先到 cancelling，进程退出确认后 cancelled；超时或断线可变成 interrupted。

task 包含 `{id,agentId,prompt,status,createdAt,updatedAt,text,events,error?}`。status 是 `running | cancelling | completed | cancelled | failed | interrupted`。text 为累计 stdout；events 为最多512条流增量（超出丢最旧），结构 `{type:"delta",text,stream:"stdout"|"stderr"}`。完整 stdout 上限256KiB，不需要拼接 events 重建结果。stderr不算最终回复。DSH只传最终回答，运行进度只有任务状态。

当前手表以轮询取得列表和任务，Agent 侧以 WebSocket 常连。**不宣称手表端已使用 WebSocket。**

## Agent WebSocket

`GET /v1/agent` 升级 WebSocket，header `Authorization: Bearer <agent-token>`。每身份一个连接，32KiB/JSON frame。

中转 → Agent：

```json
{"type":"pending_approval","agentId":"..."}
{"type":"ready","agentId":"..."}
{"type":"task","taskId":"...","prompt":"..."}
{"type":"cancel","taskId":"..."}
{"type":"revoked"}
```

Agent → 中转：

```json
{"type":"delta","taskId":"...","stream":"stdout","text":"..."}
{"type":"done","taskId":"..."}
{"type":"error","taskId":"...","error":"..."}
```

只接受本身份任务的事件。心跳15秒。断线任务不重发；客户端应停止对应进程。中转重启后内存身份失效，必须重新配对。尚不支持 resume、持久队列、附件、工具审批或共享已有会话。
