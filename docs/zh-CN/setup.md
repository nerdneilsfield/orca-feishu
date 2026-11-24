[English](../en/setup.md) | **简体中文**

# 设置指南

本页从零开始：创建飞书/Lark 应用，在 `orcad` 所在的机器上运行 orca-feishu，完成第一次对话。每项设置、命令和限制见[参考](./reference.md)。

飞书和 Lark 是同一个产品的两个名字，国内叫飞书，国际叫 Lark。步骤相同，只有开发者后台的地址和 `FEISHU_DOMAIN` 不同。

## 开始之前

- 运行 orca-feishu 的机器上装了 Orca，并且 `orcad` 在运行。`orcad` 会把 CLI 登记在 `~/.orca/cli/bin/orca-ide`，可以用 `~/.orca/cli/bin/orca-ide status --json` 确认。Orca 桌面端不需要开着。
- 同一台机器上有 Node.js 22 或更高版本和 npm。
- 有能创建自建应用（企业自建应用）的飞书或 Lark 账号。如果组织审核应用发布，第 6 步发布的版本需要管理员批准。

## 1. 创建应用

下面的后台菜单名取自官方英文文档，控制台改版后个别名称可能略有不同。

1. 打开开发者后台，创建一个自建应用：
   - 飞书：<https://open.feishu.cn/app>
   - Lark：<https://open.larksuite.com/app>
2. 在 **Basic Information > Credentials and Basic Information**（凭证与基础信息）里复制 **App ID** 和 **App Secret**。App Secret 等同于密码，不要提交到仓库，也不要贴进聊天。
3. 在 **Application Capabilities > Add Application Capabilities**（添加应用能力）里添加 **Bot**（机器人）能力。

## 2. 开通权限

在 **Development Configuration > Permission Management > API Permissions**（权限管理）里，开通下面两项应用级权限：

| 权限 | 用途 |
| --- | --- |
| `im:message.p2p_msg:readonly` | 读取用户发给机器人的私聊消息 |
| `im:message:send_as_bot` | 以应用身份发送消息 |

orca-feishu 还会修改它已经发出的卡片，例如把选择卡改成“当前终端”卡。更新卡片的接口接受 `im:message`、`im:message:send_as_bot`、`im:message:update` 中任意一项，所以 `im:message:send_as_bot` 已经够用。飞书只允许更新 14 天内发出的消息，同一条消息每秒最多更新 5 次。

只服务私聊，不需要群聊权限。

## 3. 查找你的 open_id

orca-feishu 只回应一个用户，用 open_id 识别。open_id 以 `ou_` 开头，并且属于某一个应用：同一个人在另一个应用里的 open_id 不同。以 `cli_` 开头的是 App ID，不是 open_id。

