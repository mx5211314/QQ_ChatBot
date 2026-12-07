# QQ AI 单聊机器人

在手机或电脑 QQ 中给自己的机器人发文字、图片或公开链接，由模型按需搜索、阅读和回复，支持连续对话。使用真实 Codex CLI 生成回答。按用户提供的服务器日志，2026-12-05 19:19:17 已连接 QQ，本机机器人已停止。当前自然聊天改进已在本地通过测试，仍需上传并重建服务器容器后生效；新版媒体在 QQ 手机端的显示仍需实际消息验收。

## 已准备的功能

- QQ 官方 WebSocket 连接：个人电脑主动连接 QQ，无需公网回调服务。
- 文字单聊、多轮对话，每位用户的记忆独立保存。
- QQ 访问凭证刷新、断线重连和会话恢复。
- 消息排队、重复推送去重，每次回答最多分成四条。
- `/help`、`/status`、`/reset`，也可发送“帮助”“状态”“清空记忆”。
- OpenAI Responses API 和 Chat Completions 兼容接口。
- 可选真实 Codex CLI 调用模式，适用于服务商允许 Codex 客户端调用的账户。
- 联网搜索与网页阅读，返回实际来源；搜索不可用时明确报错。
- QQ 图片附件交给模型识图；最多三张，处理后清理临时图像。
- 图片表情包及公开媒体发送；默认提供猫猫表情，支持替换为自己的 PNG/JPG/GIF/WebP。
- 公开视频或 QQ 视频附件尝试抽帧，最多取开头约 32 秒内四张画面；尚未接入音轨转写。
- 可选 QQ 流式回复，只显示最终答案正文；接口不可用时自动退回普通消息。
- 自然聊天风格：闲聊使用简短口语，顺着最近话题接话；认真提问时再清楚展开。
- 可选主动联系：结合最近对话偶尔接话，支持安静时段、次数限制、暂停和重启恢复。

默认记录最近 12 轮，保存在本机 `data/history/`。设置 `SAVE_HISTORY=0` 后仅存内存。问题和历史上下文会发往你配置的模型 API 服务商。`/reset` 清除这个机器人本地保存的对应用户记录。

QQ 会话独立保存，不自动继承 Codex 桌面端的当前聊天。图片和抽样画面会发往所配置的模型服务商；语音识别和任意文档解析尚未接入。

## 新版功能怎么用

### 自然聊天和主动联系

直接像平常一样聊天即可。闲聊优先接住具体的话，短消息常常一句就够；认真提问时再详细解释。不主动套用“安慰＋建议＋追问”，少用客服套话、舞台旁白和重复的梗。最近两次助手回复都含问号时，会补充本轮少盘问、接过话茬的提示；不会通过删句或裁剪答案强制改变回复。Codex、Responses 和 Chat Completions 三种调用方式都使用这一提示。

相处方式沿用用户在实际对话中表达的意愿：可以亲近、接梗、表达不同意见；用户明确希望像恋人一样聊天时可以回应。机器人仍然是 AI，只使用对话里真实出现的信息，不把它以前的猜测当作你的资料，也不编造现实生活。上下文仍是最近 12 轮，不是永久记忆。主动联系从真实话题继续，没内容时允许跳过。

主动聊天默认关闭。在 QQ 中发送以下指令后，才会绑定当前账号并开启；只绑定一个主动联系对象，同时遵守原有 QQ 用户白名单。

- 发送“/主动聊天 开启”启用，“/主动聊天 状态”查看安排。
- 白天通常在聊天结束后随机等待 30～120 分钟，再选择合适时机接话；时间不固定、内容不合适时可以跳过，不保证每次检查都发消息。
- 默认不再设置每天三次的固定配额。每天 19:00～次日 09:00 不主动发送，时区为 Asia/Shanghai；你在这个时段主动发消息，机器人仍正常回复。QQ 平台权限和额度仍可能降低实际发送频率。
- 没有收到回复时逐渐放慢：首次未回复后拉长间隔，连续两次后至少隔 4 小时，连续三次后通常隔一两天再择机联系；用户再次发消息后恢复平常节奏。
- 落在安静时段的安排会移到下一段白天，并随机错开到 09:15～10:30。19:00 前开始生成、19:00 后才完成的主动草稿会丢弃，不补发夜间消息。
- 发送“/主动聊天 暂停”或“别主动找我了”暂停，发送“/主动聊天 继续”恢复。
- 用户消息正在处理时不插话，主动草稿生成期间收到新消息或暂停指令时会取消草稿。
- 发送成功的主动消息进入同一段聊天记录，因此你回复后它能接上话。定时触发指令和未发送的草稿不写进聊天历史。

