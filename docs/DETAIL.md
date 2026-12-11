# Home Assistant 上报（dsh-usage-relay）

把 DeepSeek Harness 的用量、余额与**交互**推送到 Home Assistant，并支持在 HA 里直接作答。

与鲸鱼娘插件（`dsh-damage-pulse`）**互相独立**：那个负责应用内的余额卡与计费，这个只负责对外上报。

## 沿用旧主题（重要）

插件使用 **`dsh_token_monitor`** 作为 MQTT 主题根、设备和 unique_id 前缀，
与之前那套 Python bridge 完全一致。因此：

- 原有的 10 个实体（`sensor.deepseek_harness_*`）**名称和 ID 都不变**；
- 基于它们写的自动化**不需要修改**；
- 旧 Python bridge 已停止并移出启动文件夹（备份在 `ha-dsh/DSH Token Bridge.lnk.disabled`）。

## 实体

同一个设备「DeepSeek Harness 用量」下：

| 实体 | 说明 |
|---|---|
| 原有 10 个传感器 | 今日消费、账户余额、近7天/30天消费、累计消费、请求数、Token、缓存命中率、活跃天数、今日调用次数 |
| `button.*_yun_xu` / `*_ju_jue` | 允许 / 拒绝当前授权请求 |
| `sensor.*_dai_chu_li_qing_qiu` | 当前待处理请求 |
| `sensor.*_zui_jin_dui_hua_jie_shu` | 最近一轮对话结束时间 |
| `select.*_xuan_xiang_ka` | 选项卡（仅在有题目时出现） |

## 设置页：模拟测试

设置 → **Home Assistant 上报** → 底部「模拟测试」：

- **模拟授权请求**：推一条假的授权到 HA，去 HA 点「允许」「拒绝」，结果回到设置页显示。
- **模拟选项卡（3 个选项）** / **模拟 8 选项选项卡**：验证 select 选项能随题目变化。

这样不用等真实请求，就能验证整条链路。

## 选项卡为什么能动态变

HA 的 MQTT `select` 必须静态声明 `options`（无 `options_topic`），但允许**重新发布发现配置**更新实体。
插件在每次题目变化时重新发布 select 配置，题目结束后发布空配置移除实体。

## 已知限制

- 仅支持**单选**题目；多选或自由文本题目仍需在应用内作答。
- 模拟请求默认 120 秒后超时。
- HA 首次识别新实体需重新加载 MQTT 集成。
