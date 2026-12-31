# Banyan 接口说明

给网页以外的客户端用：手机 App、Mac App、脚本等。所有路径都在 `/_tw/api/` 下面。请求和响应都是 JSON（客户端带 `Accept-Encoding: gzip` 时，超过 1KB 的响应会用 gzip 压缩）。

## 登录方式

- **API 令牌（给 App 和脚本用）**：在网页的「API 令牌」里创建。每个请求都带上：
  `Authorization: Bearer tw_...`
  令牌只显示一次，可以随时在同一个地方吊销。它的权限和创建它的账号一样。
- **浏览器 cookie**：`POST /_tw/api/login {"username","password"}` 会设置 `tw_sid` cookie（HttpOnly，30 天有效）。网页用的就是这种。

出错时返回 `{"error": "说明"}` 和对应的 HTTP 状态码（401 未登录、403 无权限、404 不存在、409 冲突、502 主机连不上）。

## 会话

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `sessions` | 你能看到的会话列表（字段见下） |
| POST | `sessions` | 新建：`{agent: "claude"\|"codex"\|"agy"\|"bash", hostId, cwd, name?, args?, resumeId?, fork?, groupId?, share?}`。`resumeId` 可以是 Claude、Codex 或 AGY 的历史会话 id。`cwd` 省略或留空时使用 `~/workspace`（不存在会自动创建） |
| PATCH | `sessions/:id` | 修改 `{name?, note?, groupId?, share?, agentMail?}`（有操作权限的人都能改 `note`） |
| PUT | `sessions/:id/folder` | 放进你的某个文件夹：`{folderId \| null}` |
| DELETE | `sessions/:id` | 删除（导入的 tmux 会话只是取消接管，原会话不会被关掉）。机器连不上时返回 409（`code: "delete-pending"`）：没删掉，会话留在列表里（`deleting` 写着原因），机器恢复后自动接着删，那时目录里有没提交的改动就保留。`?recordOnly=1`：对没删掉的会话只移除记录，那台机器上的 agent 要自己去关 |
| POST | `sessions/:id/keep` | 取消还没做完的删除，变回普通会话 |
| POST | `sessions/:id/restart` | 重建整个 tmux 会话（导入的会话会迁移进 Banyan） |
| POST | `sessions/:id/restart-agent` | 只重启 claude 或 agy 进程并接着原来的对话。有后台任务在跑时返回 409，带 `{force: true}` 可以强制重启；窗格里没有在跑时返回 404（改用 `restart`）。进程重新起来后才返回 |

会话字段：`id, name, agent, cwd, hostId, host, owner, note, folderId, groupId, share, adopted, tmux, access ("view"|"control"), status, activityAt, title`。

`status`：`starting` 连接中 · `idle` 空闲 · `busy` 运行中 · `waiting` 等待你确认 · `offline` 主机连不上 · `dead` 已结束。

