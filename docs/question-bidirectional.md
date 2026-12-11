# 选项卡双向同步

## 目标

- 在客户端回答 → HA 里的选项卡消失
- 在 HA 回答 → 客户端的卡片消失

## 两个方向分别怎么实现

### 客户端回答 → HA 消失（已工作）

客户端的答案走 `next()` 回到插件，`appAnswer` 分支执行：

```js
pending.cancel(id);
client?.publish(`${TOPIC_ROOT}/question/state`, 'none');
publishPending('question-app-answered');
```

`publishPending()` 发现没有待答问题时，发布空的 select discovery 配置，
Home Assistant 会删除该实体。

### HA 回答 → 客户端消失（本轮修复）

难点：DSH 的问题用 `waterfall` 派发，**只能返回一个值**。插件抢先返回
Home Assistant 的答案后，typert gateway 转发给浏览器的那个请求仍然挂着，
客户端的选项卡卡片就一直显示。

修复方式：在返回之前派发 `abort` 事件。

```js
function endAppPrompt(request) {
  const signal = request?.signal;
  if (signal === undefined || typeof signal.dispatchEvent !== 'function') return;
  signal.dispatchEvent(new Event('abort'));
}
```

为什么是 `dispatchEvent` 而不是真正的 abort：

- typert 的转发流通过 `signal.addEventListener('abort', ...)` 结束，
  派发事件就能触发它，客户端随之关闭卡片；
- `signal.aborted` **仍是 false**，所以 `ask()` 不会把它判定为取消，
  工具依然返回 Home Assistant 给出的答案。

## 验证方式（无需人工）

用一个脚本扮演 Home Assistant：轮询插件的 `/pending`，发现题目后
通过 MQTT 命令主题作答，然后确认题目被清除。

实测日志：

```
14:02:45.201  publishPending(reason=question-request) total=1 head=question/q-mxj22lox-11
14:02:45.928  in-app prompt ended (abort event dispatched)
14:02:45.928  question answered from HA: {"selected":["蓝色"]}
```

脚本侧：

```
found question q-mxj22lox-11 options=['红色','蓝色','绿色']
question cleared after HA answer
```

## 已知边界

- 多选（multiSelect）题目仍走应用内，因为 HA 的 select 是单值实体。
- 没有任何选项的题目同样走应用内。
- 派发 `abort` 依赖 `request.signal` 是 EventTarget；若宿主未来改成
  不可派发的对象，`endAppPrompt` 会静默跳过（已 try/catch），
  表现为客户端卡片残留，功能不受影响。
