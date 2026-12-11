# 授权请求：两条路径均验证通过

## 四项验证全部完成

| 路径 | 日志证据 | 结果 |
|---|---|---|
| 客户端答 → HA 消失 | 14:25:35 `approval-app-answered` | ✅ |
| HA 点「允许」→ 生效 | 14:27:29 `approval-answered` | ✅ |
| **HA 点「拒绝」→ 生效** | 14:28:09 `approval-answered` | ✅ |
| HA 答 → 客户端提示关闭 | `in-app prompt ended` | ✅ |

## HA 拒绝路径的成功日志

```
14:28:06.651  approval/request: enabled=true report=true client=true
14:28:09.006  publishPending(reason=approval-answered) total=0 head=none/-
14:28:09.007  in-app prompt ended (abort event dispatched)
```

**关键判据**：日志里没有 `approval-app-answered`，说明决定来自
Home Assistant 的 MQTT 命令，而不是应用内 UI。

工具返回 `approval ... was cancelled`（即 `rejected`），
且目标文件确实没有被创建 —— 拒绝生效，写操作没有执行。

## 完整链路

```
HA 点「拒绝」
  → dsh_token_monitor/pending/command  (payload: "deny <id>")
  → onCommand → pending.answer(id, 'deny')
  → waterfall 返回 'rejected'
  → endAppPrompt(request) 派发 abort，关闭客户端提示
  → publishPending 清理 HA 侧实体
  → 工具报 cancelled，写操作未执行
```

## 已修复的两个副作用

1. **日志重复**：一次决定打印两条 `approval-answered`
   （`onCommand` 与 `race().then()` 各发一次）。已在 `race().then()`
   中移除重复调用，`onCommand` 负责发布。

2. **卡死**（见 `freeze-incident.md`）：拦截型监听器无限等待会阻塞 agent。
   现在授权/选项卡都有 180 秒超时，超时后授权失败关闭、选项卡按跳过处理。

## 最终状态

```
health: { ok: true, pending: 0, mqtt: 'online' }
```

插件版本：5.4.0