## 对话和输入

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `sessions/:id/messages?limit=30&before=<偏移>` | 从最新往前读：`{items, start, end, hasMore, log}`。要更早的，把 `start` 作为 `before` 传进来。`log` 是对话记录文件名，`/clear` 之后会变 |
| GET | `sessions/:id/message?off=<偏移>` | 被截断的条目的完整内容（条目 `id` 的格式是 `"<偏移>:<序号>"`） |
| GET | `sessions/:id/stream?from=<end>&log=<log>` | SSE：`msg`（新条目；事件 id 是记录文件的字节偏移，断线后用 `Last-Event-ID` 重连会从断点继续）、`state`（`{status, preview, mode, update, background, choices, suggestion}`）、`reset`（对话换了，比如 `/clear`，需要重新加载）、`ping` 心跳 |
| GET | `streams?s=<id>:<from>:<log>,…` | 多个会话共用一条 SSE 连接（事件同上，数据都包成 `{sid, data, end}`；没有权限或不存在的会话收到 `gone`）。没有事件 id：重连时自己带上已经读到的偏移 |
| GET | `sessions/:id/claude-state` | 模型、上下文用量、权限模式；`name`（Claude Code 给运行中的会话起的名字，比如 `workspace-a1`，其他 Claude 会话按这个名字给它发消息）、`sessionId`（Claude Code 的会话 ID，`claude --resume` 用）、`tmux`（`{socket, name}`，在主机上用 `tmux -L <socket> send-keys -t <name>` 操作） |
| GET | `sessions/:id/agy-state` | AGY 会话的模型、上下文用量、权限模式、`sessionId`（`agy --conversation` 用）和 `tmux` |
| GET | `sessions/:id/subagents?full=<子 Agent id>` | Claude Code（最近一天内有活动的，最多 12 个）和 AGY 的子 Agent：`{subagents: [{id, role, type, model, status, prompt, activity, steps, lastMessage, startedAt, updatedAt, recent}], at}`；`status`：`running` 运行中 · `done`/`idle` 已完成 · `error` 出错 · `killed` 已结束。长文字（任务、回报、最近步骤）只有 `full` 指定的那个给完整的，其余是摘要 |
| GET | `sessions/:id/agy-usage` | AGY 账号额度（Gemini / Claude & GPT 的 5 小时与每周剩余/已用额度，每主机缓存 30 分钟） |
| GET | `sessions/:id/image?off=<偏移>&n=<序号>&w=<宽度>` | 对话里嵌入的图片。消息里嵌入的 base64 图片会被替换成 `tw-img:<序号>`，`off` 是条目 `id` 的前半部分。带 `w` 时大图会压缩成适合这个宽度的 WebP |
| GET | `sessions/:id/file-image?path=<路径>&w=<宽度>` | 主机上的图片文件（相对路径从会话的工作目录算起；工作目录以外的路径需要操作权限；最大 20MB）。`w` 同上 |
| POST | `sessions/:id/input` | 发送文字并回车：`{text, submit?: true, now?: false}`；`now` 只对 Claude 会话有效，用 Ctrl+X Ctrl+S 立即插入对话而不是排队。带上 `clientMsgId`（每条消息一个，重试时不变）就不会重复打进去，7 天内有效，服务重启也算；409 且 `code: "unsure"` 表示发送中途断了、不确定有没有发出，让用户看过对话再决定，要再发得换新编号 |
| POST | `sessions/:id/keys` | 发送按键：`{keys: ["Escape"]}`。允许的键：Enter Escape Tab BTab Up Down Left Right Space BSpace C-c C-d C-l y n 1–9。输入框空着、只有灰色建议时，带 Enter 的会被拒绝（409），免得把建议悄悄发出去 |
| POST | `sessions/:id/upload` | 上传文件（请求体是文件内容，文件名放在 `X-File-Name` 头里，需 URL 编码）。返回 `{path, rel, name, size}`，`rel` 是相对工作目录的路径 |
| WS | `sessions/:id/term` | 终端：服务端发来的二进制帧是终端原始输出（第一帧是屏幕快照），文本帧是 JSON（`hello`/`size`/`pong`）。客户端发二进制帧是按键，文本帧是 `{type:"resize",cols,rows}` / `{type:"ping"}` |

条目的 `role`：`user` · `assistant`（Markdown）· `tool`（`tool` 字段是工具名，或者 `result` / `error`）· `meta`（系统提示、命令等）。带 `truncated: true` 的条目可以再取完整内容。

## agent 之间互发消息

同一个账号下的 Claude、Codex、AGY 会话可以互发消息。消息由服务端登记，像你自己发消息一样输入到它的对话里；网页按服务端的记录用另一种底色显示，并标出来自哪个会话。

**在会话里（给 agent 用）**：Banyan 会在每台主机上放一个命令 `~/.local/bin/tw`（已有同名的其他程序时不覆盖），不需要令牌，它自己知道是哪个会话在发：

```
tw list                       能联系哪些会话，是否空闲
tw send <会话名> "内容"         发一条消息
tw send --now <会话名> "内容"   对方在忙也立即插入
tw send --replace <会话名> "内容"  代替之前发给它、还没送到的
tw unsend <会话名>              撤回发给它、还没送到的
tw ask <会话名> "问题"          提问并等答案（最多约 100 秒，没等到的话答案之后作为新消息送来）
echo 内容 | tw send <会话名> -  从标准输入读
```

`tw ask` 的对方不用做任何事：它这一轮最后的回复会自动作为答案送回。

**其他设备**：在网页「设置 → agent 互发消息 → 其他设备」里和另一台 Banyan 配对一次（只在一边操作，两台要能互相访问），之后用 `设备名/会话名` 联系那边同一个账号下的会话。配对时两边各存对方的地址和一个 API 令牌，解除时一起吊销。对方设备连不上时消息先留在这边，恢复后送达。

