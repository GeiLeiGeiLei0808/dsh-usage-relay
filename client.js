/**
 * dsh-usage-relay — browser half: the settings section.
 *
 * Adds a "Usage relay" page to Settings with the report toggles and the MQTT
 * connection details. It talks to this plugin's own local routes, which already
 * sit behind the host's browser authentication, so no extra secret handling is
 * needed on the client.
 */
window.__ModuleLoader__.load({
  id: 'dsh-usage-relay',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/api/usage-relay';

    async function loadSettings() {
      const response = await fetch(`${API}/settings`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error(`读取失败 (HTTP ${response.status})`);
      return (await response.json()).settings;
    }

    async function patchSettings(patch) {
      const response = await fetch(`${API}/settings`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error?.message ?? `保存失败 (HTTP ${response.status})`);
      return body.settings;
    }

    const label = { fontSize: 13, fontWeight: 600, marginBottom: 6, display: 'block' };
    const input = {
      width: '100%', padding: '7px 10px', fontSize: 13, borderRadius: 8,
      border: '1px solid rgba(128,128,128,0.35)', background: 'transparent',
      color: 'inherit', boxSizing: 'border-box',
    };
    const row = { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', fontSize: 13 };
    const card = {
      border: '1px solid rgba(128,128,128,0.22)', borderRadius: 10,
      padding: '14px 16px', marginBottom: 14,
    };
    const hint = { fontSize: 12, opacity: 0.65, marginTop: 4 };

    /** Shared look for the simulation buttons. */
    const buttonStyle = {
      padding: '6px 14px', fontSize: 12, borderRadius: 7,
      border: '1px solid rgba(128,128,128,0.35)',
      background: 'rgba(60,120,216,0.14)', color: 'inherit', cursor: 'pointer',
    };

    /** What gets reported to Home Assistant. */
    const REPORT_TOGGLES = [
      ['enabled', '启用上报', '总开关：关闭后不再向 Home Assistant 推送任何数据'],
      ['reportUsage', '用量与费用', '今日、近 7/30 天与累计消费'],
      ['reportBalance', '账户余额', 'DeepSeek 账户钱包余额'],
      ['reportActivity', '每个对话的状态实体', '实体名就是对话标题，这一轮结束就删除'],
      ['reportTurnEnd', '对话结束通知', '每轮结束发一条 MQTT 消息，可用于手机通知'],
      ['reportPendingDetail', '请求详情', '对话名称 / 智能体消息 / 请求类型'],
      ['reportPendingCount', '待处理数量', '队列中还有多少个请求'],
    ];

    /** The interactive pair: what the agent asks, and how you answer it. */
    const INTERACTION_TOGGLES = [
      ['reportApprovals', '上报授权请求', '工具需要授权时推到 HA'],
      ['approvalButtons', '授权按钮', '在 HA 上提供允许 / 拒绝'],
      ['reportQuestions', '上报选项卡', '把模型的选项推送到 HA'],
      ['questionIncludeSkip', '选项卡带「跳过」', '下拉里附加一个跳过选项'],
    ];

    /** Low-level behaviour most people never change. */
    const ADVANCED_TOGGLES = [
      ['publishDiscovery', '发布 HA 发现配置', '关闭后不再自动创建实体'],
      ['mqttRetain', '保留消息（retain）', '关闭后 HA 重启会丢失状态，一般应保持开启'],
    ];

    function Section() {
      const [settings, setSettings] = React.useState(null);
      const [status, setStatus] = React.useState({ kind: 'idle', text: '' });
      const [password, setPassword] = React.useState('');
      const [results, setResults] = React.useState([]);

      const reload = React.useCallback(async () => {
        try {
          setSettings(await loadSettings());
          setStatus({ kind: 'idle', text: '' });
        } catch (error) {
          setStatus({ kind: 'error', text: error.message });
        }
      }, []);

      React.useEffect(() => {
        reload();
      }, [reload]);

      /** Ask the plugin to push a fake request so the HA side can be checked. */
      const simulate = React.useCallback(async body => {
        try {
          const response = await fetch(`${API}/simulate`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(payload?.error?.message ?? `模拟失败 (HTTP ${response.status})`);
          setStatus({ kind: 'ok', text: `已推送 ${payload.id}，请到 Home Assistant 操作` });
          // Poll for the outcome so the page shows what HA actually chose.
          const timer = window.setInterval(async () => {
            try {
              const list = await (await fetch(`${API}/simulate/result`, { credentials: 'same-origin', cache: 'no-store' })).json();
              setResults(Array.isArray(list) ? list : []);
              if (Array.isArray(list) && list.some(item => item.id === payload.id)) window.clearInterval(timer);
            } catch {
              window.clearInterval(timer);
            }
          }, 2000);
          window.setTimeout(() => window.clearInterval(timer), 130_000);
        } catch (error) {
          setStatus({ kind: 'error', text: error.message });
        }
      }, []);

      /** Push two requests at once to exercise the queue. */
      const simulateTwo = React.useCallback(async () => {
        await simulate({ kind: 'approval' });
        await new Promise(r => setTimeout(r, 300));
        await simulate({ kind: 'question', options: ['选项 A', '选项 B'] });
      }, [simulate]);

      const save = React.useCallback(async patch => {
        try {
          setSettings(await patchSettings(patch));
          setStatus({ kind: 'ok', text: '已保存' });
        } catch (error) {
          setStatus({ kind: 'error', text: error.message });
        }
      }, []);

      if (settings === null) {
        return h('div', { style: { padding: 20, fontSize: 13, opacity: 0.7 } },
          status.kind === 'error' ? `无法读取设置：${status.text}` : '正在读取设置…');
      }

      /** One checkbox row; saving happens on change so nothing needs a submit. */
      const toggleRows = list => list.map(([key, title, description]) =>
        h('label', { key, style: { ...row, cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: settings[key] === true,
            onChange: event => {
              const checked = event.target.checked;
              setSettings(current => ({ ...current, [key]: checked }));
              save({ [key]: checked });
            },
          }),
          h('span', null, title),
          h('span', { style: { ...hint, marginTop: 0 } }, description),
        ),
      );

      return h('div', { style: { padding: '4px 4px 24px' } },
        h('h2', { style: { fontSize: 17, margin: '0 0 4px' } }, 'Home Assistant 上报'),
        h('p', { style: { ...hint, marginBottom: 16 } },
          '把 DeepSeek Harness 的用量、余额与交互推送到 Home Assistant。'),

        h('div', { style: card },
          h('div', { style: { ...label, marginBottom: 10 } }, '上报内容'),
          ...toggleRows(REPORT_TOGGLES),
        ),

        h('div', { style: card },
          h('div', { style: { ...label, marginBottom: 10 } }, '交互'),
          ...toggleRows(INTERACTION_TOGGLES),
          h('div', { style: { height: 12 } }),
          h('label', { style: label }, '对话结束通知的内容'),
          h('select', {
            style: { ...input, cursor: 'pointer' },
            value: settings.turnEndContent,
            onChange: event => {
              const value = event.target.value;
              setSettings(c => ({ ...c, turnEndContent: value }));
              save({ turnEndContent: value });
            },
          },
            h('option', { value: 'status' }, '方案一：显示「已结束」'),
            h('option', { value: 'reply' }, '方案二：显示 AI 的结论'),
          ),
          h('div', { style: hint },
            settings.turnEndContent === 'reply'
              ? '通知正文会是这条回复的正文，超过 400 字会截断。'
              : '通知正文固定为「已结束」，只告诉你这一轮完成了。'),
        ),

        h('div', { style: card },
          h('div', { style: { ...label, marginBottom: 10 } }, 'MQTT broker'),
          h('label', { style: label }, '地址'),
          h('input', {
            style: input, value: settings.mqttHost, placeholder: '例如 192.168.1.100 或 broker.local',
            onChange: event => setSettings(c => ({ ...c, mqttHost: event.target.value })),
            onBlur: event => save({ mqttHost: event.target.value }),
          }),
          settings.mqttHost === ''
            ? h('div', { style: hint }, '未填写地址时不会连接，也不会推送任何数据。')
            : null,
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '端口'),
          h('input', {
            style: input, type: 'number', value: settings.mqttPort,
            onChange: event => setSettings(c => ({ ...c, mqttPort: Number(event.target.value) })),
            onBlur: event => save({ mqttPort: Number(event.target.value) }),
          }),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '用户名'),
          h('input', {
            style: input, value: settings.mqttUsername,
            onChange: event => setSettings(c => ({ ...c, mqttUsername: event.target.value })),
            onBlur: event => save({ mqttUsername: event.target.value }),
          }),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '密码'),
          h('input', {
            style: input, type: 'password', value: password, placeholder: '留空则不修改',
            onChange: event => setPassword(event.target.value),
          }),
          h('div', { style: { height: 8 } }),
          h('button', {
            type: 'button',
            disabled: password === '',
            onClick: async () => {
              try {
                const response = await fetch(`${API}/password`, {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ password }),
                });
                const body = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(body?.error?.message ?? `保存失败 (HTTP ${response.status})`);
                setPassword('');
                setStatus({ kind: 'ok', text: '密码已保存，正在重连' });
              } catch (error) {
                setStatus({ kind: 'error', text: error.message });
              }
            },
            style: {
              padding: '6px 14px', fontSize: 12, borderRadius: 7,
              border: '1px solid rgba(128,128,128,0.35)',
              background: password === '' ? 'transparent' : 'rgba(60,120,216,0.14)',
              color: 'inherit', cursor: password === '' ? 'not-allowed' : 'pointer',
              opacity: password === '' ? 0.5 : 1,
            },
          }, '保存密码'),
          h('div', { style: hint },
            '密码保存在宿主凭据库中，不会写进配置文件。修改后会立即重连。'),
        ),

        h('div', { style: card },
          h('div', { style: { ...label, marginBottom: 10 } }, '命名'),
          h('div', { style: hint },
            '改动后旧的实体不会自动消失，请在 Home Assistant 里删除它们（或改回原值）。'),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, 'MQTT 主题前缀'),
          h('input', {
            style: input, value: settings.topicPrefix, placeholder: 'dsh_token_monitor',
            onChange: event => setSettings(c => ({ ...c, topicPrefix: event.target.value })),
            onBlur: event => save({ topicPrefix: event.target.value }),
          }),
          h('div', { style: hint }, `实体状态发布在 ${settings.topicPrefix}/… 之下。`),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '实体 ID 前缀'),
          h('input', {
            style: input, value: settings.entityPrefix, placeholder: 'dsh_usage_relay',
            onChange: event => setSettings(c => ({ ...c, entityPrefix: event.target.value })),
            onBlur: event => save({ entityPrefix: event.target.value }),
          }),
          h('div', { style: hint },
            `例如 sensor.${settings.entityPrefix}_pending。只能用小写字母、数字和下划线。`),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '设备名称'),
          h('input', {
            style: input, value: settings.deviceName, placeholder: 'DeepSeek Harness 用量',
            onChange: event => setSettings(c => ({ ...c, deviceName: event.target.value })),
            onBlur: event => save({ deviceName: event.target.value }),
          }),
          h('div', { style: hint }, 'Home Assistant 里这些实体所属的设备。'),
        ),

        h('div', { style: card },
          h('div', { style: { ...label, marginBottom: 10 } }, '高级'),
          ...toggleRows(ADVANCED_TOGGLES),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '推送间隔（秒）'),
          h('input', {
            style: input, type: 'number', min: 5, max: 3600, value: settings.intervalSeconds,
            onChange: event => setSettings(c => ({ ...c, intervalSeconds: Number(event.target.value) })),
            onBlur: event => save({ intervalSeconds: Number(event.target.value) }),
          }),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '等待作答上限（秒）'),
          h('input', {
            style: input, type: 'number', min: 10, max: 3600, value: settings.answerTimeoutSeconds,
            onChange: event => setSettings(c => ({ ...c, answerTimeoutSeconds: Number(event.target.value) })),
            onBlur: event => save({ answerTimeoutSeconds: Number(event.target.value) }),
          }),
          h('div', { style: hint },
            '超时后授权按「拒绝」处理、选项卡按「跳过」处理，避免智能体一直卡住。'),
          h('div', { style: { height: 10 } }),
          h('label', { style: label }, '状态实体数量上限'),
          h('input', {
            style: input, type: 'number', min: 0, max: 200, value: settings.maxActivityEntities,
            onChange: event => setSettings(c => ({ ...c, maxActivityEntities: Number(event.target.value) })),
            onBlur: event => save({ maxActivityEntities: Number(event.target.value) }),
          }),
          h('div', { style: hint },
            '多个对话同时运行时最多保留几个状态实体。0 = 不限制；超出时删除最旧的。'),
        ),

        h('div', { style: card },
          h('div', { style: { ...label, marginBottom: 6 } }, '模拟测试'),
          h('div', { style: { ...hint, marginBottom: 10 } },
            '真实请求还没出现时，用这两个按钮把一条假的授权请求 / 选项卡推到 Home Assistant，' +
            '在 HA 里点“允许”“拒绝”或选择选项卡，结果会显示在下面。'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              onClick: () => simulate({ kind: 'approval' }),
              style: buttonStyle,
            }, '模拟授权请求'),
            h('button', {
              type: 'button',
              onClick: () => simulate({ kind: 'question', options: ['选项 A', '选项 B', '选项 C'] }),
              style: buttonStyle,
            }, '模拟选项卡（3 个选项）'),
            h('button', {
              type: 'button',
              onClick: () => simulate({
                kind: 'question',
                options: ['方案一', '方案二', '方案三', '方案四', '方案五', '方案六', '方案七', '方案八'],
              }),
              style: buttonStyle,
            }, '模拟 8 选项选项卡'),
            h('button', {
              type: 'button',
              onClick: () => simulateTwo(),
              style: buttonStyle,
            }, '模拟两个并发请求'),
          ),
          results.length === 0
            ? null
            : h('div', { style: { marginTop: 12, fontSize: 12 } },
                h('div', { style: { ...label, fontSize: 12 } }, '最近的模拟结果'),
                ...results.slice(-5).reverse().map(r =>
                  h('div', { key: `${r.id}-${r.at}`, style: { padding: '3px 0', opacity: 0.85 } },
                    `${r.kind === 'approval' ? '授权' : '选项卡'} ${r.id} → `,
                    h('strong', null, r.choice === 'timeout' ? '超时未响应' : r.choice),
                  ),
                ),
              ),
        ),

        status.kind === 'idle'
          ? null
          : h('div', {
              style: {
                fontSize: 12, marginBottom: 10,
                color: status.kind === 'error' ? '#c62828' : '#2e7d32',
              },
            }, status.text),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'usage-relay',
              order: 60,
              label: () => 'Home Assistant 上报',
            },
            Section,
          ),
        );
      },
    };
  },
});
