# Orca OTLP

Orca OTLP 将 `workspace.created`、`workspace.removed` 和 `agent.status.changed` 转为 OTLP 日志。日志的 `service.name` 是 `orca`，默认写入 OpenObserve 的 `orca` 流。需要 Orca Desktop 1.4.287 或更新版本，无需安装 Node 依赖或构建。

## 配置

在运行 Orca Desktop 的机器上创建 `~/.config/orca-otlp/config.json`。如果文件包含认证值，权限设为 `0600`。

```json
{
  "endpoint": "http://localhost:5080/api/default",
  "stream": "orca",
  "authorization": "Basic <OpenObserve 提供的认证值>"
}
```

`endpoint` 填接收端的基础地址，插件会追加 `/v1/logs` 并以 OTLP/HTTP JSON 格式发送。`stream` 对应 OpenObserve 的 `stream-name` 请求头，省略时默认为 `orca`。接收端允许匿名写入时，可以省略 `authorization`。配置改动在 worker 下次启动时生效。

## 安装与检查

在本目录运行以下命令。Orca 会显示插件申请的 `workspace:read` 和 `agent:read` 权限，并给出用于确认安装的命令。

```sh
orca plugin check .
orca plugin install .
```

已启用的插件可用以下命令查看导出结果，并在修改配置后重启 worker。下一个事件会启动新的 worker。

```sh
orca plugin logs local.otlp
orca plugin restart local.otlp
```

开发时用 `orca plugin dev load .` 加载目录，按 CLI 提示确认授权，再发送测试事件。

```sh
orca plugin dev emit . workspace.created --data '{"workspaceId":"otlp-smoke","kind":"worktree","path":"/tmp/otlp-smoke","branch":"smoke"}'
orca plugin logs local.otlp
orca plugin dev unload .
```

## 导出范围

日志包含工作区 ID、类型、分支，以及 agent 的状态和事件提供的 pane、终端、会话 ID 和运行结果。含路径的工作区 ID 会散列为稳定的标识符。工作区绝对路径、终端标题、提示词和对话正文不进入导出。发送失败时 worker 将错误写入 Orca 插件日志。队列在内存中，发送失败的批次和超出队列容量的事件会丢弃。