什么时候送达：
- 对方在忙：照样输入，它做完手头这一步就看到，不会等到整个任务做完才收到过时的消息。只有它正在回答别人的 `tw ask` 时才等它答完（加急的除外）。
- 因为下面这些原因等着的消息，在网页上显示为灰色气泡，可以点「直接发送」或取消；能送时几条合成一次输入一起送达，网页上仍按来源分开显示；提问（`tw ask`）每次最多带一个，免得答案混在一起。
- 对方停在需要你确认的菜单上、输入框里有没发完的字、你正在输入、看不到输入框（agent 已退出）：一律等着，加急的也一样。
- 同一项目的成员之间不设上限，项目暂停时才等着。其余的两个会话来回满 10 轮（20 条；在「设置 → agent 互发消息 → 次数上限」里改，0 为不限，跨设备时两台各按自己的算）而你没有在其中任何一个里说过话：暂停并发通知，在网页上点「继续」，或者你自己发一句话，就接着送。
- 写好 2 分钟以上才送到的，会注明是多久以前写的；10 分钟以上的，提醒对方先核对最新安排。
- 对方现在收不到（已退出、停在菜单或问卷上、项目暂停、没连上）：当场告诉发的人原因，消息留着等；`tw ask` 也不再空等。这样压了 3 分钟以上会告诉项目负责人一次，要你动手的同时提醒你。
- 发的人可以撤回或替换自己还没送到的消息；已经送到的撤不回。
- 每个会话每分钟最多发 30 条；对方最多积压 50 条。

会话名在同一个账号下不能重复（不分大小写）：新建时重名会自动加 `-1`、`-2`，改名时重名会报 409。会话设置里可以关掉某个会话的互发功能。

**脚本直接调用**（用 `Authorization: Bearer tw_...`，消息显示为来自「脚本」）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `agent/sessions` | 能联系的会话：`[{id, name, agent, host, cwd, note, status}]` |
| POST | `agent/send` | `{to: "会话名", text, now?: false}` → `{id, to, status: "sent"\|"queued", why, blocked}`；`why` 是还没送达的原因，`blocked` 不为空表示不是因为忙、要有人处理才收得到 |
| POST | `agent/send`，加 `ask: true` | 提问；返回的 `id` 用来取答案 |
| POST | `agent/restart` | `{member}`：成员的程序已退出时重启它，对话接着来；要能增减人员 |
| POST | `agent/held` | `{member, action?: "send"\|"drop"}`：重启前压下的旧消息，不写 action 只列出 |
| GET | `agent/answer/:id?wait=<秒>` | 等答案，最多 60 秒：`{answer（还没有时为 null）, why}` |
| GET | `agent/history?before=<时间>` | 往来记录，从新到旧，每次 50 条；只有项目外的，项目里的看 `projects/:id/timeline` |
| GET | `projects/:id/timeline?before=<时间>&key=<key>` | 项目消息记录里更早的：`{items, more}`，每次 60 条，从旧到新。`before` 和 `key` 用现有最早一条的 `at` 和 `key`；项目详情自带最近 120 条，`timelineMore` 表示前面还有 |
| GET/POST/DELETE | `peers`, `peers/:id` | 已配对的设备 / 配对 `{url, name, myName, username, password}` / 解除 |
| GET | `sessions/:id/mail` | 等着送进这个会话的消息：`[{uid, from, text, at, why, paused, sent}]` |
| DELETE | `sessions/:id/mail/:uid` | 不送了 |
| POST | `sessions/:id/mail/now` | 不等对方做完，马上送进去：`{uid}` 送一条，不带 `uid` 送全部 |
| POST | `sessions/:id/mail/continue` | 来回太多而暂停时，允许继续 |

对话条目里 `from: {name, id}` 表示这条 `user` 消息来自别的 agent（`id` 为 `null` 表示脚本，或那个会话已删除）。

## 资料库

常发给 agent 的信息，按账号存在这台 Banyan 上（不同设备之间不同步）。网页上从输入框旁的回形针里选。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `docs?q=<关键词>` | 列表，置顶的在前，其余按最近使用排：`[{id, title, category, preview, length, secret, pinned, updatedAt}]`；`secret` 的不给 `preview` |
| GET | `docs/:id` | 完整内容，多一个 `content` |
| POST | `docs/:id/use` | 同上，并记为刚用过 |
| POST / PUT | `docs` / `docs/:id` | 新建 / 修改：`{title, content, category?, secret?, pinned?}`，内容最多 20 万字 |
| DELETE | `docs/:id` | 删除 |

