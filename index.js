/**
 * dsh-usage-relay — Home Assistant bridge for DeepSeek Harness.
 *
 * Records usage, prices it, and keeps the numbers reachable from outside the
 * app; it also relays interactive requests and accepts answers back.
 *
 * What it relays to HA:
 *   - usage and balance (periodic snapshot),
 *   - approval requests, answerable by an HA button,
 *   - user questions ('选项卡'), answerable through a HA select entity,
 *   - turn-end notifications.
 *
 * It declares no peer dependencies, so host upgrades never disable it.
 */
import net from 'node:net';
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, beijingDateKey, summarize } from './ledger.js';
import { BalanceReader, accountClientMetadata, parseAccountBalance } from './balance.js';
import { MqttClient } from './mqtt.js';
import { PendingRegistry, nextId } from './pending.js';
import { DEFAULTS, normalizeSettings, readMqttPassword, saveSettings, writeMqttPassword } from './settings.js';

/**
 * Diagnostic log location.
 *
 * Resolved at runtime rather than hard-coded: a fixed absolute path would both
 * leak the author's home directory and fail on every other machine.
 */
const LOG_PATH = join(tmpdir(), 'dsh-usage-relay-boot.log');

export const name = 'dsh-usage-relay';

/**
 * No hard dependencies.
 *
 * Declaring services here (in either form) makes the plugin WAIT for them; if
 * one never arrives the whole plugin — including its HTTP routes — never
 * activates, which reaches the browser as HTTP 404. Everything this plugin
 * needs is looked up lazily with Reflect.get, and each route group attaches
 * through its own ctx.inject, so a missing service only disables that feature.
 */
export const inject = [];

/** Path prefix that cannot collide with the upstream plugin's routes. */
const ROUTE_PREFIX = '/api/usage-relay';

/**
 * Topic root shared by every entity this plugin publishes.
 *
 * Deliberately keeps the legacy `dsh_token_monitor` name by DEFAULT: the
 * existing Home Assistant device and its ten sensors (and any automations built
 * on them) read this topic. Replacing the old Python bridge with this plugin
 * must not change entity ids. It is configurable for fresh installs.
 */
let TOPIC_ROOT = 'dsh_token_monitor';

/** MQTT discovery component root. */
const COMPONENT = 'homeassistant';

/** Discovery node id: same as the topic prefix so entities stay under it. */
let NODE = 'dsh_token_monitor';

/**
 * Prefix for every entity id this plugin owns.
 *
 * Home Assistant would otherwise derive `entity_id` from the device name plus
 * the entity name and may add `_2` suffixes on collisions with other devices.
 * Setting `default_entity_id` explicitly pins each id, so automations stay
 * stable and nothing can steal or renumber them.
 */
let ENTITY_PREFIX = 'dsh_usage_relay';

/**
 * Option always appended to a question's select.
 *
 * Choosing it returns an empty selection for every question in the batch,
 * which is the "user skipped" shape the ask_user_question tool already
 * understands — so skipping from Home Assistant behaves like skipping in the app.
 */
const SKIP_LABEL = '跳过';

/**
 * Human-readable pending states, in Chinese.
 *
 * Entities must never expose a request id: ids differ on every request, so a
 * dashboard would show meaningless churn. The state says what the user has to
 * do, and returns to {@link STATUS_IDLE} the moment the interaction ends.
 */
const STATUS_IDLE = '空闲';
const STATUS_APPROVAL = '需要权限';
const STATUS_QUESTION = '需要回答';

function statusFor(kind) {
  return kind === 'approval' ? STATUS_APPROVAL : STATUS_QUESTION;
}

/**
 * Live activity states, answering "what is the agent doing right now".
 *
 * `已结束` is deliberately sticky: after a turn finishes the sensor keeps
 * saying so until the next turn starts, which is more useful on a dashboard
 * than immediately falling back to `空闲` and hiding that anything happened.
 */
const ACTIVITY_IDLE = '空闲';
const ACTIVITY_THINKING = '思考中';
const ACTIVITY_TOOL = '执行工具';
const ACTIVITY_APPROVAL = '等待授权';
const ACTIVITY_QUESTION = '等待回答';
const ACTIVITY_ENDED = '已结束';

/**
 * Device metadata carried by every discovery config.
 *
 * Mutated in place by {@link applyNaming} rather than replaced, because the
 * configs already published to Home Assistant hold a reference to this object.
 */
const DEVICE = {
  identifiers: [NODE],
  name: 'DeepSeek Harness 用量',
  manufacturer: 'dsh-usage-relay',
  model: 'Token Monitor',
};

/**
 * Re-derive the configurable naming from settings.
 *
 * Called on activation and again whenever settings change, so editing the topic
 * prefix or device name takes effect without a restart. Old discovery configs
 * are cleared by the caller before republishing under the new names.
 */
