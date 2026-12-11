/**
 * Plugin settings for dsh-usage-relay.
 *
 * Non-secret fields live on this plugin's profile row and are written through
 * the config editor. The MQTT password is a secret and is stored as a
 * credentials record under this plugin's own scope, never in configuration.
 */

/** Record id under `<plugin scope>/<id>` for the MQTT password. */
export const MQTT_PASSWORD_RECORD = 'mqtt';

/**
 * Topic and entity names are kept at their historical values by default, but
 * every deployment-specific value is EMPTY.
 *
 * The broker address and username have no default on purpose: a published
 * default would point every new install at one specific machine, and would leak
 * that machine's address and account name to everyone who reads the source.
 * Only values that are genuinely the same for everybody carry a default.
 */
export const DEFAULTS = Object.freeze({
  enabled: true,

  // ---- broker (no defaults: each install must provide its own) ----------
  mqttHost: '',
  mqttPort: 1883,
  mqttUsername: '',
  /** Namespace for every published topic. */
  topicPrefix: 'dsh_token_monitor',
  /** `unique_id`/`default_entity_id` prefix in Home Assistant. */
  entityPrefix: 'dsh_usage_relay',
  /** Name of the Home Assistant device these entities belong to. */
  deviceName: 'DeepSeek Harness 用量',

  // ---- cadence ----------------------------------------------------------
  intervalSeconds: 60,
  /**
   * How long an approval or question waits before the plugin gives up.
   *
   * This is a safety valve, not a preference: without a bound, a request that
   * neither Home Assistant nor the in-app UI answers blocks the agent forever
   * (observed as a frozen desktop client). On expiry an approval fails closed
   * and a question reports a skip.
   */
  answerTimeoutSeconds: 180,

  // ---- what gets reported ----------------------------------------------
  reportUsage: true,
  reportBalance: true,
  reportApprovals: true,
  reportQuestions: true,
  reportTurnEnd: true,
  /** The live "what is the agent doing right now" sensor. */
  reportActivity: true,
  /**
   * How many per-conversation activity entities may exist at once.
   *
   * `0` means no limit. Entities are removed when their conversation's turn
   * ends, so this only matters when several conversations run concurrently
   * and each keeps a live entity.
   */
  maxActivityEntities: 0,
  /** The three "what is being asked" sensors. */
  reportPendingDetail: true,
  /** How many requests are queued. */
  reportPendingCount: true,

  /**
   * What the turn-end notification says.
   *
   * - `status`  → 正文是「已结束」
   * - `reply`   → 正文是这条回复的正文（AI 给出的结论），长了会截断
   */
  turnEndContent: 'status',

  // ---- interaction detail ----------------------------------------------
  /** Expose 允许/拒绝 buttons while an approval waits. */
  approvalButtons: true,
  /** Append a 跳过 choice to every question select. */
  questionIncludeSkip: true,

  // ---- transport detail -------------------------------------------------
  /** Publish retained messages, so HA restores state after a restart. */
  mqttRetain: true,
  /** Publish Home Assistant MQTT discovery configs at all. */
  publishDiscovery: true,
});

/** Fields this plugin accepts on its own configuration row. */
const FIELD_TYPES = {
  enabled: 'boolean',
  mqttHost: 'string',
  mqttPort: 'number',
  mqttUsername: 'string',
  topicPrefix: 'string',
  entityPrefix: 'string',
  deviceName: 'string',
  intervalSeconds: 'number',
  answerTimeoutSeconds: 'number',
  reportUsage: 'boolean',
  reportBalance: 'boolean',
  reportApprovals: 'boolean',
  reportQuestions: 'boolean',
  reportTurnEnd: 'boolean',
  reportActivity: 'boolean',
  maxActivityEntities: 'number',
  reportPendingDetail: 'boolean',
  reportPendingCount: 'boolean',
  approvalButtons: 'boolean',
  questionIncludeSkip: 'boolean',
  turnEndContent: 'string',
  mqttRetain: 'boolean',
  publishDiscovery: 'boolean',
};