电脑和机器人进程必须保持运行，定时检查由机器人自身完成。绑定、暂停、发送额度等状态保存在 data/proactive.json；清空聊天记忆不会自动关闭主动联系，需要暂停时使用上述指令。即使 SAVE_HISTORY=0，最少的主动联系状态仍需落盘以保留暂停和防重复发送，聊天正文继续遵守原来的保存设置。

QQ 是否允许主动发送仍需平台实际确认。程序先尝试官方主动消息，只有明确返回 40034105（无主动权限）时，才回退官方 is_wakeup 互动召回。2026-12-05 读取的官方说明将互动召回分为当天、1～3 天、3～7 天、7～30 天四个区间，每区间最多一条，最终以 QQ 返回为准。无权限、无好友关系、用户拒收会停止尝试，网络结果不确定时不会立即重发。监控显示实际发送模式和错误码；只有 QQ 返回成功消息 ID 才记为已发送。

默认参数见 .env.example 中的 PROACTIVE_MIN_MINUTES、PROACTIVE_MAX_MINUTES、PROACTIVE_DAILY_LIMIT 和 PROACTIVE_TIMEZONE，修改后重启生效。PROACTIVE_DAILY_LIMIT=0 表示不另设固定每日次数，大于 0 时保留额外上限。高级选项 PROACTIVE_ENABLED=1 配合指定历史会话的 PROACTIVE_OWNER_HASH 可为该会话自动绑定，默认安装不启用此选项。QQ 中的暂停设置会持久保留，重启不会强制重新开启。升级会保留绑定和暂停状态，按新节奏重新安排；不会把旧版两次未回复的状态当作永久停止。主动生成也会消耗配置模型的额度，该回合关闭联网和媒体工具。

2026-12-05 已完成真实模型聊天及主动草稿生成测试，但没有向真实 QQ 用户发送主动测试消息，实际送达仍待开启后的首次发送验证。

直接在 QQ 发送“帮我联网查一下今天的新闻”“发个开心的表情包”，或发送截图并提问。网页链接可直接发给机器人。视频优先发送可公开下载的 MP4/WebM/MOV 或 QQ 视频附件；默认下载上限 24 MB，媒体发送上限 5 MB。

抖音公开链接会先尝试读取平台资料，再尝试独立浏览器。当前实测链接受登录或平台验证限制，未取得画面；不能保证登录后所有链接都可读取。需要登录时，双击 `登录抖音.cmd`，自行完成登录和验证，关闭这个专用浏览器后再在 QQ 发链接。登录状态保存在 `data/browser-profile/`，不读取平时浏览器的 Cookie，不把 Cookie 发给模型。无人值守服务器上该交互入口不可直接使用。

默认表情的情绪名称见 `stickers.mjs`。将自己有权使用的素材放在 `data/stickers/`，文件名含对应情绪（例如 `开心-猫猫.gif`），机器人会优先使用。模型只有在工具成功返回后才应确认发送。

`.env` 中 `TOOLS_ENABLED=1` 开启联网媒体，`STREAM_REPLIES=1` 开启流式；重启生效。模型本身必须支持工具调用与图片输入。当前已配置服务通过了对应本机模型测试，QQ 媒体及流式权限仍以当前机器人平台实际返回为准。

## 第一步：创建并绑定机器人

