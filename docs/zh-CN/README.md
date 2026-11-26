<p align="center">
  <img src="../assets/logo.zh-CN.svg" alt="orca-feishu：在飞书里遥控 Orca 的 agent" width="480">
</p>

[English](../../README.md) | **简体中文**

# orca-feishu

orca-feishu 是一个独立的 Node 进程。它和 Orca IDE 的无窗口运行时 `orcad` 跑在同一台机器上，让一个飞书或 Lark 用户在私聊里遥控 [Orca](https://github.com/stablyai/orca) 里的 agent：选 workspace 和会话，发提示词，看回复，回答 agent 的审批和提问，在一轮结束时收到提醒，并在宿主机上执行 shell 命令。

它面向这样的用法：workspace 和 agent 放在服务器的 `orcad` 里，Orca 桌面端装在经常合盖的笔记本上。orca-feishu 不依赖桌面端在线。

> **状态：** 实验性。终端形态在真实的 `orcad` 上跑通过，Chat 形态的接口在 Orca 1.4.268 上实测过；飞书/Lark 一侧的连接用的是替身，真实应用、真实消息和卡片按钮还没有完整跑过。

## 两种 agent 形态

orca-feishu 能操控 Orca 里的两种 agent。选择卡把它们列在同一个 workspace 下，用法相同，差别在回复卡显示什么、怎么回答 agent 的提示。

| | 终端形态 | Chat 形态 |
| --- | --- | --- |
| agent 是什么 | 跑在 Orca 终端里的 agent CLI（claude、codex 等） | Orca 托管的结构化会话 |
| 怎么操控 | `orca-ide` CLI | CLI 加上 `orcad` 的 Unix socket RPC（无文档协议） |
| 回复卡 | 终端画面的最后 20 行 | 助手文本和工具调用 |
| agent 需要处理时 | 显示终端画面，用按键作答 | 审批和单选提问有选项按钮 |
| 取消 | 没有取消按钮 | 回复卡上有“取消”按钮，只取消这一轮 |
| 历史 | 最近 100 条 | 可以一直往前翻 |

Chat 形态依赖无文档的 RPC。RPC 不可用，或与当前 Orca 版本不兼容时，Chat 降为只读：仍能选中、看历史，但不能发消息、审批、取消和关闭。

## 前提条件

- 一台装了 Orca 且 `orcad` 正在运行的机器。Orca 桌面端不必开着。
- Node.js 22 或更高版本，以及 npm。
- 一个能创建企业自建应用的飞书或 Lark 账号。

## 最短安装路径

1. 在飞书/Lark 开发者后台创建企业自建应用，添加机器人能力，开通权限，取得 App ID、App Secret 和你自己的 open_id。步骤见[安装与部署](./setup.md#1-创建应用)。
2. 在运行 `orcad` 的机器上全局安装：

   ```bash
   npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/latest/download/orca-feishu.tgz
   ```

3. 设置环境变量并启动。使用 Lark（国际版）时再设 `ORCA_FEISHU_DOMAIN=lark`。也可以把变量写进文件，用 `orca-feishu --env-file <文件路径>` 读入。

   ```bash
   export ORCA_FEISHU_APP_ID=<App ID>
   export ORCA_FEISHU_APP_SECRET=<App Secret>
   export ORCA_FEISHU_OWNER_OPEN_ID=<你的 open_id>
   orca-feishu
   ```

4. 进程运行后，在开发者后台订阅长连接事件和卡片回调，并发布应用版本。步骤见[安装与部署](./setup.md#5-打开长连接并订阅)。
5. 在飞书/Lark 里和机器人私聊，发任意文字。机器人回复标题为“Orca · 选择 workspace”的卡片。

## 文档

- [安装与部署](./setup.md)：创建飞书/Lark 应用、安装、配置、第一次对话、systemd、升级。
- [使用指南](./usage.md)：按任务说明怎么选会话、发消息、回答提示、取消、看历史、管理终端和 Chat、跑 shell 命令。
- [参考](./reference.md)：环境变量、命令、卡片与按钮、队列规则、回复文案、状态文件、两种形态的差别、已知限制。
- [排错](./troubleshooting.md)：按症状查原因和处理办法。

## 衍生说明

orca-feishu 衍生自 [paseo-feishu](https://github.com/nerdneilsfield/paseo-feishu)。它保留了聊天一侧的交互，把下层换成了 Orca。本仓库地址是 <https://github.com/nerdneilsfield/orca-feishu>。

## 许可证

MIT。见 [LICENSE](../../LICENSE)。
