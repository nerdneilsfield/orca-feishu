<p align="center">
  <img src="../assets/logo.zh-CN.svg" alt="orca-feishu：在飞书里遥控 Orca 终端中的 agent" width="480">
</p>

[English](../../README.md) | **简体中文**

# orca-feishu

人不在电脑前，也能在飞书（Feishu/Lark）私聊里遥控 [Orca](https://github.com/stablyai/orca) 终端里运行的编程 agent：选 workspace 和终端，发提示词，在手机上看回复，按键回答等待输入的提示，轮次结束时收到通知，还能在宿主机上运行命令。

orca-feishu 是一个独立的 Node 进程。它和 Orca 的无窗口运行时 `orcad` 跑在同一台机器上，通过 `orca-ide` CLI 操控它。Orca 桌面端不需要开着。

> **状态：** 实验性。Orca 一侧已经对真实的 `orcad` 跑过，飞书一侧用的是替身。飞书一侧（真实应用、真实消息、卡片按钮）在这个版本里还没有端到端跑过。

## 能做什么

- 用卡片列出 workspace 和它的终端。选中一个终端后，你的文字消息都发到它那里。
- 在聊天里新开终端、在终端里启动 agent CLI（claude、codex 等）、新建 workspace、关闭终端。
- agent 工作时，一张回复卡持续更新；轮次结束时，发一条简短的通知。
- agent 等待输入时，显示终端画面和按键按钮：数字、方向键、Tab、Enter、Esc、y、n。
- agent 忙的时候发来的消息进入队列，每个轮次只发一条。
- 你没有选的终端轮次结束或等待输入时，会提醒你，并带一个切换到它的按钮。
- 用 `/shell` 在宿主机上运行命令；危险命令会先要求确认一次。
- 只接受唯一授权用户在私聊里发来的消息和卡片点击。
- 通过同一个配置项，同时支持中国版飞书（Feishu）和国际版 Lark。

## 适用场景

你在服务器上用 `orcad` 运行编程 agent。离开电脑时，agent 会继续工作，但你无法在手机上回答它的提示，也不知道轮次什么时候结束。orca-feishu 把一个飞书机器人接到 `orcad` 上，聊天消息就能到达你选中的那个终端。

它只是远程遥控，不是新的 agent 运行时。只有你要求时，它才会打开或关闭终端。机器人的回复和卡片文案是中文。0.3 版支持一个 Orca 运行时、一个机器人、一个授权用户。

## 安装

需要：

- 本机运行着 `orcad`。Orca 启动时会把 CLI 登记在 `~/.orca/cli/bin/orca-ide`。
- Node.js 22 或更高版本，以及 npm。
- 一个飞书或 Lark 自建应用。[设置与使用](setup.md)有完整步骤。

```bash
git clone <仓库地址> orca-feishu
cd orca-feishu
npm install
```

入口通过 `tsx` 运行，`npm install` 会装好它。没有构建步骤。

## 快速开始

先按[设置与使用](setup.md)完成应用配置。然后：

1. 在将要启动桥的 shell 里导出必填变量。要用服务运行的话，把它们写进环境文件，见[设置与使用](setup.md#用-systemd-用户服务运行)。

   ```bash
   export FEISHU_APP_ID=<你的 App ID>
   export FEISHU_APP_SECRET=<你的 App Secret>
   export FEISHU_OWNER_OPEN_ID=<你的 open_id，以 ou_ 开头>
   ```

2. 启动桥。

   ```bash
   npm start
   ```

   日志里出现 `startup.ready`，表示桥已连上飞书。

3. 在私聊里给机器人发任意文字。会出现“Orca · 选择 workspace”卡片，这条消息不会被转发。
4. 展开一个 workspace，选中一个终端，然后发送文字。发 `/help` 查看命令列表。

配置只在启动时读取一次。改了变量之后，停止进程再重新启动。

缺少必填变量时，进程会输出 `missing required env: …`，并以退出码 1 结束。

## 配置

| 变量 | 必填 | 默认值 | 作用 |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | 是 | 无 | 飞书应用的 App ID |
| `FEISHU_APP_SECRET` | 是 | 无 | 飞书应用的 App Secret |
| `FEISHU_OWNER_OPEN_ID` | 是 | 无 | 唯一授权用户的 open_id |
| `FEISHU_DOMAIN` | 否 | `feishu` | `feishu` 为中国版，`lark` 为国际版，或填完整 URL 用于私有部署 |
| `ORCA_CLI` | 否 | `~/.orca/cli/bin/orca-ide` | `orca-ide` CLI 的路径 |
| `STATE_FILE` | 否 | `~/.orca-feishu/state.json` | 绑定、队列等状态文件。shell 任务的文件放在它旁边的 `jobs/` 里 |

[参考](reference.md)列出了每个变量、命令、卡片和限制。

## 文档

- [设置与使用](setup.md)：创建飞书应用、启动桥、用 systemd 用户服务运行、发出第一条消息。
- [参考](reference.md)：配置、聊天命令、卡片、消息处理规则、状态文件、日志和已知限制。
- 问题请在本仓库的 issue 列表里反馈。

## 开发

```bash
npm install
npm run typecheck
npm test
```

测试使用假的 Orca 和飞书端口，只检查逻辑。它们不能代替在真实应用和真实 `orcad` 上的端到端运行。

## 许可证

MIT。见 [LICENSE](../../LICENSE)。
