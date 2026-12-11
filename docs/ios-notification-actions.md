# iPhone 通知：完整实现记录

## 最终效果

一条通知：

- **标题** = 对话名字（`部署 DeepSeek 费用查看项目`）
- **正文** = 智能体要说的话 / 问题内容
- **按钮** = 实际选项名，数量与实际选项一致 + 「跳过」
- 点击按钮后，答案正确回到 `ask_user_question`，客户端提示同步关闭

## 三个关键坑

### 1. `push.category` 会让 iOS 丢弃所有按钮

一直以为 iOS 的按钮必须先注册「通知类别」，于是写了 `push.category`。
iOS 找不到该 category，就**把整个 `actions` 扔掉** —— 通知能收到、正文正常，
但永远没有按钮。

官方说明（iOS app 2021.5 起）：

> Building actionable notifications for iOS and watchOS **no longer requires
> defining categories in advance**; instead, you can include the actions right
> in the notification.

<https://github.com/home-assistant/home-assistant.io/blob/c7fc8055ec83e1931b427e4990a6f9062be278e9/source/_posts/2021-05-10-ios-20215.markdown>

**正确写法**：只给 `data.actions`，不要 `push.category`。

### 2. 标题不在 `session.header` 里

探针结果：

```
headerKeys=version,id,createdAt,cwd,isSeeded,delegationDepth,agentPreset
header.title=undefined  session.title=undefined
```

标题是 **log-only 的 `session/title` 事件**，且只在生成时发一次 ——
插件加载晚于它，就永远听不到。

**修复**：从会话事件流 fold（和 DSH 自己的 `foldSessionTitle` 一样）：

```js
function titleOfSession(session) {
  const events = session.snapshotEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session/title') {
      const text = String(events[i].data?.title ?? '').trim();
      if (text !== '') return text;
    }
  }
  return '';
}
```

拿不到时显示「新对话」，**绝不暴露 session id**（之前会显示成
`session-xxxxxxxx-xxxx-...`，看起来像乱码）。

### 3. 按钮数量固定导致假选项

原来自动化固定发 3 个选项按钮，2 个选项时第 3 个会显示兜底文字
「选项三」。

**修复**：用 `choose` 按 `options | count` 分支，1 个 / 2 个 / 3+ 个各用一套
`actions`。

## 一并修掉的两个 bug

### 每次发两条通知

`publishPending` 在同一 tick 被调用两次（`registry-change` 与
`question-request`），每次都发布 `pending/state`，MQTT trigger 触发两次。

修复：按发布内容做签名去重；重连时 `publishAll(true)` 强制重发以恢复
retained 值。

### 标题显示「空闲/空闲」

`pending/state` 先发、`pending/conversation` 后发，trigger 触发时后者还是旧值。

修复：新增 `dsh_token_monitor/pending/request`，**一条 JSON 携带全部字段**，
自动化从 `trigger.payload_json` 取值，不存在竞态。

```json
{"state":"需要回答","kind":"需要回答",
 "conversation":"部署 DeepSeek 费用查看项目",
 "message":"标题最终验证：…","count":1,
 "options":["选项甲","选项乙"],"id":"q-mxj79fel-8"}
```

## 验证日志

```
16:28:52.751  automation.dsh_xuan_xiang_qia_qing_qiu_tui_song 触发（发通知）
16:29:05.816  automation.dsh_tong_zhi_an_niu_chu_li          触发（点了「选项甲」）
16:29:10.128  in-app prompt ended
16:29:10.128  question answered from HA: {"selected":["选项甲"]}
```

## iOS 的硬限制

通知最多 **4 个按钮**。当前策略：

- 1 个选项 → 选项1 + 跳过
- 2 个选项 → 选项1、选项2 + 跳过
- 3 个及以上 → 前三个 + 跳过

选项多于三个时，完整列表在 HA 的 `select.dsh_usage_relay_question` 里选。
