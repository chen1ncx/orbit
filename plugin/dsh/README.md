# Orbit DSH 插件

装在**正在运行的 DSH** 里，让手表派来的任务直接在现有 DSH 进程中使用已经登录/配置好的模型、工具和权限策略执行。它不会另起一个 headless DSH，所以不需要再单独配置模型 API Key。

## 配对

在手表上「添加 Agent」生成一次性邀请，然后在运行 DSH 的机器上执行（把地址换成实际中转地址；局域网 HTTP 测试再加 `--allow-insecure-http`）：

```sh
node bin/orbit-agent.mjs plugin-pair --server https://你的中转地址 --name 我的DSH --invite-stdin
```

只粘贴邀请，不要粘贴 Owner token。命令把独立身份保存到 `~/.orbit/plugin.json`（0600），不覆盖已有文件。

## 安装进 DSH

把本仓库的 `plugin/dsh` 目录安装到你的 DSH profile（例如 `web`），然后重启 / 重新加载 DSH：

```sh
dsh plugin --profile web add /path/to/orbit/plugin/dsh
```

插件会读取 `~/.orbit/plugin.json` 连接中转。如在其他 profile 或路径使用，可在该 profile 的 `cordis.patch.yml` 配置：

```yaml
- insert:
    - id: orbit-dsh
      name: 'orbit-dsh-plugin'
      config:
        configPath: '~/.orbit/plugin.json'
        cwd: '/你的默认工作目录'
        taskTimeoutMs: 120000
```

DSH 重启后，在手表上批准新出现的「我的DSH」。之后手表发来的每条任务会在这个 DSH 进程里**新建会话**执行，读取最终答复回传。它不会劫持你正在聊的会话；当前版本也不转发逐工具审批，如果任务触发需要人工批准的权限，可到 DSH 界面处理，否则会超时报错。

需要 Node 22+（使用 DSH 自带运行时的内置 WebSocket），零额外 npm 依赖。停止任务会调用 DSH 的 `sessionController.cancel`。中转断线重连不会自动重放任务。

取消/卸载：从 profile 移除该插件并重启 DSH，同时在手表或中转撤销这个连接身份。