1. 在 QQ 官方平台创建机器人：<https://q.qq.com/qqbot/openclaw/index.html>。
2. 本机已经安装官方扫码组件，双击本目录的 `扫码绑定QQ.cmd`。
3. 用手机 QQ 扫描终端二维码，在官方页面选择并确认连接机器人。凭证自动写入本机 `.env`，不会打印 AppSecret。

通过命令运行：

```powershell
node bind.mjs
```

如果将程序复制到其他电脑，先安装 Node.js 24 或更高版本，再运行 `npm ci` 安装依赖。动态网页还需要 Chrome/Edge/Chromium；视频分析需要 Python、yt-dlp 和 FFmpeg。当前电脑已安装所需依赖，路径可通过 `BROWSER_BIN`、`PYTHON_BIN`、`FFMPEG_BIN` 指定。Linux 容器会按 Dockerfile 安装。

也可以在 QQ 平台取得 AppID、AppSecret，手动填写 `.env`。AppID 是机器人的标识，不是你的 QQ 号码。旧版 Token 不适用。体验用户、事件权限及必要的出口 IP 配置以你的 QQ 平台后台要求为准。

如果后台需要配置事件，选择 `C2C_MESSAGE_CREATE`。本程序连接时订阅 `GROUP_AND_C2C_EVENT`，仅处理单聊消息。

## 第二步：填写模型 API

当前电脑的 .env 已配置，不需要重新扫码或重填密钥。当前使用 AI_BACKEND=codex，由本机实际安装的 Codex CLI 请求模型，再把回复交给 QQ。

在配置中设置 AI_BACKEND=codex、AI_API_STYLE=responses、CODEX_BIN=codex 和 AI_TIMEOUT_MS=180000 可启用此模式。CODEX_BIN 也可以填客户端完整路径。

此模式使用独立 Codex 配置目录和空工作目录，关闭命令、文件修改、插件及子代理工具，仅提供本轮 `qq_tools` 的六个联网媒体工具。每轮工具地址仅监听本机并使用随机令牌，结束后失效。每次调用通过 stdin 传入当前用户的聊天记录，不在命令行传密钥和问题，不读取桌面端当前聊天。`data/codex/` 是此连接的本机运行目录。

这不会改变服务商账户权限或额度。原先脚本直连返回 HTTP 403 client_not_allowed；实际 Codex 客户端调用已成功。若服务商调整限制，仍需按其授权范围使用。当前已记录本机客户端路径；客户端更新后若路径失效，请改为新路径，或确认命令行的 codex 命令可用。

如果改为直接请求 API，先设置 AI_BACKEND=api，再填写以下项目。

打开 `.env`，填写：

```dotenv
AI_API_STYLE=responses
AI_BASE_URL=https://api.openai.com/v1
AI_API_KEY=你的模型API密钥
AI_MODEL=你的账号实际可用的模型名称
```

使用 Chat Completions 兼容服务时，将 `AI_API_STYLE` 改成 `chat-completions`，并填写供应商给出的接口根地址和模型名。接口根地址通常包含 `/v1`，不要再追加 `/chat/completions`。

密钥保存在本机 `.env` 即可，不需要发到聊天中。实际费用和额度取决于你配置的模型 API 服务商。

也可以完全手动配置：运行 `pwsh -File ./配置机器人.ps1`。该脚本会询问所有配置，密钥输入不回显；已有 `.env` 时需要显式添加 `-Force` 才会重写。

## 第三步：开始聊天

双击 `启动机器人.cmd`，或在本目录运行：

```powershell
node start.mjs --check
node start.mjs
```

出现“QQ 机器人已连接”后，打开创建好的机器人 QQ 聊天并发送“你好”。电脑需要开机联网，程序需要持续运行；按 `Ctrl+C` 结束。

`--check` 只校验配置格式，不调用真实接口。`node start.mjs --check-model` 会调用一次真实模型并显示连接结果，会消耗配置账户的模型额度，但不会发送 QQ 消息。

真实验收需要用手机 QQ 发出文字并收到模型回答，再继续提问验证上下文，最后发送“清空记忆”开启新话题。

## 文件说明

