# 选项卡一闪就消失 —— 根因与修复记录

## 现象

设置页点「模拟选项卡」后，HA 里的 select 实体出现约 1 秒就被删除。

## 实测证据（插件自身的 trace 日志）

日志位置：`%TEMP%\dsh-usage-relay-boot.log`

修复前的关键行：

```
routes attaching
route FAILED /api/usage-relay/simulate: webserver: duplicate exact route "/api/usage-relay/simulate"
0/10 routes registered under /api/usage-relay
```

以及 MQTT 追踪（`trace-simulate.py`）：

```
21:07:59  CONFIG    {"name":"选项卡","unique_id":"dsh_token_monitor_question",...}
21:08:00  WITHDRAWN (empty)
```

## 两个独立缺陷

### 1. 旧实例占着路由，新代码从未生效（主因）

`server.register()` 返回的 disposer 被丢弃，`web.effect` 的清理函数写成
`return () => undefined`。于是插件卸载/重载时路由从不释放：

- 新实例注册全部失败（`duplicate exact route`）
- 请求仍由**旧模块实例**处理，改多少代码都没用

**修复**：保存每个 disposer，在 effect 清理时逆序调用，真正释放路由。

### 2. 模拟项被自己立刻结算

`pending.add(kind, id, data, executor)` 的第四个参数是**立即调用**的 executor：

```js
// 错误：executor 立刻执行 choice => answer(choice)，promise 当场 resolve
pending.add('question', id, {...}, choice => answer(choice));
```

于是 120s 超时竞争变成了“立即完成 → cancel → 发空配置删除”。

**修复**：不再传 executor，改为 `await entry.promise`；
`add()` 也改成 executor 可选，并写明误用风险。

## 额外修复

- select 的 `state_topic` 从未发布过值 → HA 显示“不可用”。现在创建时先用第一个选项初始化。
- 每 60 秒重复发布相同配置会让 HA 拆除重建实体（看起来像闪烁）→ 改为只在题目或选项变化时发布。

## 验证方式

测试文件（均可独立运行）：

| 文件 | 覆盖内容 |
|---|---|
| `selftest-no-selfsettle.mjs` | 注册后不自结算、无调用点误传 executor |
| `selftest-question.mjs` | 问题在无应答时持续存在、答题后清除、8 选项保留 |
| `selftest-relay2.mjs` | 设置规范化、pending 注册表、MQTT 编解码 |

```powershell
# Node 与 DSH 自带的一致，否则原生依赖可能不匹配
$env:ELECTRON_RUN_AS_NODE='1'
& "<DeepSeek Harness 安装目录>\DeepSeek Harness.exe" .\selftest-no-selfsettle.mjs
```

重启后应看到 trace 里 `10/10 routes registered`，且不再出现 `duplicate exact route`。