## 文件（只读）

路径相对于会话的工作目录（`path` 为空就是工作目录本身）。只读权限的人只能访问工作目录里面；绝对路径、`~` 和 `..` 需要操作权限。

同样的接口也可以挂在主机下面用（全局文件浏览器）：把 `sessions/:id` 换成 `hosts/:id`。这时路径相对于主目录，允许绝对路径，能使用这台主机的人都能访问。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `sessions/:id/files?path=` | 列出目录：`{dir（绝对路径）, entries: [{name, type: "d"\|"f"\|"o", link, size, mtime}], truncated}` |
| GET | `sessions/:id/files/read?path=&offset=0&length=65536` | 读文件的一部分（原始字节，一次最多 1MB）；文件大小在响应头 `X-File-Size` 里 |
| GET | `sessions/:id/files/download?path=` | 下载整个文件 |
| GET | `sessions/:id/files/search?dir=&q=` | 在 `dir` 下面搜索文件名（最多 200 条；跳过 .git、node_modules 等） |
| GET | `sessions/:id/files/changes?dir=` | `dir` 所在 git 仓库里未提交的改动：`{root, cwd, files: [{path, status, from?, added?, removed?}]}`；不是 git 仓库时返回 `null` |
| GET | `sessions/:id/files/diff?dir=&path=` | 某个文件相对上次提交的差异（`path` 相对于仓库根目录；新文件显示为全部新增） |

## 通知（给 App 用）

由状态变化产生，服务端保留最近 200 条。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `notifications?after=<id>&limit=50` | 某个 id 之后的通知 |
| GET | `notifications/stream?after=<id>` | SSE，事件名 `notice`，事件 id 就是通知 id。用 `Last-Event-ID` 重连可以补上漏掉的。不带 `after` 时只推送新的 |

通知内容：`{id, at, sessionId, session, kind, title, text}`。`kind`：
- `waiting`：需要你确认（`text` 是屏幕上最后几行）
- `done`：任务完成（空闲满 3 秒才算完成；`text` 是最后一条回复的开头）
- `offline`：主机连不上
- `ended`：会话结束

会话列表本身也有实时推送：`GET events`（SSE：`sessions` 完整列表、`folders`、`status` `{id, status}`、`activity`；带 `?notices=1` 时通知也会以 `notice` 事件推送）。

## 其他

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `me` | 当前账号 |
| GET/POST/DELETE | `tokens`, `tokens/:id` | 列出 / 新建 `{name}`（响应里的 `token` 只出现这一次）/ 吊销 API 令牌 |
| GET/POST/PATCH/DELETE | `folders`, `folders/:id` | 你的文件夹 `{name, note, position}` |
| GET | `admin/hosts` | 管理员管理全部主机时使用；普通的主机接口仍然只返回当前账号可用的主机 |
| GET | `hosts`, `hosts/:id/dirs`, `hosts/:id/ports`, `hosts/:id/tmux`, `hosts/:id/claude-history`, `hosts/:id/codex-history`, `hosts/:id/agy-history`, `hosts/:id/codex-profiles` | 主机、目录建议、监听中的端口、已有的 tmux 会话、Claude / Codex / AGY 历史对话，以及可用的 Codex profile（来自 `~/.codex/*.config.toml`） |
| GET | `hosts/:id/stats` | 资源占用：CPU（采样半秒）、内存和交换分区、显卡（有 `nvidia-smi` 时）、磁盘、当前最占 CPU 的进程。结果缓存 2 秒 |
| GET | `app/version.json` | App 的最新版本信息（转发自 GitHub 最新 Release 的 version.json，缓存 10 分钟）。`mac`、`android`、`windows` 里各有自己的 `version`、`notes`、`commit`（用哪个提交编译的）、`file`、`sha256`、`size`，安卓另有 `versionCode`；最外层的 `version` 是这次发布的，只给旧版 App 用。不需要登录 |
| GET | `app/download/<文件名>` | 下载最新版 App 的安装包（服务器从 GitHub 下载一次后缓存）。不需要登录 |
| POST | `hosts/:id/adopt` | 接管已有的 tmux 会话：`{name, socket?: "default"}` |

网页预览：`/p/<主机id>/<端口>/<路径>` 会转发到主机上的这个端口（HTTP 和 WebSocket 都支持），同样需要登录。
