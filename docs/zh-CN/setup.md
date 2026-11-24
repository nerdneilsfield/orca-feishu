[English](../en/setup.md) | **简体中文**

# 设置与使用

本页讲如何创建和配置飞书应用，在运行 `orcad` 的机器上启动 orca-feishu，并发出第一条消息。每项设置、命令和限制的完整说明见[参考](./reference.md)。

飞书（Feishu）和 Lark 是同一产品的两个名字：中国版叫飞书，国际版叫 Lark。两者的步骤相同，只有开发者后台的地址和一个配置变量不同，文中会单独说明。

## 开始前

你需要：

- 在要运行 orca-feishu 的机器上安装 Orca，并且 `orcad` 正在运行。`orcad` 会把 CLI 登记在 `~/.orca/cli/bin/orca-ide`。orca-feishu 不需要 Orca 桌面端开着。
- 该机器上的 Node.js 22 或更高版本，以及 npm。
- 一个能创建自建应用（企业自建应用）的飞书或 Lark 账号。如果组织限制应用发布，需要管理员批准应用版本。
- 能为进程设置环境变量的方式：一个 shell，或者一个服务单元。

## 1. 创建飞书应用

下面的后台菜单名称取自飞书官方英文文档。控制台改版后，个别名称可能略有不同。

1. 打开开发者后台，创建一个**自建应用**（企业自建应用）：
   - 飞书（中国）：<https://open.feishu.cn/app>
   - Lark（国际）：<https://open.larksuite.com/app>
2. 在 **Basic Information > Credentials and Basic Information**（凭证与基础信息）里复制 **App ID** 和 **App Secret**。App Secret 相当于密码，不要提交到代码仓库，也不要粘贴到聊天里。
3. 在 **Application Capabilities > Add Application Capabilities**（添加应用能力）里加上 **Bot**（机器人）能力。

## 2. 开通权限

在 **Development Configuration > Permission Management > API Permissions**（权限管理）里开通以下应用身份权限：

| 权限 | 用途 |
| --- | --- |
| `im:message.p2p_msg:readonly` | 读取用户发给机器人的私聊消息 |
| `im:message:send_as_bot` | 以应用身份发送消息 |

桥还会更新它已经发出的卡片，例如把终端选择卡改成“当前终端”卡。更新接口接受 `im:message`、`im:message:send_as_bot`、`im:message:update` 中的任意一个，所以 `im:message:send_as_bot` 已经够用。飞书限制：只能更新 14 天内发出的消息，并且同一条消息每秒最多更新 5 次。

桥只处理私聊，不需要任何群聊权限。

## 3. 取得你的 open_id

桥只响应一个用户，用 open_id 识别。open_id 以 `ou_` 开头，并且与应用绑定：同一个人在不同应用里的 open_id 不同。以 `cli_` 开头的是 App ID，不是 open_id。

