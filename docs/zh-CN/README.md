<p align="center">
  <img src="../assets/logo.zh-CN.svg" alt="orca-feishu：在飞书里遥控 Orca 的 agent" width="480">
</p>

[English](../../README.md) | **简体中文**

# orca-feishu

orca-feishu 是一个 Node 进程，让你在飞书或 Lark 的私聊里遥控 [Orca](https://github.com/stablyai/orca) 终端中运行的 agent（claude、codex 等）。

## 为什么做它

Orca 桌面端常装在笔记本上，笔记本多数时候是合上的；而 workspace 和 agent 跑在服务器上的 `orcad`（Orca 的无窗口运行时）里。orca-feishu 跑在这台服务器上，与 `orcad` 同机，通过 `orca-ide` CLI 操控 Orca，所以笔记本合盖也能用。你可以用手机看 agent 在做什么、回答它的提问、安排下一个任务。

## 功能

- 把 workspace 和终端列成卡片。选定一个终端后，你发的文字就进入这个终端。
- 在聊天里新开终端、启动 agent CLI（claude、codex 等）、新建 workspace、关闭终端。
- 每一轮对话维护一张回复卡，agent 工作时持续更新，结束后发一条简短提醒。
- agent 等待输入时，给出终端画面和按键按钮：1 到 4、方向键、Tab、Enter、y、n、Esc。
- agent 忙的时候收到新消息，有三种处理方式：排队、直接发入、先打断再发。
- 没有绑定的终端结束一轮或在等你操作时通知你，并带一个切换按钮。
- `/history` 看最近的对话，`/overview` 看 Orca 和宿主机状态，`/shell` 在宿主机上跑命令，危险命令先确认。
- 只服务一个飞书/Lark 用户，只在私聊中响应。飞书（国内）和 Lark（国际）都支持。

> **状态：** 实验性。Orca 一侧已在真实的 `orcad` 上跑通，飞书/Lark 连接用的是替身。飞书/Lark 一侧（真实应用、真实消息、卡片按钮）还没有完整跑过。

## 前提条件

- 一台装了 Orca、并且 `orcad` 正在运行的机器。Orca 桌面端不必开着。
- Node.js 22 或更高版本，以及 npm。
- 一个能创建自建应用的飞书或 Lark 账号，以及应用的 App ID、App Secret 和你自己的 open_id。

## 快速开始

```bash
git clone https://github.com/nerdneilsfield/orca-feishu.git
cd orca-feishu
npm install

export FEISHU_APP_ID=<App ID>
export FEISHU_APP_SECRET=<App Secret>
export FEISHU_OWNER_OPEN_ID=<你的 open_id>
# 仅 Lark（国际版）：export FEISHU_DOMAIN=lark

npm start
```

然后在私聊里给机器人发任意一条消息，它会回一张选择 workspace 的卡片。创建飞书/Lark 应用、权限、事件订阅和 systemd 部署见[设置指南](setup.md)。

## 配置

| 变量 | 必填 | 默认值 | 作用 |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | 是 | | 飞书/Lark 应用的 App ID |
| `FEISHU_APP_SECRET` | 是 | | 应用的 App Secret |
| `FEISHU_OWNER_OPEN_ID` | 是 | | 机器人唯一服务的用户的 open_id |
| `FEISHU_DOMAIN` | 否 | 飞书（国内） | `lark` 表示 Lark；私有部署填完整 URL |
| `ORCA_CLI` | 否 | `~/.orca/cli/bin/orca-ide` | `orca-ide` CLI 的路径 |
| `STATE_FILE` | 否 | `~/.orca-feishu/state.json` | 状态文件的位置 |

每个变量、命令、卡片和限制的完整说明见[参考](reference.md)。

## 文档

- [设置指南](setup.md)：飞书/Lark 应用、安装、systemd、第一次对话、排错。
- [参考](reference.md)：配置、命令、卡片、队列规则、状态文件、已知限制。

## 衍生自

orca-feishu 衍生自 [paseo-feishu](https://github.com/nerdneilsfield/paseo-feishu)。它保留了聊天交互，替换了下面的全部实现。

## 许可证

MIT，见 [LICENSE](../../LICENSE)。
