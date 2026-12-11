# 客户端卡死事故与修复

## 现象

开启审批权限后，DSH 界面整体卡死，只能重启。

## 原因（我的设计缺陷）

插件的授权/选项卡监听器会**无限等待**回答：

```js
return Promise.race([
  external.promise,   // 等 Home Assistant
  appAnswer,          // 等应用内 UI
]);
```

只要两边都不回答，这个 `Promise` 永远不 settle，而它位于
`ask_user_question` / `approval/request` 的 waterfall 链上，
于是 **agent 被永久阻塞**。

这是一个必须避免的错误：拦截型插件不能让上游无限等待。

## 修复：超时安全阀

两个监听器都加了超时：

| 请求类型 | 超时后行为 |
|---|---|
| 授权（approval） | 返回 `unavailable`（失败关闭，工具动作被拒绝） |
| 选项卡（question） | 返回空选择（按“跳过”处理） |

- 默认 180 秒，可在设置页「等待作答上限」调整（10–3600 秒）
- 超时后同时清理 Home Assistant 的实体，避免残留
- 超时是**失败关闭**，不会把动作误放行

## 顺带发现并修复的两个问题

### 1. 真实授权请求此前从未被捕获

`approval/request` 和 `user-questions/request` 一样是 agent 作用域派发。
插件的授权监听器当时只是普通 `ctx.on`，**真实请求根本到不了它**
（模拟能通，真实不通）。已改为 `{ global: true, prepend: true }`，
并在 Home Assistant 决定后派发 `abort` 关闭客户端提示。

### 2. 改配置会让 MQTT 断线

`restartMqtt` 在一个 tick 内被调用两次时，两个连接用同一个 clientId，
broker 判定为「session taken over」，形成互相踢线，最终 `mqtt: offline`。
离线时监听器直接放开请求，表现为"插件没反应"。

修复：clientId 增加每实例随机后缀，替换连接不再被拒。

## 现在状态

```
health: { ok: true, pending: 0, mqtt: 'online' }
approval answerer registered (global+prepend)
question answerer registered (global+prepend)
```

## 仍待验证

真实的授权请求（需要开启审批权限后触发一次写操作）——
修复后尚未跑过真实用例，只验证了模拟路径与注册状态。
