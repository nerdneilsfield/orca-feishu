[English](../en/troubleshooting.md) | **简体中文**

# 排错

按症状查原因和处理办法。先看日志：用 systemd 运行时是 `journalctl --user -u orca-feishu.service`，否则是运行 `orca-feishu` 的那个终端。日志每行形如 `[orca-feishu] {"event": …}`。

日志不含 App Secret、Orca 的令牌和你发的提示词，但错误行会带底层库的错误消息，分享日志前先读一遍。

排查 Orca 一侧时，用运行 orca-feishu 的同一个用户执行：

```bash
~/.orca/cli/bin/orca-ide status --json
```

`orca-ide` 在 `ORCA_FEISHU_ORCA_CLI` 指向别处时，用那个路径。不要打开或打印 `~/.orca/orca-runtime.json`，它里面有 `orcad` 的令牌。

## 进程一启动就退出

**日志是 `orca-feishu: missing required env: …`。** 缺少必填变量。变量没有进入启动进程的环境。在启动的 shell 里导出它们，或检查 systemd 的 `EnvironmentFile=`（每行 `KEY=value`，不带 `export` 和引号），或检查 `--env-file` 指向的文件。

**日志是 `state file is corrupt: <路径>`。** 状态文件不是合法 JSON，结构不对，或者是版本 1 的旧文件。版本 2 会自动迁移，不会出这个错。用 `mv` 把文件移开再启动，绑定会丢失，需要重新选择目标，其余内容会重建。

**日志是 `could not resolve bot identity` 或其他飞书/Lark 错误。** 多半是 App ID 或 App Secret 填错，没有添加 Bot 能力，或者 `ORCA_FEISHU_DOMAIN` 与账号不匹配。重新核对这两个值和 Bot 能力；Lark 账号要设 `ORCA_FEISHU_DOMAIN=lark`。

## 机器人不回消息

进程在运行，但发消息没有任何回复。按顺序检查：

