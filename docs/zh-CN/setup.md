[English](../en/setup.md) | **简体中文**

# 安装与部署

本文带你从零开始：创建飞书/Lark 应用，在 `orcad` 所在的机器上运行 orca-feishu，完成第一次对话，再把它交给 systemd 常驻运行。日常怎么用见[使用指南](./usage.md)，全部设置见[参考](./reference.md)，出了问题见[排错](./troubleshooting.md)。

飞书和 Lark 是同一个产品在国内和海外的两个名字，步骤相同，只有开发者后台的地址和 `ORCA_FEISHU_DOMAIN` 设置不同。

## 前提

- 运行 orca-feishu 的机器上装了 Orca，`orcad` 正在运行。`orcad` 启动时把 CLI 注册在 `~/.orca/cli/bin/orca-ide`。运行 `~/.orca/cli/bin/orca-ide status --json` 能返回状态，就说明 CLI 和 `orcad` 都可用。Orca 桌面端不必开着。
- 这台机器上装了 Node.js 22 或更高版本和 npm。
- 你有一个能创建企业自建应用的飞书/Lark 账号。如果组织要审核应用发布，第 6 步发布的版本需要管理员批准。

要使用 Chat 形态，不需要额外设置。orca-feishu 从 `~/.orca/orca-runtime.json` 读取 `orcad` 的 socket 地址和令牌。这个文件含有令牌，不要打开它，也不要把内容贴到任何地方。

## 1. 创建应用

为本项目单独创建一个飞书应用，不要和其他程序共用同一个应用的凭据。下面的后台菜单名称取自官方英文文档，后台改版后可能略有出入。

1. 打开开发者后台，创建企业自建应用：
   - 飞书：<https://open.feishu.cn/app>
   - Lark：<https://open.larksuite.com/app>
2. 在 **Basic Information > Credentials and Basic Information**（基础信息 > 凭证与基础信息）里复制 **App ID** 和 **App Secret**。App Secret 等同于密码：不要提交到仓库，也不要发进聊天。
3. 在 **Application Capabilities > Add Application Capabilities**（应用能力 > 添加应用能力）里添加 **Bot**（机器人）能力。

## 2. 开通权限

在 **Development Configuration > Permission Management > API Permissions**（开发配置 > 权限管理 > API 权限）里，以应用身份开通下面两项：

| 权限 | 用途 |
| --- | --- |
| `im:message.p2p_msg:readonly` | 读取发给机器人的私聊消息 |
| `im:message:send_as_bot` | 以应用身份发送消息 |

orca-feishu 还会修改自己发过的卡片，例如把选择卡改成“当前终端”。更新卡片的接口接受 `im:message`、`im:message:send_as_bot`、`im:message:update` 中的任意一项，所以 `im:message:send_as_bot` 已经够用。飞书只允许更新 14 天内发送的消息，同一条消息每秒最多更新 5 次。

orca-feishu 只服务私聊，不需要群聊权限。

## 3. 取得 open_id

orca-feishu 只回应一个用户，用 open_id 识别。open_id 以 `ou_` 开头，并且属于某一个应用：同一个人在另一个应用里的 open_id 不同。以 `cli_` 开头的是 App ID，不是 open_id。

