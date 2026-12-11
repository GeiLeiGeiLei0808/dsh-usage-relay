# dsh-usage-relay

把 [DeepSeek Harness](https://github.com/deepseek-ai) 的用量、余额、授权请求和选项卡
通过 MQTT 推送到 [Home Assistant](https://www.home-assistant.io/)。

与鲸鱼娘插件（`dsh-damage-pulse`）**完全独立**：那个插件负责应用内显示，这个插件只负责上报。

## 功能

| 功能 | 说明 |
|---|---|
| 用量与费用 | 今日 / 近 7 天 / 近 30 天 / 累计消费、调用次数、Token、缓存命中率 |
| 账户余额 | 通过宿主 `deepseekAccount` 服务读取，实时刷新 |
| **DSH 状态** | 实时显示智能体在做什么：`思考中` / `执行工具` / `等待回答` / `已结束` |
| 授权请求 | 工具需要授权时推到 HA，可用「允许 / 拒绝」按钮或手机通知决定 |
| 选项卡 | 把模型的选项推送到 HA 的 select 实体，也可在手机通知上直接点 |
| 对话结束 | 每轮结束推送时间戳，并可发一条「已结束」通知 |
| 待处理队列 | 显示当前等待你处理的请求，支持多个并发请求排队 |

## 实体

| 实体 | 说明 |
|---|---|
| `sensor.<前缀>_activity_<会话码>` | **每个对话一个**，实体名就是对话标题。轮次结束即删除 |
| `sensor.<前缀>_pending` | 待处理请求：`空闲` / `需要权限` / `需要回答` |
| `sensor.<前缀>_conversation` | 待处理请求所属的对话名称 |
| `sensor.<前缀>_message` | 智能体想说的话 / 问题内容 |
| `sensor.<前缀>_kind` | 请求类型 |
| `sensor.<前缀>_pending_count` | 队列长度 |
| `select.<前缀>_question` | 选项卡（有题目时存在） |
| `button.<前缀>_allow` / `_deny` | 授权按钮（有授权时存在） |

### 每个对话的状态实体

多对话并发时，每个对话有**自己的** `activity` 实体：

- 实体名 = 该对话的标题（`original_name`）
- 状态：`思考中` / `执行工具` / `等待授权` / `等待回答` / `已结束`
- 属性：`conversation` / `tool` / `session` / `since`
- **这一轮结束就删除** —— 它表示"现在在做什么"，不是历史记录

因为会随时间创建和删除，实体 id 用会话 uuid 前 8 位（`_activity_452d1391`），
这样同一个对话在整个生命周期里 id 稳定，标题变化也不会换实体。

同时存在的实体数量可用 `maxActivityEntities` 限制（默认 `0` = 不限制），
超出时删除最旧的。

> Home Assistant 的 `friendly_name` 在有 device 关联时会带上设备名前缀，
> 但注册表里的 `original_name` 就是纯对话标题。通知里用 MQTT 消息携带的
> `conversation` 字段，它与 `original_name` 完全一致，且不受实体删除影响。

双向同步：在应用内回答后 HA 的实体消失；在 HA 回答后应用内的提示也关闭。

## 安装

```bash
# 从本地目录安装
dsh plugin --profile <profile> add /path/to/dsh-usage-pulse
```

或在 DSH 的插件管理界面里从目录安装。

需要 DeepSeek Harness 0.2.x。插件**不声明任何 peer 依赖**，所以 DSH 升级不会让它失效。

## 配置

设置页在 DSH 的 **设置 → Home Assistant 上报**。

### MQTT broker

| 字段 | 默认 | 说明 |
|---|---|---|
| 地址 | **空** | 必填，填写你自己的 MQTT broker 地址 |
| 端口 | `1883` | |
| 用户名 | **空** | 需要认证时填写 |
| 密码 | 空 | 存于宿主凭据库，不写进配置文件 |

插件**不预置任何 broker 地址或账号**：装好后需要自己填，填了才会连接。
未填地址时插件不连网、不推送任何数据。

### 命名

| 字段 | 默认 | 说明 |
|---|---|---|
| MQTT 主题前缀 | `dsh_token_monitor` | 所有 topic 的根 |
| 实体 ID 前缀 | `dsh_usage_relay` | `sensor.<前缀>_pending` 等 |
| 设备名称 | `DeepSeek Harness 用量` | HA 里显示的设备名 |

> 改前缀会让旧实体变成孤儿，需要在 HA 里手动删除。

### 上报内容（逐项开关）

`enabled` 总开关，以及：

- `reportUsage` — 用量与费用
- `reportBalance` — 账户余额
- `reportTurnEnd` — 对话结束
- `reportPendingDetail` — 对话名称 / 智能体消息 / 请求类型
- `reportPendingCount` — 待处理数量

### 交互（逐项开关）

- `reportApprovals` — 是否上报授权请求
- `approvalButtons` — 是否在 HA 上提供允许 / 拒绝按钮
- `reportQuestions` — 是否上报选项卡
- `questionIncludeSkip` — 选项卡是否附加「跳过」选项

### 高级

- `publishDiscovery` — 是否发布 HA 发现配置（关闭后不再自动创建实体）
- `mqttRetain` — 是否保留消息（关闭后 HA 重启会丢状态）
- `intervalSeconds` — 定期推送间隔，默认 60
- `answerTimeoutSeconds` — 等待作答上限，默认 180

**超时是安全阀**：如果 HA 和应用内都不回答，超时后授权按「拒绝」失败关闭、
选项卡按「跳过」处理。没有它，一个没人回答的请求会永久阻塞智能体。

### 对话结束通知的内容

`turnEndContent` 有两种方案：

| 值 | 通知正文 |
|---|---|
| `status`（默认） | `已结束` —— 只告诉你这一轮完成了 |
| `reply` | 这条回复的**正文**（AI 给出的结论），超过 400 字截断 |

通知的标题始终是对话名。插件把结果放在 `turn/ended` 的 `message` 字段里，
自动化直接用：

```yaml
title: "{{ trigger.payload_json.conversation }}"
message: "{{ trigger.payload_json.message }}"
```

`message` 会根据设置自动切换，自动化不需要改。

## MQTT 主题

默认前缀 `dsh_token_monitor`：

| 主题 | 方向 | 说明 |
|---|---|---|
| `…/state` | → | 用量与余额的 JSON（兼容旧 Python bridge 的字段名） |
| `…/status` | → | `online` / `offline` |
| `…/activity/<会话码>/state` | → | `思考中` / `执行工具` / `等待授权` / `等待回答` |
| `…/activity/<会话码>/detail` | → | JSON：`conversation` / `tool` / `session` / `since` |
| `…/pending/request` | → | **一条 JSON 快照**：state / conversation / message / count / options / id |
| `…/pending/state` | → | `空闲` / `需要权限` / `需要回答` |
| `…/pending/conversation` | → | 对话名称 |
| `…/pending/message` | → | 智能体消息 |
| `…/pending/kind` | → | 请求类型 |
| `…/pending/count` | → | 队列长度 |
| `…/pending/command` | ← | `allow` / `deny`（作用于最早的授权）或 `allow <id>` |
| `…/pending/result` | → | 命令处理结果 |
| `…/question/options` | → | 当前选项 JSON 数组 |
| `…/question/id` | → | 当前问题 id |
| `…/question/selected` | → | select 实体的状态 |
| `…/question/command` | ← | 选项标签，或 `跳过` |
| `…/question/result` | → | 结果 |
| `…/approval/state` | → | 当前授权 id 或 `none` |
| `…/turn/ended` | → | **非保留**，每轮结束发一次：`conversation` / `entity_id` / `state` / **`message`** / `mode` / `at` |

## Home Assistant 自动化

只需要**一条**自动化：推送通知 + 处理按钮点击。

用 `trigger.id` 区分三种来源（授权请求 / 选项卡请求 / 按钮点击）：

```yaml
- id: dsh_ha_bridge
  alias: DSH 授权与选项卡通知
  triggers:
  - trigger: mqtt
    id: approval
    topic: dsh_token_monitor/pending/request
    value_template: "{{ value_json.state }}"
    payload: 需要权限
  - trigger: mqtt
    id: question
    topic: dsh_token_monitor/pending/request
    value_template: "{{ value_json.state }}"
    payload: 需要回答
  - trigger: event
    id: action
    event_type: mobile_app_notification_action
  actions:
  - choose:
    - conditions:
      - condition: trigger
        id: approval
      sequence:
      - action: notify.mobile_app_<你的设备>
        data:
          title: "{{ trigger.payload_json.conversation }}"
          message: "{{ trigger.payload_json.message }}"
          data:
            actions:
            - action: DSH_APPROVE
              title: 允许
            - action: DSH_DENY
              title: 拒绝
    - conditions:
      - condition: trigger
        id: question
      sequence:
      - action: notify.mobile_app_<你的设备>
        data:
          title: "{{ trigger.payload_json.conversation }}"
          message: "{{ trigger.payload_json.message }}"
          data:
            actions:
            - action: DSH_OPT_1
              title: "{{ trigger.payload_json.options[0] }}"
            - action: DSH_OPT_2
              title: "{{ trigger.payload_json.options[1] }}"
            - action: DSH_SKIP
              title: 跳过
    - conditions:
      - condition: trigger
        id: action
      - condition: template
        value_template: "{{ (trigger.event.data.action | default('')).startswith('DSH_') }}"
      sequence:
      - variables:
          act: "{{ trigger.event.data.action }}"
          opts: "{{ state_attr('select.dsh_usage_relay_question', 'options') or [] }}"
      - choose:
        - conditions:
          - condition: template
            value_template: "{{ act == 'DSH_APPROVE' }}"
          sequence:
          - action: mqtt.publish
            data:
              topic: dsh_token_monitor/pending/command
              payload: allow
        - conditions:
          - condition: template
            value_template: "{{ act == 'DSH_DENY' }}"
          sequence:
          - action: mqtt.publish
            data:
              topic: dsh_token_monitor/pending/command
              payload: deny
        - conditions:
          - condition: template
            value_template: "{{ act == 'DSH_SKIP' }}"
          sequence:
          - action: mqtt.publish
            data:
              topic: dsh_token_monitor/question/command
              payload: 跳过
        - conditions:
          - condition: template
            value_template: "{{ act in ['DSH_OPT_1', 'DSH_OPT_2', 'DSH_OPT_3'] }}"
          sequence:
          - variables:
              idx: "{{ act.split('_')[-1] | int - 1 }}"
          - action: mqtt.publish
            data:
              topic: dsh_token_monitor/question/command
              payload: "{{ opts[idx] if opts | count > idx else '跳过' }}"
  mode: queued
  max: 20
```

完整版（含按选项数动态生成按钮）见 [docs/ha-automation.yml](docs/ha-automation.yml)。

**注意**：iOS 的按钮用**动态 actions**，**不要**写 `push.category` ——
写了会让 iOS 找不到该 category 而**丢弃全部按钮**。详情见
[docs/ios-notification-actions.md](docs/ios-notification-actions.md)。

## 依赖

无 npm 依赖。MQTT 3.1.1 客户端是手写的（`mqtt.js`），不引入第三方包，
这样升级 DSH 时不会因为依赖冲突导致插件失效。

## 已知限制

- iOS 通知最多 **4 个按钮**，选项多于三个时请到 HA 的 select 实体里选。
- HA 的 select 是单值实体，多选题仍回到应用内回答。
- 修改主题前缀 / 实体前缀后，旧实体需要手动清理。

## 开发

```bash
node --check index.js          # 语法
node probe-apply.mjs           # 用 mock ctx 真正跑一遍 apply()
node selftest-*.mjs            # 六套自测
```

`probe-apply.mjs` 很重要：语法检查发现不了 `apply()` 里的 `ReferenceError`，
那种错误会让 DSH 整个进程崩掉。

发布前还要跑两个审计脚本（需要 Python 3）：

```bash
python scripts/audit-portability.py .
python scripts/audit-encoding.py .
```

- `audit-portability.py` — 检查是否有外部 npm 依赖、缺失的相对导入、
  未写进 `package.json files` 的运行时文件，以及**任何硬编码的路径、
  LAN 地址、token、真实设备服务名或会话 id**
- `audit-encoding.py` — 检查 mojibake（错误的代码页写入会留下 PUA 字符）

## 可移植性

这个插件**不依赖任何一台特定机器**：

- 只用 Node 内置模块，零 npm 依赖
- 历史数据路径取 `DSH_HOME` 或 `~/.dsh`，日志写到系统临时目录
- MQTT 地址、用户名、密码**默认全空**，装好必须自己填；不填就不连网
- 命名（主题前缀 / 实体前缀 / 设备名）有通用默认值，但可改
- 全新安装、零配置时 `apply()` 正常完成，只是不连接

装到新机器后要做的三件事：

1. 填 MQTT 地址（设置 → Home Assistant 上报）
2. 按需打开各项上报开关
3. 把 `docs/ha-automation.yml` 里的自动化粘贴到你的 HA，
   并把 `notify.mobile_app_your_phone` 换成你自己的设备服务名

## 许可

MIT