1. 打开 [API Explorer](https://open.feishu.cn/api-explorer)。
2. 搜索 **发送消息** 接口。在 **Query Parameters** 标签页把 `user_id_type` 设为 `open_id`，选择 **Copy open_id**。
3. 在弹出的组织架构里选中自己，选择 **Copy Member ID**。
4. 确认取到的值以 `ou_` 开头。

也可以调用 **通过邮箱或手机号获取用户 ID** 接口，它需要额外的权限 `contact:user.id:readonly`。

## 4. 安装并启动

在运行 `orcad` 的机器上：

```bash
git clone https://github.com/nerdneilsfield/orca-feishu.git
cd orca-feishu
npm install
```

在启动进程的 shell 里设置变量：

```bash
export FEISHU_APP_ID=<App ID>
export FEISHU_APP_SECRET=<App Secret>
export FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

下面几项只在需要时设置：

- Lark：`FEISHU_DOMAIN=lark`。不设置就连接飞书。
- CLI 不在 `~/.orca/cli/bin/orca-ide`：`ORCA_CLI=<路径>`。
- 想把状态文件放在别处：`STATE_FILE=<路径>`。

前台启动：

```bash
npm start
```

日志先出现 `startup.config.loaded`，飞书/Lark 连接建立后出现 `startup.ready`。缺少必填变量时日志是 `missing required env: …`，进程以状态码 1 退出。

启动时如果连不上 Orca，进程照常启动，卡片上显示“Orca 未连接”，等某次轮询成功后恢复。

## 5. 打开长连接并订阅

orca-feishu 自己建立 WebSocket 长连接来接收事件和卡片点击，所以不需要公网地址。后台只有在有客户端连着的时候才允许保存“长连接”订阅方式，因此这一步要在进程启动之后做。

1. 在 **Development Configuration > Events and Callbacks > Event Configuration**（事件配置）里，把 **Subscription Method**（订阅方式）设为 **Receive events using long connection**（使用长连接接收事件），保存。
2. 在 **Added Events**（已添加事件）里添加 **Receive message**（接收消息，`im.message.receive_v1`）。
3. 在同一页面的 **Callback Configuration**（回调配置）里，把订阅方式设为 **Receive callbacks using long connection**（使用长连接接收回调），保存。
4. 在 **Subscribed Callbacks**（已订阅回调）里添加 **Card callback interaction**（卡片回传交互，`card.action.trigger`）。

没有这个回调时，文字消息正常，卡片按钮点了没有反应。

## 6. 发布

权限、事件和回调的改动要发布新版本才生效。在 **Application Publishing > Version Management and Publishing**（版本管理与发布）里选择 **Create Version**（创建版本），填写信息并申请发布。如果需要管理员审核，等批准后再继续。

## 7. 第一次对话

1. 在飞书/Lark 里打开和机器人的私聊，发任意文字。这条消息不会被转发。
2. 收到标题为“Orca · 选择 workspace”的卡片，列出 Orca 里的 workspace，每页五个。
3. 点某个 workspace 的 **展开**，卡片变成它的终端列表。点某个终端的 **切换**，卡片变成“Orca · 当前终端”。
4. 发一条文字。机器人回复“Orca 已受理（非任务完成），进展将在回复卡显示。”，这段文字出现在该终端里。
5. 回复卡跟着这一轮更新。agent 结束时，机器人发“`<终端标题>` · 已完成”，回复卡显示最终回答。

想直接在聊天里开一个 agent，在终端列表上点 **启动 agent**；只要一个普通 shell，点 **新开终端**。全部卡片见[参考](./reference.md#卡片与按钮)。

收不到卡片时见[排错](#排错)。

## 用 systemd 常驻运行

在 Linux 上，可以用 systemd 用户服务让进程常驻，失败后自动重启。密钥放在只有你能读的文件里，先建文件并设为 600，再写内容：

```bash
mkdir -p ~/.config/orca-feishu
touch ~/.config/orca-feishu/env
chmod 600 ~/.config/orca-feishu/env
```

编辑该文件，填入你的值：

```ini
FEISHU_APP_ID=<App ID>
FEISHU_APP_SECRET=<App Secret>
FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

`EnvironmentFile=` 读的是普通的 `KEY=value` 行，不要写 `export`，也不要加引号。`FEISHU_DOMAIN=lark` 和第 4 步里的其他变量写进同一个文件。

创建 `~/.config/systemd/user/orca-feishu.service`：

```ini
[Unit]
Description=orca-feishu: 在飞书里遥控 Orca 的 agent

[Service]
WorkingDirectory=%h/orca-feishu
EnvironmentFile=%h/.config/orca-feishu/env
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

需要按你的机器改两处：`WorkingDirectory` 是代码目录，`ExecStart` 要写 npm 的绝对路径（`command -v npm`）。`%h` 是你的家目录。systemd 不读你的 shell 配置，如果 Node 是用版本管理器装的，很可能还要在单元里加一行 `PATH`。这是推断，没有在这里测试过。

启动并查看日志：

```bash
systemctl --user daemon-reload
systemctl --user enable --now orca-feishu.service
journalctl --user -u orca-feishu.service -f
```

orca-feishu 不必等 `orcad` 先启动。Orca 连不上时卡片显示“Orca 未连接”，某次轮询成功后自动恢复。

用户服务通常在你最后一个登录会话结束时停止。`loginctl enable-linger` 的作用是让它在没有登录会话时继续运行。这一点没有验证过，本指南没有在任何系统上测试。

停止 orca-feishu 不会停掉 agent，因为 agent 跑在 `orcad` 里。orca-feishu 停着的时候结束的轮次，不会有提醒。

## 可选：机器人菜单

可以在开发者后台给机器人加菜单项，点击后发出一条文字命令。菜单名直接写命令，动作选 **发送文字消息**：

| 菜单名 | 动作 |
| --- | --- |
| `/sessions` | 发送文字消息 |
| `/history` | 发送文字消息 |
| `/help` | 发送文字消息 |

部分控制台版本发出的消息就是菜单名，没有单独的内容字段；如果你的版本有，就填同样的命令。改完要发布新版本。orca-feishu 不读取菜单事件，这些文字和普通私聊消息走同一条路径。

## 日常使用

- **发 prompt：** 绑定终端后，任何文字都进入该终端。agent 忙时怎么处理由 `/behavior` 决定，见[参考](./reference.md#忙时的处理)。
- **换终端：** 发 `/sessions`，或点任意导航行上的 **选择终端**。
- **看绑定：** 发 `/status`。
- **总览：** 发 `/overview`。
- **回答提示：** agent 等输入时会出现“Orca · 需要处理”卡，显示终端画面。先看清再按，按键会原样发进终端。
- **在宿主机上跑命令：** 发 `/shell <命令>`。
- **其他终端：** 没绑定的终端结束一轮或在等你操作时，会来一张短卡，上面有 **切到这个终端**。

只转发文字和富文本消息，其他类型的消息被忽略，没有回复。

## 排错

先看日志：systemd 下用 `journalctl --user -u orca-feishu.service`，否则看运行 `npm start` 的终端。

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 退出，日志 `missing required env: …` | 启动进程的环境里没有这些变量 | 在该 shell 里 export，或修正 `EnvironmentFile=`，再启动。 |
| 退出，日志 `state file is corrupt` | 状态文件不是合法 JSON，或是格式不同的旧版本写的 | 用 `mv` 把它挪开再启动。绑定会丢失，需要重新选终端。 |
| 退出，日志 `could not resolve bot identity` 或其他飞书/Lark 错误 | App ID 或 App Secret 错误、没开 Bot 能力，或 `FEISHU_DOMAIN` 与账号不符 | 检查两个值和 Bot 能力。Lark 账号要设 `FEISHU_DOMAIN=lark`。 |
| 进程在运行，但发消息没有回复 | 版本没发布、没订阅 `im.message.receive_v1`、订阅方式不是长连接，或发送者不是 `FEISHU_OWNER_OPEN_ID` | 重查第 5、6 步。日志里 `feishu.message.rejected` 且 `reason` 为 `sender_not_allowed`，说明 open_id 不对。 |
| 卡片能收到，按钮没反应 | 没订阅 `card.action.trigger`，或订阅方式不是长连接 | 重查第 5 步的第 3、4 项。 |
| 选择卡显示“Orca 未连接，操作不可用” | `orca-ide` CLI 跑不起来，或 `orcad` 没在运行 | 以运行 orca-feishu 的用户执行 `~/.orca/cli/bin/orca-ide status --json`。CLI 在别处就设 `ORCA_CLI`。 |
| 机器人回复“Orca 未连接，消息未发送” | 最近一次轮询 Orca 失败 | 确认 `orcad` 在运行。下一次轮询成功后会自动恢复。 |
| 机器人回复“当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。” | 终端已关闭，或 `orcad` 重启过 | 用 `/sessions` 重新选终端。 |
| 机器人回复“发送结果不确定，请到 Orca 核对，未自动重发” | 发送已经尝试，但没拿到明确结果 | 到 Orca 里看终端，自己决定要不要再发。 |
| 提示“卡片已过期，请重新打开” | 点了旧卡片上的按钮 | 发 `/sessions` 或 `/status` 拿一张新卡。 |
| 提示“提示已变化，请看最新的卡” | 按键卡发出之后，终端的提示变了 | 用最新的那张卡。 |

日志里没有 App Secret，也没有你发的 prompt 正文。错误行会带底层库的错误信息，分享日志前先看一遍。

## 卸载

按 Ctrl-C 停掉进程，或者停用并删除服务：

```bash
systemctl --user disable --now orca-feishu.service
rm ~/.config/systemd/user/orca-feishu.service
```

停止 orca-feishu 不影响 Orca 里的任何 agent 和终端。它也不会删除状态文件和旁边的 `jobs/` 目录，需要的话自己删除 `~/.orca-feishu/`。

## 飞书官方文档

下面的页面由飞书维护，可能会变。

- [应用配置说明](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US)：机器人、权限、事件和回调的配置。
- [如何获取 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
- [更新已发送的消息卡片](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch)：权限和更新限制。
- [卡片回调通信](https://open.feishu.cn/document/feishu-cards/card-callback-communication)：3 秒响应限制。
