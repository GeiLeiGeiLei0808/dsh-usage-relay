# 选项卡回答：为什么之前一直失败

## 症状

HA 里能看到选项卡和选项，但选完之后 `ask_user_question` 工具收不到答案，
表现为「失败」，然后问题被应用内通道应答。

## 根本原因（已用自测证实）

在 `ctx.waterfall(scopeTarget(...), 'user-questions/request', ...)` 派发时，
自测抛出：

```
typert gateway: scoped Remote events require a non-empty Agent identity
```

这说明 DSH 的 **typert gateway 也在 `user-questions/request` 上注册了监听器**，
它负责把问题转发给客户端。它排在插件监听器**前面**，会先应答 waterfall，
于是插件永远轮不到。

之前尝试过的、都失败的方案：

| 尝试 | 结果 |
|---|---|
| `ctx.on('user-questions/request')` 直接注册 | 被 scope filter 挡掉，不触发 |
| `ctx.inject(['userQuestions'])` | 同上 |
| `createScope(ctx, agent)` + scoped `on` | scope tag 匹配成功，但 typert 已先应答 |
| 监听 `tool/call` 观察 | 能看到问题，但无法作答（不阻塞工具） |

## 正确解法

```js
ctx.on(
  'user-questions/request',
  (request, next) => {
    if (!settings.enabled || !settings.reportQuestions) return next();
    return answerFromHomeAssistant(request, next);
  },
  { global: true, prepend: true },
);
```

两个选项缺一不可：

- **`global: true`** —— 跳过 agent scope 过滤（否则监听器根本不会被考虑）
- **`prepend: true`** —— 插到 typert gateway **之前**（否则永远轮不到）

`answerFromHomeAssistant` 内部仍然调用 `next()`，所以：

- 应用内 prompt 照常显示
- 两边同时等待，**谁先答用谁**
- HA 先答 → 返回 HA 的选择；应用先答 → 走 `next()` 的结果

## 实测证据

```
13:58:26  publishPending(reason=question-request) total=1 head=question/q-mxj1x26d-10
13:58:30  question answered from HA: {"answers":[{"id":"prepend1","selected":["绿色"]}]}
```

`question answered from HA` 这一行证明答案是从 Home Assistant 回来并提交给工具的。

## 附带清理

- 移除了 `createScope` / `scopeTarget` 相关代码（不再需要）
- 移除了 `loadScopeApi()` 及其 `node:path` / `node:url` 导入

## 遗留

- `@deepseek-ai/dsh-scope` 不再被引用，`package.json` 无相关依赖
- `skipped` 选项与多选题目处理不变（多选仍回到应用内）