function applyNaming(settings) {
  TOPIC_ROOT = settings.topicPrefix;
  NODE = settings.topicPrefix;
  ENTITY_PREFIX = settings.entityPrefix;
  DEVICE.identifiers = [settings.topicPrefix];
  DEVICE.name = settings.deviceName;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

/** Diagnostic breadcrumb written to a file.
 *
 * Kept on purpose: when the web server refuses a route because a previous
 * plugin instance still holds it, this log is the only place that shows why
 * requests keep running stale code. Host console output is not otherwise
 * readable after the fact.
 */
function trace(message) {
  try {
    appendFileSync(
      LOG_PATH,
      `${new Date().toISOString()} ${message}\n`,
      'utf8',
    );
  } catch {
    // Never let diagnostics break a request.
  }
}


/** Guard mirroring the host trust fence; fails closed without a connection. */
function createGuard(ctx) {
  let connection;
  try {
    connection = Reflect.get(ctx, 'connection');
  } catch {
    connection = undefined;
  }
  return (req, res) => {
    const rejection = connection === undefined ? 403 : connection.requestRejection(req);
    if (rejection === undefined) return true;
    res.writeHead(rejection, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
    return false;
  };
}

export function apply(ctx) {
  const ledger = new Ledger();
  const pending = new PendingRegistry();
  let settings = normalizeSettings(ctx.fiber?.config);

  // Naming is derived from settings before anything is published.
  applyNaming(settings);

  /**
   * Live activity, one entry per conversation.
   *
   * Each conversation gets its OWN sensor whose friendly name is the chat
   * title, so several concurrent agents stay distinguishable on a dashboard.
   * The entity is REMOVED when that conversation's turn ends: it exists to show
   * "what is happening now", not to keep a history.
   */
  const activities = new Map(); // sessionId -> { kind, tool, since, name }

  /**
   * Last assistant text per conversation, used for the "send me the conclusion"
   * turn-end notification.
   *
   * Only text blocks count: a step that ends in a tool call has no conclusion,
   * so keeping the previous text gives the notification something meaningful.
   */
  const lastReplies = new Map(); // sessionId -> string

  /** Join the text blocks of an assistant message. */
  function assistantText(message) {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    return blocks
      .filter(block => block?.type === 'text')
      .map(block => String(block.text ?? ''))
      .join('\n')
      .trim();
  }

  /** Collapse whitespace and cut to a length a phone notification can show. */
  function truncateForNotification(text, max = 400) {
    const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (flat.length <= max) return flat;
    return `${flat.slice(0, max - 1)}…`;
  }

  /**
   * Stable, entity-id-safe suffix for a session.
   *
   * The uuid prefix is stable for the life of the conversation and unique
   * enough to avoid collisions — unlike the title, which changes while the
   * conversation runs.
   */
  function activitySlug(sessionId) {
    const match = /^session-([0-9a-f]{8})/i.exec(String(sessionId ?? ''));
    if (match !== null) return match[1].toLowerCase();
    const cleaned = String(sessionId ?? '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    return cleaned === '' ? 'unknown' : cleaned.slice(0, 8);
  }

  /** Entity id for one conversation's activity sensor. */
  function activityEntityId(sessionId) {
    return `sensor.${ENTITY_PREFIX}_activity_${activitySlug(sessionId)}`;
  }

  /** Topic for one conversation's activity leaf. */
  function activityTopic(sessionId, leaf) {
    return `${TOPIC_ROOT}/activity/${activitySlug(sessionId)}/${leaf}`;
  }

  /** Human-readable state for one conversation. */
  function activityStateFor(sessionId) {
    if (oldestOf('approval') !== undefined) return ACTIVITY_APPROVAL;
    if (oldestOf('question') !== undefined) return ACTIVITY_QUESTION;
    const entry = activities.get(sessionId);
    switch (entry?.kind) {
      case 'thinking': return ACTIVITY_THINKING;
      case 'tool': return ACTIVITY_TOOL;
      case 'ended': return ACTIVITY_ENDED;
      default: return ACTIVITY_IDLE;
    }
  }

  /** Publish discovery + state for one conversation's activity entity. */
  function publishActivityFor(sessionId) {
    if (client === undefined || !client.connected) return;
    if (!settings.reportActivity) return;
    const entry = activities.get(sessionId);
    if (entry === undefined) return;
    const slug = activitySlug(sessionId);
    client.publishDiscovery(`${COMPONENT}/sensor/${NODE}/activity_${slug}/config`, {
      // The friendly name IS the conversation title, so a phone automation can
      // read the title straight off the entity. `has_entity_name: false` is
      // required: otherwise Home Assistant prefixes the device name and the
      // notification title becomes "DeepSeek Harness 用量 部署…".
      name: entry.name !== '' ? entry.name : 'DSH 状态',
      has_entity_name: false,
      unique_id: `${ENTITY_PREFIX}_activity_${slug}`,
      default_entity_id: activityEntityId(sessionId),
      icon: 'mdi:robot-outline',
      state_topic: activityTopic(sessionId, 'state'),
      json_attributes_topic: activityTopic(sessionId, 'detail'),
      availability_topic: `${TOPIC_ROOT}/status`,
      payload_available: 'online',
      payload_not_available: 'offline',
      device: DEVICE,
    });
    client.publish(activityTopic(sessionId, 'state'), activityStateFor(sessionId));
    client.publish(activityTopic(sessionId, 'detail'), JSON.stringify({
      conversation: entry.name,
      tool: entry.tool,
      session: sessionId,
      since: entry.since,
    }));
  }

  /** Remove one conversation's entity and forget it. */
  function removeActivity(sessionId) {
    client?.publish(`${COMPONENT}/sensor/${NODE}/activity_${activitySlug(sessionId)}/config`, '', true);
    activities.delete(sessionId);
  }

  /** Drop the oldest conversations when more than the configured cap exist. */
  function enforceActivityLimit() {
    const limit = settings.maxActivityEntities;
    if (limit <= 0) return; // 0 = unlimited
    if (activities.size <= limit) return;
    const ordered = [...activities.entries()].sort((a, b) => a[1].since - b[1].since);
    for (const [id] of ordered.slice(0, activities.size - limit)) removeActivity(id);
  }

  /** Refresh every tracked conversation; a waiting request affects all of them. */
  function publishActivities() {
    if (!settings.reportActivity) return;
    for (const id of activities.keys()) publishActivityFor(id);
  }

  // Track what each conversation is doing, so a dashboard can show live progress.
  ctx.on('session/event', (session, event) => {
    const id = String(session?.id ?? session?.header?.id ?? '');
    if (id === '') return;
    const type = event?.type;
    if (type === 'turn/start') {
      activities.set(id, {
        kind: 'thinking',
        tool: '',
        since: Date.now(),
        name: conversationName(id),
      });
      enforceActivityLimit();
    } else if (type === 'tool/call') {
      // Adopt a conversation seen for the first time mid-turn: a plugin
      // activated after `turn/start` would otherwise ignore its tools.
      if (!adoptSession(id)) return;
      const entry = activities.get(id);
      entry.kind = 'tool';
      entry.tool = String(event?.data?.name ?? '');
      trace(`tool/call session=${activitySlug(id)} name=${entry.tool}`);
    } else if (type === 'tool/result') {
      const entry = activities.get(id);
      if (entry === undefined) return;
      entry.kind = 'thinking';
      entry.tool = '';
    } else if (type === 'assistant/message') {
      // Remember the newest conclusion for the turn-end notification; this
      // does not change the activity state, so no republish is needed.
      const text = assistantText(event?.data?.message);
      if (text !== '') lastReplies.set(id, text);
      return;
    } else {
      // `turn/end` is handled by the turn-end reporter below, which also
      // publishes the one-shot notification topic and removes the entity.
      return;
    }
    publishActivityFor(id);
  });

  /**
   * Ensure a conversation has an activity entry, creating it if needed.
   *
   * @returns the entry, or undefined when activity reporting is off.
   */
  function adoptSession(sessionId) {
    const existing = activities.get(sessionId);
    if (existing !== undefined) return existing;
    if (!settings.enabled || !settings.reportActivity) return undefined;
    activities.set(sessionId, {
      kind: 'thinking',
      tool: '',
      since: Date.now(),
      name: conversationName(sessionId),
    });
    enforceActivityLimit();
    return activities.get(sessionId);
  }

  /**
   * Last values published to the pending topics.
   *
   * Used to suppress duplicate publishes: one request used to notify the phone
   * twice because `registry-change` and the request's own reason both fired.
   */
  let lastPendingSignature = '';

  /**
   * Identity of the request currently at the head of the queue.
   *
   * `pending/request` drives the phone notification, and it must only fire when
   * the request ON DISPLAY changes. Firing on every queue-length change made a
   * second agent's arrival re-notify the FIRST agent's message, so the user saw
   * a notification that had nothing to do with what just asked.
   */
  let lastRequestKey = '';

  /**
   * Recent simulated interactions, newest last, surfaced in the settings page.
   *
   * Declared here (not next to the routes) because an earlier edit removed this
   * line while trimming the boot self-test, and the routes kept referring to it:
   * `ReferenceError: simulatedResults is not defined` during plugin load took
   * the whole DSH host down.
   */
  const simulatedResults = [];

  // Every session event arrives here: the cheapest possible proof that the
  // host is delivering events to this plugin at all.
  let eventCount = 0;
  ctx.on('session/event', (_session, event) => {
    eventCount++;
    if (eventCount <= 3 || event?.type === 'tool/call') {
      trace(`session/event #${eventCount}: ${event?.type ?? '?'}`);
    }
  });

  // Startup breadcrumb: proves the host loaded this generation of the plugin.
  // Written to a file because host console output is not readable from here.
  try {
    appendFileSync(
      LOG_PATH,
      `${new Date().toISOString()} apply() pid=${process.pid}\n`,
      'utf8',
    );
  } catch {
    // Diagnostics only.
  }
  console.log('[dsh-usage-relay] apply() start');

  // ---- balance ----------------------------------------------------------
  // `deepseekAccount` must be resolved through `ctx.inject`.
  //
  // A bare `Reflect.get(ctx, 'deepseekAccount')` returns undefined: Cordis only
  // resolves services listed in the plugin's declared dependencies, and this
  // plugin declares none (deliberately, so it activates even when the account
  // service is absent). That silent undefined is exactly why 账户余额 showed
  // `unknown` while every ledger-derived sensor kept working.
  let accountService;

  const balanceReader = new BalanceReader(async () => {
    if (accountService === undefined || typeof accountService.getBalance !== 'function') return undefined;
    return parseAccountBalance(await accountService.getBalance(accountClientMetadata()));
  });

  ctx.inject(['deepseekAccount'], accountCtx => {
    accountService = accountCtx.deepseekAccount;
    trace(`deepseekAccount available: ${typeof accountService?.getBalance === 'function'}`);
    // A balance can only be read now, so republish immediately instead of
    // waiting for the next interval tick.
    void publishAll();

    // Re-read after a credential change: a new login can change the balance.
    accountCtx.on('credentials/record-updated', () => {
      balanceReader.invalidate();
      void publishAll();
    });

    return () => {
      accountService = undefined;
    };
  });

  /**
   * Build the state payload in the LEGACY field layout.
   *
   * The ten existing Home Assistant sensors read flat keys such as
   * `today_spend` and `balance`. Keeping those exact names is what lets this
   * plugin take over from the old Python bridge without touching HA.
   */
  async function snapshot() {
    const balance = await balanceReader.get();
    // Other plugins keep appending to the shared history file; read what is
    // new before computing, or these sensors freeze at the boot snapshot.
    ledger.sync();
    const today = summarize(ledger.all(), 'today');
    const week = summarize(ledger.all(), '7d');
    const month = summarize(ledger.all(), '30d');
    const all = summarize(ledger.all(), 'all');
    const toBeijingIso = () => {
      const now = new Date(Date.now() + 8 * 3600_000);
      return now.toISOString().replace('Z', '+08:00');
    };
    return {
      updated_at: toBeijingIso(),
      today_spend: today.spendCny,
      today_calls: today.requestCount,
      balance: balance === undefined ? null : balance.totalBalance,
      balance_currency: balance === undefined ? 'CNY' : balance.currency,
      balance_available: balance === undefined ? false : balance.isAvailable,
      spend_7d: week.spendCny,
      spend_30d: month.spendCny,
      spend_all: all.spendCny,
      requests_7d: week.requestCount,
      total_tokens_7d: week.totalTokens,
      cache_hit_rate_7d: Number((week.cacheHitRate * 100).toFixed(2)),
      active_days_7d: week.activeDays,
    };
  }

  // ---- MQTT -------------------------------------------------------------
  let client;

  /** Last published question signature, so an unchanged question is not re-sent. */
  let lastQuestionKey = '';

  /** Tool-call ids already reported, so one call is not pushed twice. */
  const reportedCalls = new Set();

  /**
   * Latest title per session.
   *
   * Learned from `session/title` events AND from every event's `session.header`,
   * because a chat keeps its title there long before (or without) a
   * `session/title` event ever arriving.
   */
  const sessionTitles = new Map();

  /**
   * Describe the chat a pending request belongs to.
   *
   * Never return the raw session id: notifications showed
   * `session-xxxxxxxx-xxxx-...` as their title, which reads as garbage. An
   * unnamed chat becomes 新对话 instead.
   */
  function conversationName(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return '新对话';
    const known = sessionTitles.get(sessionId);
    if (typeof known === 'string' && known.trim() !== '') return known.trim();
    return '新对话';
  }

  /**
   * Read the latest logged title straight from a session's event log.
   *
   * The title is not on `session.header` and the `session/title` event is
   * emitted once, so a plugin that activates later never hears it. Folding the
   * log is what DSH itself does (`foldSessionTitle`).
   */
  function titleOfSession(session) {
    try {
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index];
        if (event?.type !== 'session/title') continue;
        const text = String(event.data?.title ?? '').trim();
        if (text !== '') return text;
      }
    } catch {
      // A session without a readable log simply has no title yet.
    }
    return '';
  }

  ctx.on('session/event', (session, event) => {
    const id = String(session?.id ?? session?.header?.id ?? '');
    if (id === '') return;

    // Titles arrive as a log-only `session/title` event and are NOT on
    // `session.header` (whose keys are version/id/createdAt/cwd/isSeeded/
    // delegationDepth/agentPreset). Fold the log so a plugin that activates
    // after the title was written still learns it.
    const logged = titleOfSession(session);
    const fromEvent = event?.type === 'session/title' ? String(event.data?.title ?? '').trim() : '';
    const title = fromEvent !== '' ? fromEvent : logged;
    if (title !== '' && sessionTitles.get(id) !== title) {
      sessionTitles.set(id, title);
      // Keep a live entity's friendly name in step with the conversation title.
      const tracked = activities.get(id);
      if (tracked !== undefined) {
        tracked.name = title;
        publishActivityFor(id);
      }
      // A title arriving while a request waits refreshes the entity.
      if (pending.size > 0) publishPending('title');
    }
  });

  /**
   * Publish the whole HA-facing state.
   *
 * Concurrency model — several agents can ask at once, and each request is
   * dispatched independently by the host's waterfall, so they are all answerable
   * in parallel. Home Assistant entities are single-valued, though, so the UI
   * *displays* one request at a time (oldest first, like a queue) while every
   * waiting request keeps its own promise and can be answered whenever it
   * reaches the front. Nothing is dropped by waiting its turn.
   */
  function publishPending(reason = '', force = false) {
    if (client === undefined) {
      trace(`publishPending(${reason}): NO CLIENT`);
      return;
    }
    const items = pending.list();
    // Oldest first: a request never starves behind newer ones.
    const approval = oldestOf('approval');
    const question = oldestOf('question');
    // Approvals block a tool from running; questions block an answer. Showing
    // the approval first keeps the agent from being stuck on a silent tool.
    const head = approval ?? question;
    trace(`publishPending(reason=${reason}) total=${items.length} head=${head?.kind ?? 'none'}/${head?.id ?? '-'}`);

    // One request legitimately triggers this twice in the same tick
    // (`registry-change` then `question-request`). Every call publishes
    // `pending/state`, and each publish fires the MQTT trigger in Home
    // Assistant, which sent the user TWO phone notifications per request.
    // Publishing only on change fixes that without losing updates: the broker
    // keeps the retained value, and `publishAll(true)` republishes it after a
    // reconnect.
    // ONE topic carrying everything an automation needs.
    //
    // Publishing `pending/state` first was a real bug: the MQTT trigger fired
    // immediately, while `pending/conversation` and `pending/message` still
    // held the previous values, so the phone notification showed 空闲/空闲.
    // An automation that reads this single JSON snapshot cannot race the
    // per-entity topics, however the broker interleaves them.
    const snapshot = {
      state: head === undefined ? STATUS_IDLE : statusFor(head.kind),
      kind: head === undefined ? STATUS_IDLE : statusFor(head.kind),
      // Resolve the name at publish time so a title generated after the
      // request arrived still shows up, and so a raw session id is never used.
      conversation: head?.sessionId !== undefined
        ? conversationName(head.sessionId)
        : (head?.title ?? ''),
      message: head?.message ?? head?.reason ?? '',
      count: items.length,
      options: head?.options ?? [],
      id: head?.id ?? '',
    };

    // Dedupe on the SNAPSHOT, so a late title change is still published.
    const signature = JSON.stringify(snapshot);
    if (!force && signature === lastPendingSignature) {
      trace(`publishPending(${reason}): unchanged, skipped`);
      return;
    }
    lastPendingSignature = signature;

    // Notify only when the request ON DISPLAY changes.
    //
    // The signature above also covers `count`, so a second agent arriving used
    // to republish this topic while it still carried the FIRST agent's text —
    // the phone announced a message that had nothing to do with the new
    // request. Keying the notification on the head's identity fixes that: the
    // queue stays silent until the front request is answered and the next one
    // takes its place.
    const requestKey = head?.id ?? '';
    if (force || requestKey !== lastRequestKey) {
      lastRequestKey = requestKey;
      client.publish(`${TOPIC_ROOT}/pending/request`, JSON.stringify(snapshot));
    }

    // The pending sensor answers one question a dashboard asks: "is anything
    // waiting on me, and for what?" It therefore carries a stable Chinese
    // status, never a request id - ids are internal and change per request.
    client.publish(`${TOPIC_ROOT}/pending/state`, head === undefined ? STATUS_IDLE : statusFor(head.kind));

    // Three separate entities so a dashboard can show what is being asked:
    //   conversation  - which chat is waiting
    //   message       - what the agent wants to do or asks
    //   kind          - the same Chinese status as above, for automations
    client.publish(`${TOPIC_ROOT}/pending/conversation`, snapshot.conversation !== '' ? snapshot.conversation : STATUS_IDLE);
    client.publish(`${TOPIC_ROOT}/pending/message`, head?.message ?? head?.reason ?? STATUS_IDLE);
    client.publish(`${TOPIC_ROOT}/pending/kind`, head === undefined ? STATUS_IDLE : statusFor(head.kind));
    // How many requests wait behind the one on screen, so a dashboard can warn
    // that more are coming once this one is answered.
    client.publish(`${TOPIC_ROOT}/pending/count`, String(items.length));

    // Approve/deny buttons exist ONLY while an approval waits.
    //
    // Binding them to `head` (which may be a question) was a bug: pressing
    // 允许 on a question sent `allow <question-id>`, which settled and removed
    // the select. The buttons now target the approval specifically, and are
 // removed entirely when there is no approval — a question is answered
    // through the select, or skipped with 跳过.
    const approvalTarget = approval?.id ?? '';
    for (const [action, name, icon] of [
      ['allow', '允许', 'mdi:check-circle-outline'],
      ['deny', '拒绝', 'mdi:close-circle-outline'],
    ]) {
      // Both toggles must hold: `reportApprovals` is about reporting the
      // request at all, `approvalButtons` about letting HA decide it, and
      // `publishDiscovery` about creating entities in the first place.
      if (
        settings.publishDiscovery
        && settings.reportApprovals
        && settings.approvalButtons
        && approvalTarget !== ''
      ) {
        client.publishDiscovery(`${COMPONENT}/button/${NODE}/${action}/config`, {
          name,
          unique_id: `${ENTITY_PREFIX}_${action}`,
          default_entity_id: `button.${ENTITY_PREFIX}_${action}`,
          icon,
          command_topic: `${TOPIC_ROOT}/pending/command`,
          payload_press: `${action} ${approvalTarget}`,
          availability_topic: `${TOPIC_ROOT}/status`,
          payload_available: 'online',
          payload_not_available: 'offline',
          device: DEVICE,
        });
      } else {
        // No approval waiting: withdraw both buttons so they cannot be pressed
        // against a question.
        client.publish(`${COMPONENT}/button/${NODE}/${action}/config`, '', true);
      }
    }

    // The select exists only while a single-choice question waits; its options
    // are that question's labels, refreshed by republishing the discovery config.
    //
    // Publishing is keyed on the question's identity AND options: republishing
    // the same config every interval would make Home Assistant tear the entity
    // down and recreate it, which looks like the select flashing and vanishing.
    if (settings.publishDiscovery && question !== undefined) {
      // "跳过" is always offered last (unless disabled in settings) so a
      // question can be declined from Home Assistant without leaving the select
      // stuck on a value.
      const baseOptions = [...(question.options ?? [])];
      const options = settings.questionIncludeSkip ? [...baseOptions, SKIP_LABEL] : baseOptions;
      const key = `${question.id}:${options.join('\u0001')}`;
      if (key !== lastQuestionKey) {
        lastQuestionKey = key;
        client.publish(
          `${COMPONENT}/select/${NODE}/question/config`,
          JSON.stringify({
            name: '选项卡',
            unique_id: `${ENTITY_PREFIX}_question`,
            default_entity_id: `select.${ENTITY_PREFIX}_question`,
            icon: 'mdi:format-list-bulleted',
            options,
            state_topic: `${TOPIC_ROOT}/question/selected`,
            command_topic: `${TOPIC_ROOT}/question/command`,
            availability_topic: `${TOPIC_ROOT}/status`,
            payload_available: 'online',
            payload_not_available: 'offline',
            device: DEVICE,
          }),
          true,
        );
        // A select with no state reads as unavailable in Home Assistant, so seed
        // the state with a valid option until the user picks one.
        client.publish(`${TOPIC_ROOT}/question/selected`, options[0] ?? '', true);
      }
    } else if (lastQuestionKey !== '') {
      // Withdraw the select once, when the question that owned it is gone.
      lastQuestionKey = '';
      client.publish(`${COMPONENT}/select/${NODE}/question/config`, '', true);
    }

    // A waiting approval or question overrides the activity state, so refresh
    // it here too — that is what makes the dashboard show 等待回答 rather than
    // 思考中 while the agent is blocked on a human.
    publishActivities();
  }

  /**
   * Publish discovery for the entities this plugin ADDS.
   *
   * The ten usage sensors already exist under this device from the previous
   * bridge; republishing identical configs is harmless, but leaving them alone
   * avoids any chance of clobbering a hand-edited one.
   *
   * Every entity pins `default_entity_id` so Home Assistant cannot pick its own
   * id from the device name, and cannot append `_2` when another device uses a
   * similar name.
   */
  function publishDiscovery() {
    if (client === undefined) return;

    /**
     * Publish a discovery config, or REMOVE the entity when its feature is off.
     *
     * Removal is the point: a toggle that only stopped updating would leave a
     * stale entity on the dashboard forever, which is worse than never having
     * created it.
     */
    const entity = (topic, config, enabled) => {
      if (!settings.publishDiscovery || !enabled) {
        client.publish(topic, '', true);
        return;
      }
      client.publishDiscovery(topic, config);
    };

    /** Common shape for a read-only sensor owned by this plugin. */
    const sensor = (key, name, icon, enabled, stateTopic = `${TOPIC_ROOT}/pending/${key}`) => entity(
      `${COMPONENT}/sensor/${NODE}/${key}/config`,
      {
        name,
        unique_id: `${ENTITY_PREFIX}_${key}`,
        default_entity_id: `sensor.${ENTITY_PREFIX}_${key}`,
        icon,
        state_topic: stateTopic,
        availability_topic: `${TOPIC_ROOT}/status`,
        payload_available: 'online',
        payload_not_available: 'offline',
        device: DEVICE,
      },
      enabled,
    );

    // The core "is anything waiting on me?" sensor is always present.
    sensor('pending', '待处理请求', 'mdi:bell-ring-outline', true, `${TOPIC_ROOT}/pending/state`);

    // Activity sensors are per conversation and created/removed as turns run
    // (see publishActivityFor / removeActivity). Remove the older single
    // shared entity some installations still have, plus its retained state.
    client.publish(`${COMPONENT}/sensor/${NODE}/activity/config`, '', true);
    client.publish(`${TOPIC_ROOT}/activity/state`, '', true);
    client.publish(`${TOPIC_ROOT}/activity/detail`, '', true);

    // Queue depth: automations can alert on a queue that stops shrinking.
    sensor('pending_count', '待处理数量', 'mdi:counter', settings.reportPendingCount, `${TOPIC_ROOT}/pending/count`);

    // The three "what is being asked" sensors.
    for (const [key, name, icon] of [
      ['conversation', '对话名称', 'mdi:chat-outline'],
      ['message', '智能体消息', 'mdi:robot-outline'],
      ['kind', '请求类型', 'mdi:shape-outline'],
    ]) {
      sensor(key, name, icon, settings.reportPendingDetail);
    }

    // The old "最近对话结束" sensor was dropped: the turn-end notification
    // carries the same information, so a permanent timestamp entity was just
    // dashboard noise. Remove any entity an earlier version created.
    client.publish(`${COMPONENT}/sensor/${NODE}/turn_end/config`, '', true);
    client.publish(`${TOPIC_ROOT}/turn/result`, '', true);
  }

  /**
   * Publish everything HA needs at once.
   *
   * @param force - republish the pending topics even when the values did not
   *   change. Used right after a connect, because a fresh broker session may
   *   have lost the retained copies.
   */
  async function publishAll(force = false) {
    if (client === undefined || !client.connected) return;
    try {
      if (settings.reportUsage || settings.reportBalance) {
        client.publish(`${TOPIC_ROOT}/state`, JSON.stringify(await snapshot()));
      }
      publishPending('publish-all', force);
      // Separate call: publishPending may skip itself when nothing changed,
      // but the activity topics still need restoring after a reconnect.
      publishActivities();
    } catch (error) {
      console.warn('[dsh-usage-relay] publish failed:', error);
    }
  }

  /** Handle a command published by Home Assistant. */
  function onCommand(topic, payload) {
    const text = payload.trim();
    if (topic === `${TOPIC_ROOT}/pending/command`) {
      // Formats:
      //   "allow" / "deny"        -> the oldest waiting approval
      //   "allow <id>" / "deny <id>" -> that exact approval
      //   "<id>"                   -> that exact approval, allowed
      // The id-less form is what a phone notification button sends, because a
      // notification cannot know the internal id of the request it announced.
      const [head, tail] = text.split(/\s+/, 2);
      const bare = tail === undefined;
      const verb = bare
        ? (head.toLowerCase() === 'deny' || head.toLowerCase() === 'reject' ? 'deny' : 'allow')
        : head.toLowerCase();
      const id = bare && (verb === 'allow' || verb === 'deny')
        ? oldestOf('approval')?.id
        : (tail ?? head);
      if (id === undefined) {
        client?.publish(`${TOPIC_ROOT}/pending/result`, 'none');
        return;
      }
      const item = pending.items.get(id);
      if (item === undefined) {
        client?.publish(`${TOPIC_ROOT}/pending/result`, 'none');
        return;
      }
      // Allow/deny is an APPROVAL decision. Applying it to a question would
      // silently discard the question, so such a command is refused outright.
      if (item.kind !== 'approval') {
        client?.publish(`${TOPIC_ROOT}/pending/result`, `not-an-approval:${id}`);
        return;
      }
      const choice = verb === 'deny' || verb === 'reject' ? 'deny' : 'allow';
      const ok = pending.answer(id, choice);
      client.publish(`${TOPIC_ROOT}/pending/result`, ok ? `${choice}:${id}` : 'none');
      publishPending('approval-answered');
      return;
    }
    if (topic === `${TOPIC_ROOT}/question/command`) {
      // Payload is the chosen option label. It must answer the question the
 // select is CURRENTLY showing — the oldest unanswered one — otherwise a
      // concurrent question from another agent would be answered by mistake.
      const current = oldestOf('question');
      if (current === undefined) {
        client?.publish(`${TOPIC_ROOT}/question/result`, 'none');
        return;
      }
      // "跳过" resolves to an EMPTY selection (the documented skip shape);
      // any other label selects that option.
      const choice = text === SKIP_LABEL ? '' : text;
      const ok = pending.answer(current.id, choice);
      publishPending('question-answered');
    }
  }

  /** The oldest waiting request of one kind, matching what the UI shows. */
  function oldestOf(kind) {
    return pending
      .list()
      .filter(item => item.kind === kind)
      .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0))[0];
  }

  /** Reconcile the MQTT connection with the current settings. */
  async function restartMqtt() {
    trace(`restartMqtt: enter enabled=${settings.enabled} host=${settings.mqttHost}`);
    if (client !== undefined) {
      client.close();
      client = undefined;
    }
    if (!settings.enabled || settings.mqttHost === '') {
      trace('restartMqtt: skipped (disabled or no host)');
      return;
    }

    let password;
    try {
      password = await readMqttPassword(ctx);
      trace(`restartMqtt: password ${password === undefined ? 'absent' : 'present'}`);
    } catch (error) {
      trace(`restartMqtt: password read failed: ${String(error?.message ?? error)}`);
      password = undefined;
    }
    const next = new MqttClient(
      {
        host: settings.mqttHost,
        port: settings.mqttPort,
        username: settings.mqttUsername || undefined,
        password,
        retain: settings.mqttRetain,
        subscribe: [`${TOPIC_ROOT}/pending/command`, `${TOPIC_ROOT}/question/command`],
      },
      onCommand,
      status => {
        console.log(`[dsh-usage-relay] mqtt ${status}`);
        // Status itself is always retained so Home Assistant marks the entities
        // unavailable instead of silently keeping stale values.
        client?.publish(`${TOPIC_ROOT}/status`, status === 'online' ? 'online' : 'offline', true);
        if (status !== 'online') return;
        // Discovery first, then values: HA creates entities before they get state.
        publishDiscovery();
        // Force: a fresh connection must restore the retained pending topics
        // even when their values match what this process last published.
        void publishAll(true);
      },
    );
    client = next;
    next.connect();
  }

  // ---- approval reporting ----------------------------------------------
  // A waterfall listener that REPORTS the request and waits for either the
  // in-app UI (next()) or Home Assistant (a command) to decide.
  //
  // `global` + `prepend` for the same reasons as the question answerer below:
  // the host dispatches `approval/request` through an agent-scoped carrier, and
  // the typert gateway sits further along the chain. Without both options a
  // plain `ctx.on` never fires for a real request (confirmed against a live
  // approval: no trace line appeared).
  ctx.on(
    'approval/request',
    (request, next) => {
      trace(`approval/request: enabled=${settings.enabled} report=${settings.reportApprovals} client=${client === undefined ? 'none' : client.connected}`);
      if (!settings.enabled || !settings.reportApprovals || client === undefined || !client.connected) {
        return next();
      }

      const id = nextId('ap');
      const tool = request.toolName ?? 'tool';
      const reason = request.displayReason?.zh ?? request.displayReason?.en ?? request.reason ?? '';
      const sessionId = String(request.agent?.session?.id ?? request.agent?.session?.header?.id ?? '');

      // The in-app answerer still runs; whichever settles first wins.
      const external = pending.add('approval', id, {
        tool,
        reason,
        // `sessionId` lets the publisher resolve the conversation name at
        // publish time; a title generated later is then picked up instead of
        // staying at whatever it was when the request arrived.
        sessionId,
        message: reason || `需要授权执行 ${tool}`,
      });
      const internal = Promise.resolve()
        .then(() => next())
        .catch(() => 'unavailable');

      client.publish(`${TOPIC_ROOT}/approval/state`, id);

      const onAbort = () => pending.cancel(id);
      request.signal?.addEventListener('abort', onAbort, { once: true });

      // Safety valve. Without this, an approval that neither Home Assistant nor
      // the in-app UI ever answers blocks the agent forever -- that is exactly
      // what froze the desktop client. On expiry the plugin gives up and fails
      // closed ('unavailable'), which is the documented stance for a request
      // that cannot be answered, and the agent continues.
      const timeout = new Promise(resolve => {
        const timer = setTimeout(() => resolve({ from: 'timeout' }), settings.answerTimeoutSeconds * 1000);
        if (typeof timer.unref === 'function') timer.unref();
        void external.promise.then(() => clearTimeout(timer), () => clearTimeout(timer));
      });

      return Promise.race([
        // Both branches only REPORT which side won. Cleanup happens once,
        // after the race, because whichever promise settles first still lets
        // the loser's `.then` run -- and duplicated cleanup made the log show
        // two contradictory "answered" reasons for one decision.
        internal.then(outcome => ({ from: 'app', outcome })),
        external.promise.then(choice => ({ from: 'ha', choice })),
        timeout,
      ]).then(result => {
        request.signal?.removeEventListener('abort', onAbort);
        pending.cancel(id);
        client?.publish(`${TOPIC_ROOT}/approval/state`, 'none');

        if (result.from === 'timeout') {
          trace(`approval timed out after ${settings.answerTimeoutSeconds}s: ${tool}`);
          publishPending('approval-timeout');
          // Fail closed: the tool action is refused rather than left hanging.
          return 'unavailable';
        }

        if (result.from === 'ha') {
          // The command handler already republished the pending set when it
          // settled the entry; republishing here logged the same reason twice
          // for one decision.
          if (result.choice === 'allow' || result.choice === 'deny') {
            // Home Assistant decided: close the in-app prompt too, so the two
            // sides never disagree about whether a decision is still pending.
            endAppPrompt(request);
            return result.choice === 'allow' ? 'allowed-once' : 'rejected';
          }
          // Cancelled from HA: let the app decide so the request is not stranded.
          return 'unavailable';
        }

        publishPending('approval-app-answered');
        return result.outcome;
      });
    },
    { global: true, prepend: true },
  );
  trace('approval answerer registered (global+prepend)');

  // ---- user question reporting -----------------------------------------
  // 选项卡: report the options so HA can render a select, and accept the answer.

  /**
   * Answer one question request, letting Home Assistant decide.
   * Multi-select and option-less questions stay with the in-app UI.
   */
  function answerFromHomeAssistant(request, next) {
    if (client === undefined || !client.connected) return next();

    const questions = Array.isArray(request?.questions) ? request.questions : [];
    const first = questions[0];
    if (first === undefined) return next();

    const options = (first.options ?? []).map(option => option.label);
    if (first.multiSelect === true || options.length === 0) {
      client.publish(`${TOPIC_ROOT}/question/state`, 'unsupported');
      return next();
    }

    const id = nextId('q');
    const sessionId = String(request.agent?.session?.id ?? request.agent?.session?.header?.id ?? '');
    const external = pending.add('question', id, {
      options,
      header: first.header ?? '',
      sessionId,
      message: [first.header, first.question].filter(Boolean).join('：'),
    });
    // The option labels must be machine-readable for Home Assistant: a select
    // entity only exposes them inside its discovery payload, which an
    // automation cannot read. This topic carries them as JSON instead, and the
    // id lets an automation address this exact question when a notification
    // button is tapped.
    client.publish(`${TOPIC_ROOT}/question/options`, JSON.stringify(options));
    client.publish(`${TOPIC_ROOT}/question/id`, id);
    publishPending('question-request');

    // `next()` runs the rest of the chain, which includes the typert gateway
    // that forwards the question to the in-app UI. Both sides now race.
    const appAnswer = Promise.resolve()
      .then(() => next())
      .then(answer => ({ from: 'app', answer }), () => ({ from: 'app', answer: undefined }));

    // Same safety valve as the approval path: a question neither side answers
    // must not block the turn forever.
    const timeout = new Promise(resolve => {
      const timer = setTimeout(() => resolve({ from: 'timeout' }), settings.answerTimeoutSeconds * 1000);
      if (typeof timer.unref === 'function') timer.unref();
      void external.promise.then(() => clearTimeout(timer), () => clearTimeout(timer));
    });

    return Promise.race([
      external.promise.then(choice => {
        client?.publish(`${TOPIC_ROOT}/question/state`, 'none');
        if (choice === 'cancelled') return appAnswer;
        // Home Assistant answered first. Tell the in-app channel to stop
        // waiting, otherwise its card stays on screen forever: the forwarded
        // request is driven by `request.signal`, and dispatching `abort` runs
        // the gateway's listeners. `signal.aborted` stays false, so the tool
        // still returns our answer instead of reporting a cancellation.
        endAppPrompt(request);
        clearQuestionArtifacts();
        // "skip" answers with no selection, the documented skip shape.
        const selected = choice === '' || choice === SKIP_LABEL ? [] : [choice];
        return { from: 'ha', answer: { answers: questions.map(q => ({ id: q.id, selected })) } };
      }),
      appAnswer,
      timeout,
    ]).then(result => {
      if (result.from === 'ha') {
        trace(`question answered from HA: ${JSON.stringify(result.answer).slice(0, 120)}`);
        return result.answer;
      }
      // Answered in the app, or nobody answered in time: withdraw the Home
      // Assistant select so both sides always agree on whether it is open.
      pending.cancel(id);
      client?.publish(`${TOPIC_ROOT}/question/state`, 'none');
      clearQuestionArtifacts();
      publishPending(result.from === 'timeout' ? 'question-timeout' : 'question-app-answered');
      if (result.from === 'timeout') {
        trace(`question timed out after ${settings.answerTimeoutSeconds}s`);
        // Report a skip rather than leaving the model without a result.
        return { answers: questions.map(q => ({ id: q.id, selected: [] })) };
      }
      return result.answer;
    });
  }

  /**
   * Clear the question-only topics once no question is answerable.
   *
   * Kept separate because both the Home Assistant answer path and the in-app
   * path must leave the same state behind; a stale option list would let an
   * automation render buttons for a question that no longer exists.
   */
  function clearQuestionArtifacts() {
    client?.publish(`${TOPIC_ROOT}/question/options`, '[]');
    client?.publish(`${TOPIC_ROOT}/question/id`, 'none');
  }

  /**
   * Stop the in-app prompt from waiting.
   *
   * The gateway forwards the question to the browser and settles that
   * forwarding stream when `request.signal` fires. Dispatching the event (as
   * opposed to a real abort) ends the stream without marking the request
   * cancelled, so the tool keeps the answer Home Assistant already produced.
   */
  function endAppPrompt(request) {
    const signal = request?.signal;
    if (signal === undefined || typeof signal.dispatchEvent !== 'function') return;
    try {
      signal.dispatchEvent(new Event('abort'));
      trace('in-app prompt ended (abort event dispatched)');
    } catch (error) {
      trace(`ending in-app prompt failed: ${String(error?.message ?? error).slice(0, 100)}`);
    }
  }

  /**
   * Install the question answerer ONCE, at activation.
   *
   * `prepend` + `global` are both required:
   *   - `global` skips the scope filter (the host dispatches through an
   *     agent-scoped carrier that a plain registration never matches), and
   *   - `prepend` puts this listener BEFORE the typert gateway, which
   *     otherwise answers the waterfall by forwarding to the in-app UI and
   *     leaves no room for Home Assistant.
   * `answerFromHomeAssistant` still calls `next()`, so the in-app prompt keeps
   * working and the first answer wins.
   */
  ctx.on(
    'user-questions/request',
    (request, next) => {
      trace(`user-questions/request reached: enabled=${settings.enabled} report=${settings.reportQuestions} client=${client === undefined ? 'none' : client.connected} n=${request?.questions?.length ?? 0}`);
      if (!settings.enabled || !settings.reportQuestions) return next();
      return answerFromHomeAssistant(request, next);
    },
    { global: true, prepend: true },
  );
  trace('question answerer registered (global+prepend)');

  // ---- turn end reporting ----------------------------------------------
  // `turn/end` is a session event carrying the finished turn and its reason.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return;
    const sessionId = String(session?.id ?? session?.header?.id ?? '');

    // The activity entity is temporary: it exists to show what is happening
    // now, so it is removed as soon as the turn finishes. The notification
    // below carries everything it showed, so nothing is lost.
    const tracked = activities.get(sessionId);
    const entityId = tracked === undefined ? '' : activityEntityId(sessionId);

    if (!settings.enabled || client === undefined) {
      activities.delete(sessionId);
      return;
    }

    try {
      if (settings.reportTurnEnd) {
        // The body is either the plain status or the conclusion the agent
        // produced, depending on the user's setting.
        const reply = lastReplies.get(sessionId);
        const body = settings.turnEndContent === 'reply' && reply !== undefined && reply !== ''
          ? truncateForNotification(reply)
          : ACTIVITY_ENDED;
        // One-shot event for automations (e.g. a phone notification).
        //
        // Published with retain=false on purpose: a retained "turn ended"
        // would be redelivered on every Home Assistant restart and fire the
        // notification again for a turn that finished hours ago.
        client.publish(
          `${TOPIC_ROOT}/turn/ended`,
          JSON.stringify({
            conversation: String(
              tracked?.name ?? conversationName(sessionId),
            ),
            // Lets an automation read the title off the entity itself
            // (`state_attr(entity_id, 'friendly_name')`) if it prefers.
            entity_id: entityId,
            state: ACTIVITY_ENDED,
            message: body,
            mode: settings.turnEndContent,
            at: Date.now(),
            reason: event.data?.reason?.kind ?? event.data?.reason ?? null,
          }),
          false,
        );
      }
    } catch {
      // Reporting must never disturb the agent.
    }

    lastReplies.delete(sessionId);
    removeActivity(sessionId);
  });

  // ---- lifecycle --------------------------------------------------------
  trace('apply: reaching lifecycle section');
  ctx.effect(() => {
    trace('apply: lifecycle effect running');
    void restartMqtt();
    const timer = setInterval(() => void publishAll(), settings.intervalSeconds * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    return () => {
      clearInterval(timer);
      pending.clear();
      client?.close();
      client = undefined;
      trace('apply: lifecycle effect disposed');
    };
  }, 'dsh-usage-relay: mqtt lifecycle');
  trace('apply: lifecycle registered');

  // Publish immediately whenever the pending set changes (new prompt, answered).
  pending.onChange = () => publishPending('registry-change');

  // ---- HTTP -------------------------------------------------------------
  ctx.inject(['webServer', 'connection'], web => {
    const server = web.webServer;
    if (server === undefined) {
      console.warn('[dsh-usage-relay] webServer missing on injected context');
      return;
    }
    try {
      appendFileSync(LOG_PATH,
        `${new Date().toISOString()} routes attaching\n`, 'utf8');
    } catch {
      // Diagnostics only.
    }

    web.effect(() => {
      const guard = createGuard(web);

      const routes = [
        [`${ROUTE_PREFIX}/snapshot`, res => snapshot().then(value => sendJson(res, 200, value), error => {
          console.warn('[dsh-usage-relay] snapshot failed:', error);
          sendJson(res, 500, { error: { code: 'SNAPSHOT_FAILED' } });
        })],
        [`${ROUTE_PREFIX}/today-spend`, res => {
          ledger.sync();
          const today = beijingDateKey(Date.now());
          const rows = ledger.all().filter(row => beijingDateKey(row.timestamp) === today);
          sendJson(res, 200, {
            date: today, timeZone: 'Asia/Shanghai', currency: 'CNY',
            cost: Number(rows.reduce((sum, row) => sum + row.cost, 0).toFixed(8)),
            calls: rows.length, updatedAt: Date.now(),
          });
        }],
        [`${ROUTE_PREFIX}/usage-summary`, (res, url) => {
          ledger.sync();
          const range = url.searchParams.get('range') ?? 'today';
          if (!['today', '7d', '30d', 'all'].includes(range)) {
            sendJson(res, 400, { error: { code: 'INVALID_RANGE' } });
            return;
          }
          sendJson(res, 200, summarize(ledger.all(), range));
        }],
        [`${ROUTE_PREFIX}/balance`, res => balanceReader.get().then(
          value => sendJson(res, 200, value === undefined ? null : { ...value, provider: 'deepseek-account' }),
          () => sendJson(res, 200, null),
        )],
        [`${ROUTE_PREFIX}/pending`, res => sendJson(res, 200, pending.list())],
        // ---- simulation ---------------------------------------------------
        // Exercises the full HA path without waiting for a real agent request:
        // publishes the same topics a genuine approval/question would, so the
        // buttons and select can be verified end to end.
        [`${ROUTE_PREFIX}/simulate`, (res, _url, req) => {
          trace('simulate: request received');
          let body = '';
          req.on('data', chunk => {
            body += chunk;
            if (body.length > 8192) req.destroy();
          });
          req.on('end', () => {
            trace(`simulate: body end, len=${body.length}`);
            let kind = 'approval';
            let options = ['选项 A', '选项 B'];
            try {
              const parsed = JSON.parse(body || '{}');
              if (parsed.kind === 'question') kind = 'question';
              if (Array.isArray(parsed.options) && parsed.options.length > 0) {
                options = parsed.options.map(String).slice(0, 20);
              }
            } catch {
              sendJson(res, 400, { error: { code: 'INVALID_JSON' } });
              return;
            }

            const id = nextId(kind === 'approval' ? 'sim-ap' : 'sim-q');
            // NOTE: `add`'s fourth argument is an executor invoked IMMEDIATELY
            // with the settle function. Passing `choice => answer(choice)` here
            // used to resolve the local promise on the spot, which cancelled the
 // item ~1s later — the "select flashes and disappears" bug.
            const entry = kind === 'approval'
              ? pending.add('approval', id, {
                  tool: 'simulated',
                  title: '模拟对话',
                  message: '智能体想要执行一个模拟工具',
                })
              : pending.add('question', id, {
                  options,
                  header: '模拟',
                  title: '模拟对话',
                  message: '这是一个模拟的选项卡问题',
                });
            publishPending('simulate');

            // The item settles when Home Assistant answers (or after a long stop).
            Promise.race([
              entry.promise,
              new Promise(resolve => setTimeout(() => resolve('timeout'), 600_000)),
            ]).then(choice => {
              pending.cancel(id);
              publishPending('simulate-done');
              simulatedResults.push({ id, kind, choice, at: Date.now() });
              if (simulatedResults.length > 20) simulatedResults.shift();
            });

            sendJson(res, 200, { id, kind, options });
          });
        }],
        [`${ROUTE_PREFIX}/simulate/result`, res => sendJson(res, 200, simulatedResults)],
        [`${ROUTE_PREFIX}/password`, (res, _url, req) => {
          // Secrets never travel through configuration; they go to credentials.
          let body = '';
          req.on('data', chunk => {
            body += chunk;
            if (body.length > 4096) req.destroy();
          });
          req.on('end', () => {
            let value;
            try {
              value = JSON.parse(body).password;
            } catch {
              sendJson(res, 400, { error: { code: 'INVALID_JSON' } });
              return;
            }
            if (typeof value !== 'string' || value.length === 0) {
              sendJson(res, 400, { error: { code: 'EMPTY_PASSWORD', message: '密码不能为空' } });
              return;
            }
            writeMqttPassword(ctx, value).then(
              () => {
                void restartMqtt();
                sendJson(res, 200, { ok: true });
              },
              error => sendJson(res, 500, {
                error: { code: 'SAVE_FAILED', message: String(error?.message ?? error) },
              }),
            );
          });
        }],
        [`${ROUTE_PREFIX}/health`, res => sendJson(res, 200, {
          ok: true, records: ledger.size, pending: pending.size,
          mqtt: client === undefined ? 'disabled' : client.connected ? 'online' : 'offline',
          uptimeSeconds: process.uptime(),
        })],
        [`${ROUTE_PREFIX}/settings`, (res, url, req) => {
          if (req.method === 'GET') {
            sendJson(res, 200, { settings, hasPassword: false });
            return;
          }
          // PATCH comes as JSON; keep it tiny and validate field by field.
          let body = '';
          req.on('data', chunk => {
            body += chunk;
            if (body.length > 8192) req.destroy();
          });
          req.on('end', () => {
            let patch;
            try {
              patch = JSON.parse(body);
            } catch {
              sendJson(res, 400, { error: { code: 'INVALID_JSON' } });
              return;
            }
            // `settings` is passed as the authoritative base. The config
            // editor's own `current` only holds the row this plugin's bundle
            // patch inserted (just `enabled`), so merging onto it alone wiped
            // every field a patch did not mention — that is how editing
            // `turnEndContent` silently erased `mqttHost` and killed the MQTT
            // connection.
            trace(`settings patch: baseHost=${JSON.stringify(settings.mqttHost)} accepted=${JSON.stringify(patch)}`);
            saveSettings(ctx, patch ?? {}, settings).then(
              next => {
                trace(`settings patch result: nextHost=${JSON.stringify(next.mqttHost)}`);
                settings = next;
                void restartMqtt();
                void publishAll();
                sendJson(res, 200, { settings });
              },
              error => sendJson(res, 500, { error: { code: 'SAVE_FAILED', message: String(error?.message ?? error) } }),
            );
          });
        }],
      ];

      // Register each route independently: the web server THROWS on a duplicate
      // (kind, path), and one throw inside this effect would leave every later
 // route unregistered — which presents as 404 in the browser.
      const disposers = [];
      let registered = 0;
      for (const [path, handler] of routes) {
        try {
          const dispose = server.register({
            kind: 'exact',
            path,
            handler: (req, res) => {
              if (!guard(req, res)) return;
              if (!['GET', 'PATCH', 'POST'].includes(req.method)) {
                sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } });
                return;
              }
              try {
                handler(res, new URL(req.url ?? '/', 'http://localhost'), req);
              } catch (error) {
                console.warn('[dsh-usage-relay] route failed:', error);
                sendJson(res, 500, { error: { code: 'INTERNAL' } });
              }
            },
          });
          // Keep the disposer: without it an unload leaves this route bound to
          // the OLD module instance, so the next load cannot take the path over
          // and every request keeps running stale code.
          if (typeof dispose === 'function') disposers.push(dispose);
          registered++;
        } catch (error) {
          console.warn(`[dsh-usage-relay] route ${path} already registered:`, String(error?.message ?? error));
          trace(`route FAILED ${path}: ${String(error?.message ?? error)}`);
        }
      }
      trace(`${registered}/${routes.length} routes registered under ${ROUTE_PREFIX}`);

      // Release every route when this plugin context unloads or reloads.
      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            dispose();
          } catch {
            // Already gone.
          }
        }
        trace('routes disposed');
      };
    }, 'dsh-usage-relay: routes');
  });
}

/** Exported for tests. */
export { DEFAULTS };