运行后可双击“查看运行状态.cmd”打开本机监控页，查看内存、排队、模型调用和 QQ 发送耗时；也可以在 QQ 发送“状态”。监控只监听 127.0.0.1，不公开密钥和聊天正文。空闲时 Codex 子进程会退出，页面显示 0 MB。Windows 任务管理器按 Ctrl+Shift+Esc 打开，可查看 node.exe 和回答期间的 codex.exe。

服务器共存部署见“服务器部署说明.md”。服务器已经完成首次构建和 QQ 网关连接；本轮自然聊天改进的服务器升级仍待执行。Docker Compose 独立项目配置不发布网站端口，试运行上限为 640 MB 内存、0.5 核 CPU；Linux 峰值资源和真实手机交互仍需实际验收。

| 文件 | 用途 |
| --- | --- |
| `.env.example` | 配置模板 |
| `bind.mjs` | 官方扫码绑定，安全保存凭证 |
| `start.mjs` / `启动机器人.cmd` | 启动入口 |
| `gateway.mjs` | QQ 鉴权、心跳和重连 |
| `qq-api.mjs` | QQ 凭证和发消息 |
| `ai.mjs` | 模型请求和回答解析 |
| `codex-client.mjs` | 真实 Codex CLI、独立配置、工具白名单与超时 |
| `toolkit.mjs` / `public-web.mjs` | 每轮 MCP 工具及公开网络访问限制 |
| `web-tools.mjs` / `browser-reader.mjs` | 搜索、网页正文、按需浏览器 |
| `media-tools.mjs` / `stickers.mjs` | 识图输入、视频抽帧、表情素材 |
| `model-proxy.mjs` / `qq-stream.mjs` | 最终答案流式转发及普通消息回退 |
| `browser-login.mjs` / `登录抖音.cmd` | 用户自行完成独立浏览器登录 |
| `monitor.mjs` / `monitor.html` | 仅本机监控：内存、CPU、排队和回复耗时 |
| `compose.qqbot.yml` / `Dockerfile` | 独立容器部署与资源上限 |
| `bot.mjs` | 对话、命令、排队和分段 |
| `history.mjs` | 本地聊天记录 |
| `persona.mjs` | 自然聊天与主动接话提示 |
| `proactive.mjs` | 主动联系、安静时段、授权、频率和重启状态 |
| `test/*.test.mjs` | 对话、媒体、工具、流式与异常验证 |

## 验证与排错

运行 `npm test`。验证不连接真实 QQ，不调用收费模型。临时文件限制在所属工作区的 `work/qq-chatbot-tests/`。

- 缺少配置：补齐 `.env` 字段，再运行 `node start.mjs --check`。
- QQ HTTP 401/403 或网关鉴权拒绝：检查 AppID、AppSecret、平台事件权限和必要的 IP 白名单。
- 模型 HTTP 401：检查 API Key 及对应服务商。
- 模型 HTTP 404：检查接口根地址、API 格式和模型名。
- 模型 HTTP 429：检查额度、限流，稍后重试。
- 模型 HTTP 403 client_not_allowed：当前接口不接受脚本直连；若账户支持 Codex，可使用 AI_BACKEND=codex 并填写真实客户端路径，否则需要服务商开放权限或更换接口。
- Codex 客户端无法启动：确认 CODEX_BIN 指向实际安装的 codex.exe；客户端更新可能改变安装路径。
- QQ 连上后没有回答：先发 `/status` 验证 QQ 消息收发；如果能收到状态而普通问题失败，再检查模型 API。
- 电脑关机后停止回复：本机程序需要在线；持续在线可以另行部署到服务器。

## 官方资料

核对日期：2026-12-05。

- QQ Agent 接入及官方扫码 SDK：<https://bot.q.qq.com/wiki/agent-qqbot/>
- QQ WebSocket：<https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html>
- QQ 事件与会话恢复：<https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html>
- QQ 访问凭证：<https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/api-use.html>
- QQ 单聊回复：<https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html>
- OpenAI API：<https://developers.openai.com/api/docs/quickstart>
- OpenAI 多轮上下文：<https://developers.openai.com/api/docs/guides/conversation-state>