1. 打开 [API Explorer](https://open.feishu.cn/api-explorer)。
2. 搜索 **发送消息** 接口。在 **Query Parameters** 标签页把 `user_id_type` 设为 `open_id`，然后选择 **Copy open_id**。
3. 在打开的组织架构里选中自己，选择 **Copy Member ID**。
4. 确认取到的值以 `ou_` 开头。

也可以调用 **通过邮箱或手机号获取用户 ID** 接口，这需要额外的权限 `contact:user.id:readonly`。

## 4. 获取代码并设置环境变量

在运行 `orcad` 的机器上克隆仓库，并安装依赖：

```bash
git clone <仓库地址> orca-feishu
cd orca-feishu
npm install
```

在将要启动桥的 shell 里设置必填变量：

```bash
export FEISHU_APP_ID=<你的 App ID>
export FEISHU_APP_SECRET=<你的 App Secret>
export FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

把每个 `<…>` 占位符换成前面步骤取到的值。只有在适用时才设置更多变量：

- Lark（国际版）：`FEISHU_DOMAIN=lark`。不设置时，桥连接的是中国版飞书。
- `orcad` 把 CLI 装在 `~/.orca/cli/bin/orca-ide` 以外的位置：`ORCA_CLI=<orca-ide 的路径>`。
- 想把状态文件放在 `~/.orca-feishu/state.json` 以外的位置：`STATE_FILE=<路径>`。

在前台启动桥：

```bash
npm start
```

日志先出现 `startup.config.loaded`，飞书连接建立后出现 `startup.ready`。缺少必填变量时，日志会显示 `missing required env: …`，进程以退出码 1 结束。要长期运行，见[用 systemd 用户服务运行](#用-systemd-用户服务运行)。

启动时如果读不到 Orca，桥仍会启动。在轮询成功之前，卡片会显示“Orca 未连接”。

## 5. 建立长连接并配置订阅

桥通过长连接的 WebSocket 接收事件和卡片回调，所以不需要公网地址。飞书只允许在客户端连上的时候保存长连接的订阅方式，因此这一步放在桥运行之后。

1. 在 **Development Configuration > Events and Callbacks > Event Configuration**（事件与回调）里，把 **Subscription Method**（订阅方式）设为 **Receive events using long connection**（使用长连接接收事件），然后保存。
2. 在 **Added Events**（已添加的事件）里添加 **Receive message**（接收消息，`im.message.receive_v1`）。
3. 在同一页的 **Callback Configuration**（回调配置）里，把 **Subscription Method** 设为 **Receive callbacks using long connection**（使用长连接接收回调），然后保存。
4. 在 **Subscribed Callbacks**（已订阅的回调）里添加 **Card callback interaction**（卡片回调交互，`card.action.trigger`）。

没有这个回调时，文字消息仍然可用，但卡片上的按钮没有反应。

## 6. 发布应用

权限、事件和回调的改动只在发布新的应用版本后生效。在 **Application Publishing > Version Management and Publishing**（版本管理与发布）里选择 **Create Version**（创建版本），填写版本信息并申请发布。组织要求管理员审核时，等审核通过后再继续。

## 7. 发出第一条消息

1. 在飞书或 Lark 里找到你的机器人，打开和它的私聊。
2. 发送任意文字消息。这条消息不会被转发到任何地方。
3. 出现标题为“Orca · 选择 workspace”的卡片，列出 Orca 已知的 workspace，每页 5 个。
4. 点某个 workspace 的**展开**，卡片列出它的终端。点一个终端的**切换**，卡片变成“Orca · 当前终端”。
5. 发送一条文字消息。机器人回复“Orca 已受理（非任务完成），进展将在回复卡显示。”，这段文字出现在该终端里。
6. 回复卡跟随轮次更新。agent 完成后，机器人发送“`<终端标题>` · 已完成”，回复卡显示最终回答。

要从聊天里启动 agent，可以在终端卡上点**新开终端**或**启动 agent**。见[参考](./reference.md#卡片)。

如果没有收到卡片，见[排错](#排错)。

## 用 systemd 用户服务运行

在 Linux 上，可以用 systemd 用户服务让桥常驻，失败后自动重启。把环境变量放进只有当前用户能读的文件里。先创建权限为 600 的文件，再用编辑器打开它：

```bash
mkdir -p ~/.config/orca-feishu
touch ~/.config/orca-feishu/env
chmod 600 ~/.config/orca-feishu/env
```

在文件里写入，并替换成你的值：

```ini
FEISHU_APP_ID=<你的 App ID>
FEISHU_APP_SECRET=<你的 App Secret>
FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

`EnvironmentFile=` 读取的是 `KEY=value` 形式的行，不要写 `export`，也不要加引号。第 4 节里的 `FEISHU_DOMAIN=lark` 等其他变量也写进同一个文件。

创建 `~/.config/systemd/user/orca-feishu.service`：

```ini
[Unit]
Description=orca-feishu：在飞书里遥控 Orca 终端

[Service]
WorkingDirectory=%h/orca-feishu
EnvironmentFile=%h/.config/orca-feishu/env
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

按你的系统调整三个路径：`WorkingDirectory` 是仓库所在的目录，`ExecStart` 里的 npm 要写绝对路径（用 `command -v npm` 查看）。`%h` 表示你的家目录。然后启动服务：

```bash
systemctl --user daemon-reload
systemctl --user enable --now orca-feishu.service
journalctl --user -u orca-feishu.service -f
```

桥不需要排在 `orcad` 之后启动。Orca 还没起来时，桥显示“Orca 未连接”，Orca 能响应后自动恢复。要让用户服务在退出登录后继续运行，可以用 `loginctl enable-linger` 开启 lingering；这是 systemd 的设置，本指南没有在你的系统上验证过。

停止或重启桥不会停止 agent，因为 agent 运行在 `orcad` 里。桥停止期间结束的轮次不会有提醒。

## 可选：配置机器人菜单

在飞书开发者后台配置三个机器人菜单项。菜单名称就是命令本身，动作选择**发送文本消息**：

| 菜单名称 | 动作 |
| --- | --- |
| `/sessions` | 发送文本消息 |
| `/history` | 发送文本消息 |
| `/help` | 发送文本消息 |

有些版本的控制台会直接发送菜单名称，并且没有单独的消息内容字段。如果控制台提供了单独的文本字段，按实际界面填写，命令文本保持一致。按控制台要求保存并发布应用版本。桥不修改这些设置，也不处理原始的菜单事件；菜单发来的文字走普通私聊的路径。

机器人菜单在真机上的行为，可参考 [Pairlet 菜单配置说明](https://github.com/heypandax/pairlet/blob/main/docs/FEISHU-BOT-MENU.md)。

## 日常使用

- **发送提示词**：绑定了终端时，任何文字消息都会发到该终端。agent 忙的时候，新消息默认排队，见参考中的 `/behavior`。
- **选择终端**：发 `/sessions`，或在当前终端卡上点**选择终端**。
- **查看绑定**：发 `/status`。
- **总览**：发 `/overview`，查看 Orca 的状态、宿主机，以及每个 workspace 和 agent。
- **帮助**：发 `/help`。没有绑定终端时也能用。
- **读历史**：发 `/history` 看最近 10 条，再发 `/history more` 看更早的。
- **回答提示**：agent 等待按键时，“Orca · 需要处理”卡会显示终端画面。按画面要求的键即可。按之前先看清画面，桥会原样发送按键。
- **在宿主机上运行命令**：发 `/shell <命令>`。命中确认清单的命令会先询问，见[参考](./reference.md#shell-命令)。
- **其他终端**：你没有选的终端轮次结束或开始等待按键时，会出现一张短卡，带**切到这个终端**按钮。

只转发文字消息和富文本消息，其他类型的消息会被忽略。

## 排错

先看桥的日志。用 systemd 时执行 `journalctl --user -u orca-feishu.service`；否则看运行 `npm start` 的那个终端。

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 进程以 `missing required env: …` 退出 | 变量没有进入启动进程的环境 | 在启动它的 shell 里导出，或修正 `EnvironmentFile=`，然后重新启动。 |
| 进程以 `state file is corrupt` 退出 | 状态文件不是合法的 JSON，或者是 Paseo 版写出的 | 用 `mv` 把文件挪开再启动。绑定会丢失，需要重新选择终端。删除文件前先保留一份副本。 |
| 进程以 `could not resolve bot identity` 或类似的飞书错误退出 | App ID 或 App Secret 错误，Bot 能力未开启，或 `FEISHU_DOMAIN` 与账号不匹配 | 检查这两个值和 Bot 能力。Lark 账号要设置 `FEISHU_DOMAIN=lark`。 |
| 桥在运行，但消息没有回复 | 应用版本未发布，没有订阅 `im.message.receive_v1`，订阅方式不是长连接，或发送者不是 `FEISHU_OWNER_OPEN_ID` | 重新核对第 5、6 节。日志出现 `feishu.message.rejected`，且 `reason` 为 `sender_not_allowed`，说明 open_id 不对。 |
| 卡片能收到，但按钮没有反应 | 没有添加 `card.action.trigger` 回调，或它的订阅方式不是长连接 | 重新核对第 5 节的第 3、4 步。 |
| 选择卡显示“Orca 未连接，操作不可用” | 桥无法运行 `orca-ide` CLI，或 `orcad` 没有运行 | 确认运行桥的用户能执行 `~/.orca/cli/bin/orca-ide status --json`。CLI 不在默认位置时设置 `ORCA_CLI`。 |
| 机器人回复“Orca 未连接，消息未发送” | 上一次轮询失败了 | 确认 `orcad` 在运行。下一次轮询成功后桥会自动恢复。 |
| 机器人回复“当前终端不可用（不存在或已关闭）” | 终端已关闭，或 `orcad` 重启过 | 用 `/sessions` 重新选择终端。 |
| 机器人回复“发送结果不确定，请到 Orca 核对，未自动重发” | 已尝试发送，但没有得到明确的结果 | 在 Orca 里查看该终端，决定是否重新发送。 |
| 卡片提示“卡片已过期，请重新打开” | 你点了一张旧卡 | 发 `/sessions` 或 `/status` 拿到当前的卡。 |
| 按键卡提示“提示已变化，请看最新的卡” | 卡片发出后，终端的提示已经变了 | 使用最新的按键卡。 |

日志不写入 App Secret、转发的提示词正文，也不写错误的完整请求正文。错误行里会包含底层库的错误信息，分享日志前请先检查。

## 卸载

停止进程（Ctrl-C），或者停止并禁用服务：

```bash
systemctl --user disable --now orca-feishu.service
rm ~/.config/systemd/user/orca-feishu.service
```

停止桥会关闭它的飞书连接，不影响 Orca 里的任何 agent 或终端。状态文件和它旁边的 `jobs/` 目录不会被删除。要删除它们，请在确认之后自己删除 `~/.orca-feishu/`。

## 延伸阅读

以下页面来自本项目之外，内容可能随时变化。

- 飞书：[应用配置说明](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US)，机器人、权限、事件和回调的官方步骤。
- 飞书：[如何获取 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)。
- 飞书：[更新已发送的消息卡片](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch)，包括权限列表和更新限制。
- 飞书：[卡片回调通信](https://open.feishu.cn/document/feishu-cards/card-callback-communication)，包括 3 秒响应限制。
- OpenClaw：[飞书设置](https://docs.openclaw.ai/channels/feishu/setup)，另一个 agent 网关的飞书机器人设置，说明了飞书与 Lark 的选择。
- AstrBot：[接入飞书](https://docs.astrbot.app/platform/lark.html)，附截图的中文教程，确认中国版和国际版都支持长连接。
