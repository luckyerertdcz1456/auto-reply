# 钉钉 AI 自动回复

用本机已登录的钉钉账号，监听配置好的单聊。收到对方的文字或图片后，调用可替换的 AI，再把回复发回去。

钉钉收发只走官方 `dws`，程序本身不实现协议。

## 行为

- 主路径：`dws event +listen-im --kind all-direct --flatten -f ndjson`。`--flatten -f ndjson` 用来按行读取事件。
- 兜底：每 20 秒对每个会话执行 `dws chat +chat-messages --user <userId> --order desc --limit 10 --format json`。
- 发送：`dws chat +messages-reply --group <会话> --message-id <消息> --content - --body-stdin --format json --yes`，正文只走 stdin。
- 两条收消息路径共用同一套去重、单飞和发送。同一条 `messageId` 只处理一次。
- 第一次启动，以及之后每次启动，都会把当前窗口里的消息记入 `data/state.json`，不回复这些历史消息，也不补发停机期间的消息。
- 调用 AI 之前先把 `pending` 写入状态文件，同一时刻只处理一条。进程重启时如果还留着 `pending`，该会话会被暂停，未完成的那条不补发。
- 发送失败，或回执里没有明确的成功投递状态，就暂停该会话，不重试。
- `labelAi` 默认 true，回复末尾追加「由 AI 自动回复」。
- 日志不记录 token、secret，也不打印 dws 的原始登录结果和消息正文。

`deliveryStatus` 只有 `success`、`succeeded`、`delivered`、`sent` 才当作成功。其他值、缺字段或进程超时都视为无法确认。

## 登录和配置

`dws` 需要在终端里可以直接运行。

```bash
dws auth login
dws auth status --readonly --format json
dws contact user get-self --format json
```

`auth status` 里要能看到 `authenticated: true`。本人 `userId` 由程序启动时自己取，不要写进会话列表。

复制配置并填入**对方**的 `userId`（和 `dws chat +chat-messages --user` 用的是同一个 id）：

```bash
cp config.example.json config.json
```

```json
{
  "conversations": [{ "userId": "对方的userId" }],
  "pollIntervalMs": 20000,
  "labelAi": true,
  "confirmSend": true,
  "statePath": "data/state.json"
}
```

`confirmSend` 必须是 `true` 才会启动。这表示同意以本人身份、非交互地发送（命令带 `--yes`）。示例文件里默认是 `false`。

## 启动和停止

在项目目录：

```bash
node src/main.js
```

异常退出后自动拉起：

```bash
chmod +x scripts/run.sh
./scripts/run.sh
```

正常退出（Ctrl+C）和配置错误不会被这个脚本重新拉起。

用 macOS 登录项常驻时，复制 plist，把里面的两处路径换成项目目录和 `node` 绝对路径，然后：

```bash
mkdir -p data ~/Library/LaunchAgents
cp scripts/com.dingtalk.autoreply.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.dingtalk.autoreply.plist
```

停止：

```bash
launchctl bootout gui/$UID/com.dingtalk.autoreply
```

`KeepAlive` 为 true 时，进程退出会被 launchd 拉起。要停掉必须 `bootout`，只关终端不够。

恢复一个被暂停的会话（恢复后仍不补发暂停期间的消息）：

```bash
node src/main.js --resume 对方的userId
```

## 接入 AI

改 `src/ai.js` 的 `generateReply`。入参里的 `message` 包含 `messageId`、`conversationId`、`userId`、`messageType`（`text` 或 `image`）、`text`、`resourceRefs`。

- 返回 `{ text: "回复正文" }` 就会发送。
- 返回 `{ skip: true, reason: "原因" }` 表示这条不回，会话继续。
- 抛错会暂停该会话，并且不补发。

图片是否带 `resourceRefs`，以轮询结果为准。事件里如果只有正文字段，就按文字交给 AI。

## 自测

不连接钉钉、不发真实消息：

```bash
npm test
```

覆盖：重复消息不重发、重启后不回复已见过的历史、回执不明不补发，以及 pending 落盘、单飞、图片和身份标注。