/** Coerce a stored value to its declared type; fall back to the default. */
function coerce(name, value, fallback) {
  const type = FIELD_TYPES[name];
  if (type === 'boolean') return typeof value === 'boolean' ? value : fallback;
  if (type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  return typeof value === 'string' ? value : fallback;
}

/**
 * Make a string usable as one MQTT topic level.
 *
 * A prefix with `/`, `+`, `#` or whitespace would silently change the topic
 * tree (or create a wildcard), so those characters are stripped rather than
 * accepted and rejected later at publish time.
 */
export function normalizeTopicLevel(value, fallback) {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[/+#\s]+/g, '_')
    .replace(/[^A-Za-z0-9_.-]/g, '')
    .slice(0, 64);
  return cleaned === '' ? fallback : cleaned;
}

/** Make a string usable as a Home Assistant entity-id prefix. */
export function normalizeEntityPrefix(value, fallback) {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 48);
  return cleaned === '' ? fallback : cleaned;
}

/**
 * Normalize a raw config row.
 * @param raw the row's `config` object, possibly undefined.
 * @returns a complete settings object with defaults applied.
 */
export function normalizeSettings(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const name of Object.keys(FIELD_TYPES)) {
    out[name] = coerce(name, source[name], DEFAULTS[name]);
  }
  // Guard the transport envelope so a bad value cannot break the socket.
  out.mqttPort = Math.min(65535, Math.max(1, Math.round(out.mqttPort)));
  out.mqttHost = out.mqttHost.trim();
  out.mqttUsername = out.mqttUsername.trim();
  // Keep the safety valve meaningful: too short would cut off a human reading
  // the prompt, too long would reintroduce the freeze it exists to prevent.
  out.answerTimeoutSeconds = Math.min(3600, Math.max(10, Math.round(out.answerTimeoutSeconds)));
  out.intervalSeconds = Math.min(3600, Math.max(5, Math.round(out.intervalSeconds)));
  // 0 means unlimited; otherwise keep it a small positive integer.
  out.maxActivityEntities = Math.min(200, Math.max(0, Math.round(out.maxActivityEntities)));
  // These two end up inside topics and entity ids, so they must stay valid.
  out.topicPrefix = normalizeTopicLevel(out.topicPrefix, DEFAULTS.topicPrefix);
  out.entityPrefix = normalizeEntityPrefix(out.entityPrefix, DEFAULTS.entityPrefix);
  const deviceName = String(out.deviceName ?? '').trim().slice(0, 64);
  out.deviceName = deviceName === '' ? DEFAULTS.deviceName : deviceName;
  // Only these two values are meaningful; anything else falls back to status.
  out.turnEndContent = out.turnEndContent === 'reply' ? 'reply' : 'status';
  return out;
}

/** Names a client may patch. */
export function isEditableField(name) {
  return Object.prototype.hasOwnProperty.call(FIELD_TYPES, name);
}

/**
 * Persist a patch onto this plugin's configuration row.
 *
 * Uses the host config editor so the rest of the profile file (comments, other
 * plugins' rows) is preserved. Throws with a readable message when the profile
 * cannot persist edits, so the UI can report it instead of claiming success.
 *
 * @param patch - the fields to change.
 * @param base - the plugin's complete live settings. Merge order is
 *   `current` → `base` → `patch`, because the editor's `current` can be an
 *   incomplete row (the bundle patch only inserts `enabled`). Without `base`,
 *   saving one field silently dropped every other field.
 */
export async function saveSettings(ctx, patch, base) {
  const entry = ctx.fiber?.entry;
  const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
  if (entry === undefined || editor === undefined) {
    throw new Error('本配置无法保存：当前 profile 没有可用的配置编辑器');
  }
  const accepted = {};
  for (const [name, value] of Object.entries(patch)) {
    if (isEditableField(name)) accepted[name] = value;
  }
  // The host's editor returns Promise<void>, so the merged config has to be
  // captured from the callback. Using its return value silently produced
  // `undefined`, which normalizeSettings turned into all-defaults — clearing
  // mqttHost in memory and dropping the MQTT connection.
  let merged;
  await editor.edit(entry, current => {
    merged = {
      ...(current ?? {}),
      ...(base ?? {}),
      ...accepted,
    };
    return merged;
  });
  return normalizeSettings(merged);
}

/** Read the MQTT password from the credentials store. */
export async function readMqttPassword(ctx) {
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
  if (credentials === undefined) return undefined;
  try {
    const record = await credentials.readRecord(`${recordScope(ctx)}/${MQTT_PASSWORD_RECORD}`);
    const password = record?.payload?.password;
    return typeof password === 'string' && password.length > 0 ? password : undefined;
  } catch {
    return undefined;
  }
}

/** Store or clear the MQTT password without touching other records. */
export async function writeMqttPassword(ctx, password) {
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
  if (credentials === undefined) throw new Error('凭据存储不可用，无法保存 MQTT 密码');
  const key = `${recordScope(ctx)}/${MQTT_PASSWORD_RECORD}`;
  if (typeof password !== 'string' || password.length === 0) {
    await credentials.deleteRecord(key);
    return;
  }
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { password } }));
}

/** Records are scoped by this plugin's own name. */
function recordScope(ctx) {
  return ctx.fiber?.entry?.id ?? 'dsh-usage-relay';
}