1. 打开 [API Explorer](https://open.feishu.cn/api-explorer)。
2. 搜索 **Send message**（发送消息）接口。在 **Query Parameters**（查询参数）页，把 `user_id_type` 设为 `open_id`，选择 **Copy open_id**（复制 open_id）。
3. 在弹出的组织架构里选中你自己，选择 **Copy Member ID**（复制成员 ID）。
4. 确认复制到的值以 `ou_` 开头。

也可以调用 **Obtain user ID via email or mobile number**（通过邮箱或手机号获取用户 ID）接口，它需要额外开通 `contact:user.id:readonly` 权限。

## 4. 安装并启动

在运行 `orcad` 的机器上从最新的 GitHub Release 全局安装（需要 Node.js 22 或更高版本）：

```bash
npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/latest/download/orca-feishu.tgz
```

安装后得到命令 `orca-feishu`。`orca-feishu --help` 打印用法。要装某一个固定版本，用那个版本自己的附件：`npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/download/v<版本>/orca-feishu-<版本>.tgz`。

配置全部来自环境变量。必填的三项如下，可以在启动进程的 shell 里设置：

```bash
export ORCA_FEISHU_APP_ID=<App ID>
export ORCA_FEISHU_APP_SECRET=<App Secret>
export ORCA_FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

也可以把变量写进一个文件，用 `--env-file` 读入。文件每行一个 `KEY=value`，不带 `export`，也不带引号。把文件权限设为 600，因为里面有 App Secret：

```bash
orca-feishu --env-file <文件路径>
```

下面几项只在需要时设置：

- Lark：`ORCA_FEISHU_DOMAIN=lark`。不设置就连接飞书。
- CLI 不在 `~/.orca/cli/bin/orca-ide`：`ORCA_FEISHU_ORCA_CLI=<路径>`。
- `orcad` 的用户数据目录不是 `~/.orca`：`ORCA_USER_DATA_PATH=<目录>`。
- 想把状态文件放在别处：`ORCA_FEISHU_STATE_FILE=<路径>`。

每个变量的完整说明见[参考](./reference.md#环境变量)。在前台启动：

```bash
orca-feishu
```

日志先出现 `startup.config.loaded`，飞书/Lark 连接建立后出现 `startup.ready`。缺少必填变量时，日志是 `orca-feishu: missing required env: …`，进程以状态码 1 退出。

启动时如果连不上 Orca，进程仍然启动，卡片上显示“Orca 未连接”，等某次轮询成功后恢复。

## 5. 打开长连接并订阅

orca-feishu 自己建立 WebSocket 长连接来接收事件和卡片点击，所以不需要公网地址。后台只有在有客户端连着的时候才允许保存“长连接”订阅方式，因此这一步要在进程启动之后做。

1. 在 **Development Configuration > Events and Callbacks > Event Configuration**（事件配置）里，把 **Subscription Method**（订阅方式）设为 **Receive events using long connection**（使用长连接接收事件），保存。
2. 在 **Added Events**（已添加事件）里添加 **Receive message**（接收消息，`im.message.receive_v1`）。
3. 在同一页面的 **Callback Configuration**（回调配置）里，把订阅方式设为 **Receive callbacks using long connection**（使用长连接接收回调），保存。
4. 在 **Subscribed Callbacks**（已订阅回调）里添加 **Card callback interaction**（卡片回传交互，`card.action.trigger`）。

没有这个回调时，文字消息正常，卡片按钮点了没有反应。

## 6. 发布

权限、事件和回调的改动要发布新版本才生效。在 **Application Publishing > Version Management and Publishing**（应用发布 > 版本管理与发布）里选择 **Create Version**（创建版本），填写信息并申请发布。如果需要管理员审核，等批准后再继续。

## 7. 第一次对话

1. 在飞书/Lark 里打开和机器人的私聊，发任意文字。这条消息不会被转发。
2. 收到标题为“Orca · 选择 workspace”的卡片，列出 Orca 里的 workspace，每页五个。
3. 点某个 workspace 的 **展开**，卡片变成它的终端和 Chat 列表。点某一项的 **切换**：终端会让卡片变成“Orca · 当前终端”，Chat 会让卡片变成“Orca · 当前 Chat”。
4. 发一条文字。机器人回复“Orca 已受理（非任务完成），进展将在回复卡显示。”，这段文字出现在该终端或 Chat 里。
5. 回复卡跟着这一轮更新。一轮结束时，机器人发“`<标题>` · 已完成”，回复卡显示最终回答。

想在聊天里直接开一个 agent，在列表上点 **启动 agent**；只要一个普通 shell，点 **新开终端**。更多操作见[使用指南](./usage.md)。

## 用 systemd 常驻运行

在 Linux 上，systemd 用户单元可以让进程常驻，并在失败后重启。把密钥放在只有你能读的文件里，先建文件并设为 600，再写入内容：

```bash
mkdir -p ~/.config/orca-feishu
touch ~/.config/orca-feishu/env
chmod 600 ~/.config/orca-feishu/env
```

编辑这个文件，写入你的值：

```ini
ORCA_FEISHU_APP_ID=<App ID>
ORCA_FEISHU_APP_SECRET=<App Secret>
ORCA_FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

`EnvironmentFile=` 读取普通的 `KEY=value` 行，不带 `export`，也不带引号。第 4 步里的 `ORCA_FEISHU_DOMAIN=lark` 等其他变量也写在这个文件里。

创建 `~/.config/systemd/user/orca-feishu.service`：

```ini
[Unit]
Description=orca-feishu: drive Orca agents from Feishu/Lark

[Service]
EnvironmentFile=%h/.config/orca-feishu/env
ExecStart=/usr/bin/orca-feishu
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`ExecStart` 要写全局安装后 `orca-feishu` 的绝对路径，用 `command -v orca-feishu` 查。Node 由版本管理器安装时，这个路径会随版本管理器和 Node 版本而不同。`%h` 是你的家目录。systemd 单元不读 shell 的配置文件，Node 由版本管理器提供时，单元里多半还要加一行 `PATH`，让命令找到 `node`。这一点是推断，没有在这里测试过。

启动并查看日志：

```bash
systemctl --user daemon-reload
systemctl --user enable --now orca-feishu.service
journalctl --user -u orca-feishu.service -f
```

orca-feishu 不必在 `orcad` 之后启动。Orca 连不上期间，卡片上显示“Orca 未连接”，某次轮询成功后进程自行恢复。

用户服务通常在你最后一个登录会话结束时停止。`loginctl enable-linger` 的用途是让它在没有登录会话时继续运行。本文没有在任何系统上测试过这一点，请自行验证。

停止 orca-feishu 不会停止 agent，因为 agent 跑在 `orcad` 里。orca-feishu 停止期间结束的轮次不会补发提醒。

## 升级

重新全局安装最新版本，然后重启进程：

```bash
npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/latest/download/orca-feishu.tgz
systemctl --user restart orca-feishu.service
```

不用 systemd 时，停掉前台进程再重新运行 `orca-feishu`。

上面的 `latest` 链接始终指向最新的正式版。预发布版本（版本号里带 `-`，例如 `0.5.0-rc.1`）在 Release 页面上标为 prerelease，这个链接不会指向它。要试用，直接装那个版本：`npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/download/v<版本>/orca-feishu-<版本>.tgz`。

旧版本使用的 `FEISHU_*`、`STATE_FILE` 和 `ORCA_CLI` 不再读取。升级时，把环境文件里的变量名改成新名字：`ORCA_FEISHU_APP_ID`、`ORCA_FEISHU_APP_SECRET`、`ORCA_FEISHU_OWNER_OPEN_ID`、`ORCA_FEISHU_DOMAIN`、`ORCA_FEISHU_STATE_FILE`、`ORCA_FEISHU_ORCA_CLI`。默认的状态文件路径没有变，所以没有设置过 `STATE_FILE` 的不用改它。

状态文件有版本号。orca-feishu 读到版本 2 的状态文件时自动迁移到版本 3：已有的绑定被识别为终端绑定，队列和其他内容保持不变。版本 1 的文件无法迁移，进程会因 `state file is corrupt` 退出，处理办法见[排错](./troubleshooting.md#进程一启动就退出)。

## 可选：机器人菜单

在开发者后台可以添加机器人菜单项，点击后把一条命令当文字发出。菜单名直接用命令本身，动作选 **Send text message**（发送文字消息）：

| 菜单名 | 动作 |
| --- | --- |
| `/sessions` | 发送文字消息 |
| `/history` | 发送文字消息 |
| `/help` | 发送文字消息 |

有些版本的后台把菜单名当作消息内容发出，没有单独的内容字段；如果你的后台有这个字段，填同样的命令文字。改完要发布新版本。orca-feishu 不读取菜单事件，收到的就是一条普通私聊文字。

## 卸载

按 Ctrl-C 停掉前台进程，或者停掉并删除服务：

```bash
systemctl --user disable --now orca-feishu.service
rm ~/.config/systemd/user/orca-feishu.service
npm uninstall -g orca-feishu
```

停止 orca-feishu 不影响 Orca 里的任何 agent 和终端。它不会删除状态文件和旁边的 `jobs/` 目录。想清掉它们，自己删除 `~/.orca-feishu/`。

## 飞书官方文档

这些页面由飞书维护，内容可能变化。

- [应用配置说明](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US)：机器人、权限、事件和回调的配置。
- [如何获取 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
- [更新已发送的消息卡片](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch)：权限与更新频率限制。
- [卡片回传交互通信](https://open.feishu.cn/document/feishu-cards/card-callback-communication)：3 秒响应时限。