1. 在日志里找 `feishu.message.received`。没有，说明飞书没有把消息送到进程：确认应用版本已经发布，事件 `im.message.receive_v1` 已添加，订阅方式是长连接。见[安装与部署](./setup.md#5-打开长连接并订阅)。
2. 有 `feishu.message.received`，同时有 `feishu.message.rejected`，看 `reason`：
   - `sender_not_allowed`：发送者的 open_id 不是 `ORCA_FEISHU_OWNER_OPEN_ID`。核对 open_id，它以 `ou_` 开头，并且只在这个应用里有效。
   - `not_p2p`：消息来自群聊，只服务私聊。
   - `unsupported_content_type`：不是文字或富文本消息，比如图片和文件，这类消息不回复。
   - `bot_sender`：消息来自机器人。
3. 收到并接受了消息，机器人回复“处理这条消息时出错，未发送，请稍后重试。”，日志里有 `session.failed`，把这一行的 `scope` 和错误消息作为线索。

## 卡片按钮没有反应

点了按钮没有任何提示。日志里没有 `feishu.card.action.received`，说明卡片回调没有送到：在开发者后台确认已订阅 **Card callback interaction**（`card.action.trigger`），订阅方式是长连接，并且发布了新版本。文字消息能用而按钮不能，多半是这一项没有配。

按钮有提示时，看提示：

| 提示 | 原因 | 办法 |
| --- | --- | --- |
| “卡片已过期，请重新打开” | 点的是旧的选择卡，之后发过新的选择卡 | 发 `/sessions`，用最新的卡。 |
| “卡片已过期，请重新打开 /help” | 导航按钮所在的卡已经失效，比如切换目标之后 | 发 `/help`。 |
| “无操作权限” | 点按钮的人不是 `ORCA_FEISHU_OWNER_OPEN_ID` | 用 owner 账号操作。 |
| “请求无效，请使用最新卡片重试” | 按钮内容不是已知动作 | 发 `/sessions` 或 `/status` 拿新卡。 |
| “提示已变化，请看最新的卡” | 终端的提示在这张卡发出后变了 | 用最新的“Orca · 需要处理”卡。 |
| “这个会话已不是当前绑定” | 点的是另一个 Chat 的卡 | 先切换回那个 Chat，或看最新的卡。 |
| “正在处理…” | 操作超过 2.5 秒，仍在后台进行 | 等卡片更新。 |

## 提示 “Orca 未连接”

**症状：** 选择卡写“⚠️ Orca 未连接，操作不可用”，或机器人回复“Orca 未连接，消息未发送”“Orca 未连接，关不了终端。”之类。

**原因：** orca-feishu 每 2 秒用 `orca-ide worktree ps --json` 读一次 Orca 的状态，最近一次读取失败。常见原因有 `orcad` 没有运行，`ORCA_FEISHU_ORCA_CLI` 指向的路径不存在或不可执行，或者运行 orca-feishu 的用户不能访问 `orcad`。

**检查：**

1. 用运行 orca-feishu 的用户执行 `~/.orca/cli/bin/orca-ide status --json`。能返回状态，说明 CLI 和 `orcad` 正常。
2. 命令找不到或没有执行权限：`ORCA_FEISHU_ORCA_CLI` 设成正确路径。
3. 日志里的 `orca.poll.failed` 记录状态从正常变为失败的那一刻，只记一次。

**办法：** 启动 `orcad`，或修正 `ORCA_FEISHU_ORCA_CLI`。orca-feishu 不需要重启，下一次轮询成功后自动恢复。启动时连不上 Orca，进程也照常运行。

## Chat 提示接口不可用或不兼容

**症状：** 发消息、审批、取消或关闭 Chat 时，机器人回复其中一句：

- “暂时连不上 Orca 的 Chat 接口，请稍后再试。”
- “当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。”

`/overview` 的“Chat 接口”一行和“Orca · 当前 Chat”卡会显示同样的状态。这时 Chat 是只读的，终端不受影响。

**连不上（不可达）。** orca-feishu 读不到 `orca-runtime.json`，连不上里面记录的 Unix socket，或请求超时。检查 `orcad` 是否在运行，`ORCA_USER_DATA_PATH` 是否指向 `orcad` 实际的用户数据目录（默认 `~/.orca`）。每个成功的轮询周期都会重新探测，恢复后不需要操作。

**不兼容。** Orca 的 RPC 缺少本程序用的方法，或拒绝了本程序的请求格式，通常是 Orca 升级后接口变了。orca-feishu 在 `orcad` 的运行时标识不变期间不再重试。重启 `orcad`（或升级 Orca 后重启）会触发重新探测；仍然不兼容时，Chat 保持只读，需要换到与本程序匹配的 Orca 版本，或者在 Orca 里操作这个 Chat。`/overview` 的第一行显示 Orca 版本。

**暂时的办法：** 在 Orca 桌面端操作这个 Chat，或者改用终端形态。

## 机器人说 Orca 拒绝了这条消息

**症状：** “Orca 拒绝了这条消息，消息未发送。”

**原因：** Orca 拒绝了这段文字。Chat 的消息超过长度上限就是这样，在 Orca 1.4.268 上实测约为 256 KB。这只影响这一条消息，不会让 Chat 降为只读。

**办法：** 缩短消息后再发。

## 终端句柄失效，找不到绑定的终端

**症状：** 机器人回复“绑定的终端已不存在，已解除绑定。请重新选择终端。”“当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。”，或者启动时说“上次绑定的终端已不在（Orca 可能重启过）”，随后发一张选择卡。

**原因：** 终端的句柄（`term_<uuid>`）在 `orcad` 重启后失效，终端被关闭时也不存在了。同一个终端换了新句柄时，orca-feishu 会自动用新句柄，不会出这个提示。

**办法：** 在新的选择卡上重新选择终端。解除绑定时，这个终端的排队消息一并丢弃，机器人会列出丢了哪些。

## 终端的“需要处理”卡按键没有效果

按了键没有反应，或提示“终端已不存在，按键未发送”“Orca 拒绝了这次按键”。

- “提示已变化，请看最新的卡”：卡片对应的提示已经不是当前提示，用最新的卡。
- “按键结果不确定，请看终端”：键发出后没有得到明确的结果，去 Orca 里看终端再决定。
- 终端提示按键之后画面没变，是 agent CLI 自己没有响应这个键，orca-feishu 只负责把键发到终端。

## Chat 找不到：不在快照里

**症状：** `/status` 回复“这个 Chat 会话不在快照里（可能刚建还没用过，或被隐藏）。”，或选择卡里看不到刚建的 Chat。

**原因：** Orca 只在 Chat 发出第一条消息之后才把它列进状态里，被隐藏的 workspace 或 Chat 标签也会让这一行消失。这不表示会话没了。

**办法：** 给这个 Chat 发一条消息，它就会出现。已经绑定的 Chat 在这种情况下不会被解除绑定。

## 没有收到完成提醒，或回复卡不更新

orca-feishu 靠每 2 秒的轮询发现状态变化，没有事件流，所以有这些已知情形：

- orca-feishu 停止期间结束的轮次，重新启动后不会补发提醒。
- 一个不是从这个聊天发起、在两次轮询之间开始又结束的轮次，可能收不到提醒。
- 回复卡最多每秒更新一次，飞书对同一条消息每秒最多接受 5 次更新。
- 终端形态下，回答在一轮结束时才出现在回复卡里；回复卡写不成功时，回答会附在提醒文字里。

如果持续没有任何更新，先按“提示 Orca 未连接”检查轮询是否正常。

## 机器人说发送结果不确定

**症状：** “发送结果不确定，请到 Orca 核对，未自动重发”，或排队的消息“不确定是否送达”。

**原因：** orca-feishu 发出了请求，但没有拿到明确的结果，例如请求超时。消息可能已经送达。

**办法：** 到 Orca 里看这个终端或 Chat，决定是否再发一次。orca-feishu 不会自动重发，以免同一条消息发两遍。

## 机器人说消息可能已写进输入框

**症状：** “agent 正在等待你处理提示，这条消息可能已写进输入框但没有提交，请看终端。”

**原因：** 终端的 agent 正显示一个提示。Orca 先写入文字，发回车之前才检查提示，所以文字可能已经进了输入框，但没有提交。

**办法：** 到终端里看，清掉输入框里的文字或回答这个提示。这条消息不会自动重发。

## shell 命令没有启动

**症状：** `/shell` 之后机器人回复“命令未能启动。”。

**原因：** orca-feishu 没能启动 shell，常见的是工作目录不存在，或 `$SHELL` 指向的程序不可执行。工作目录是当前目标所在 workspace 的目录，没有绑定时是启动 orca-feishu 的目录。

**办法：** 确认工作目录存在。`$SHELL` 不是绝对路径时 orca-feishu 用 `/bin/sh`，检查 systemd 单元里有没有设置它。

## 状态文件损坏

见上文“进程一启动就退出”中 `state file is corrupt` 一条。
