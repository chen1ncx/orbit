# Orbit Agent Connector

把手表上的任务交给电脑或服务器里的 Agent，再把结果传回手表。**本项目不是模型，也不是手表 APK**，而是可自托管的中转服务和 Agent 侧连接器。配套手表客户端使用同一 REST 协议。

```
手表 / 控制端 ── HTTPS REST ── 中转服务 ── WSS ── 连接器 ── Agent CLI
```

Node.js **22 或以上**。当前是 `0.1.0` 早期版本，尚未发布 npm，不能把包名当成已上线的安装入口。源码上传 GitHub 后即可从仓库下载；本文命令在项目目录执行。

仓库地址：https://github.com/chen1ncx/orbit 。手表客户端源码在 `android/`。

```sh
git clone https://github.com/chen1ncx/orbit.git
cd orbit
npm ci --ignore-scripts
```

从 GitHub 安装 CLI（仓库上传后生效，不需要 npm 上架）：

```sh
npm install -g github:chen1ncx/orbit
orbit-agent help
```

## 推荐接法：把插件装进你正在用的 DSH

`plugin/dsh/` 是一个 DSH Cordis 插件。它运行在**现有 DSH 进程内**，复用该 DSH 已经登录/配置好的模型、工具和凭据来执行手表派来的任务（每条任务在新会话里跑，并回传最终答复），不会另起一个缺模型密钥的 headless 进程。

1. 手表「添加 Agent」生成一次性邀请；在跑 DSH 的机器上配对：

   ```sh
   orbit-agent plugin-pair --server https://你的中转地址 --name 我的DSH --invite-stdin
   ```

2. 把这个仓库的 `plugin/dsh` 装进你的 DSH profile，然后重启/重载 DSH：

   ```sh
   dsh plugin --profile web add /path/to/orbit/plugin/dsh
   ```

3. 在手表上批准出现的「我的DSH」，之后就能给它派任务。

插件连接配置保存在 `~/.orbit/plugin.json`（0600）。当前插件不转发逐工具审批；需要人工批准的操作请到 DSH 处理，否则会超时。详见 [plugin/dsh/README.md](plugin/dsh/README.md)。

下面第 3 节的独立进程适配器（尤其 `dsh` headless）仍保留给不想改 DSH profile 的场景；它不会继承 GUI 托管的凭据，需要自行给 headless 配模型。

## 1. 安装和启动中转

```sh
npm ci --ignore-scripts
node bin/orbit-agent.mjs relay
```

默认监听 `127.0.0.1:8787`，第一次启动将随机管理凭据写入 `~/.orbit/owner-token`（0600），不会把值打印出来。管理凭据必须通过可信方式配置到手表的服务连接页。

公网部署：在反向代理后使用 HTTPS/WSS，正确转发 `/v1/agent` 的 WebSocket Upgrade，不记录 Authorization 或邀请内容。GitHub 只分发源码，**不承载中转服务**。

可信局域网临时测试（明文凭据传输，勿在公共 Wi-Fi 使用）：

```sh
node bin/orbit-agent.mjs relay --host 0.0.0.0 --allow-insecure-http
```

## 2. 邀请 Agent

在手表上点「添加 Agent」生成五分钟内有效的一次性邀请；也可在中转主机本地执行：

```sh
node bin/orbit-agent.mjs invite --server http://127.0.0.1:8787
```

邀请是秘密，不要发在公开 issue、截图或仓库中。将下面命令发给能执行本地命令的 Agent（把地址换成实际 HTTPS 服务地址）：

```sh
node bin/orbit-agent.mjs connect --server https://你的中转域名 --adapter dsh --name 我的DSH --invite-stdin
```

然后在提示中粘贴邀请。连接器保存独立身份到 `~/.orbit/connector.json`（0600），**不会用管理凭据配对**。局域网 HTTP 测试需要再加 `--allow-insecure-http`。

**在手表核对名字和适配器并确认绑定后，才能下发任务。** 邀请泄露时先撤销陌生身份，不能只凭名字信任申请。

重启连接器：

```sh
node bin/orbit-agent.mjs run
```

中转服务当前将绑定和任务保存在内存，重启中转后必须重新配对。旧配置不会静默覆盖；重新配对时用另一个 `--config` 路径或自己明确移除旧配置。

## 3. 已实现的适配器

| 适配器 | 执行方式 | 限制 |
| --- | --- | --- |
| `dsh` | `dsh --profile headless --json --approval-policy never -` | 新建任务；需要独立 headless 模型配置；拒绝需要交互批准的操作；不自动提高沙箱权限 |
| `claude` | `claude -p --output-format text` | 需要本机已安装并授权的 Claude Code；不绕过权限 |
| `codex` | `codex exec --skip-git-repo-check -` | 需要本机已安装并授权的 Codex；不绕过权限 |
| `command` | 本机明确指定可执行文件和固定参数 | stdin 收任务，stdout 返回结果；不是任意远程 shell |

DSH 使用官方 headless NDJSON 入口，要求退出码 0 且 `final.reason.kind === "completed"`；只返回 final 文本，不转发思考、工具记录或 stderr。GUI 已登录不代表 headless 凭据已配置。Android proot 没有沙箱后端时任务可能失败，本连接器不会偷偷切换全权限。

`claude`/`codex` 固定 CLI 参数有测试，但当前环境没有这两个实际 CLI，仍需在已安装它们的主机做模型实测。`dsh` 协议解析使用真实子进程 fixture 测试，真实模型运行结果应以本机验收为准。**不会接管已打开的 Agent 会话**，每条任务启动一个新进程。

自定义程序示例（任务内容不会拼接进 shell）：

```sh
node bin/orbit-agent.mjs connect --server https://你的中转域名 --adapter command --command /绝对路径/程序 --args-json '["固定参数"]' --invite-stdin
```

可执行文件、参数、工作目录、超时只来自连接器的本地配置；手表不能传入这些字段改变执行环境。`--cwd` 默认为启动目录，建议单独创建专用工作目录。

## 4. 控制接口和安全边界

CLI 提供 `agents / approve / revoke / task / status / cancel`，`node bin/orbit-agent.mjs help` 查看参数。协议见 [PROTOCOL.md](PROTOCOL.md)。

- 管理凭据拥有批准、撤销和派发任务能力，等同对连接器的广泛信任；当前没有多用户隔离或逐工具远程批准通道。
- 连接器不是沙箱。实际执行权限继承本机用户和 Agent 自身策略。不要连不可信的中转，不要把高权限目录当工作区。
- 一次只执行一项任务。取消会终止进程组，但**不能撤销已发生的外部副作用**；Windows 仅子进程终止，进程树清理不保证。
- 断线时终止本地任务并标为 interrupted；重连**不自动重放**，防止重复副作用。
- 任务超时默认连接器 120 秒、中转 180 秒；输出上限 256 KiB。长期运行或大输出任务不适合此早期版本。
- 不在命令参数、仓库、CI 日志中放 token；GitHub PAT 与 Orbit 管理凭据完全无关。

## 开发和测试

```sh
npm test
npm pack --dry-run
```

测试会真的启动受控 Node 子进程，但不会花费模型额度。包含配对、批准、任务往返、取消、撤销、过期邀请、无 shell 注入、输出限制与 DSH final 校验。发布前仍需真实 Agent 与手表验收。
