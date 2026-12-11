/**
 * Pending-interaction registry for dsh-usage-relay.
 *
 * Approval requests and user questions block the agent until they are answered.
 * This module publishes each one to Home Assistant as a pending item, and
 * settles it from either side: the in-app UI (via the waterfall `next()`) or a
 * command coming back from HA.
 *
 * Every pending entry has a settle function that is safe to call many times;
 * only the first call wins, so a double-click in HA cannot decide twice.
 */

let counter = 0;

/** Short, unique, MQTT-topic-safe id. */
export function nextId(prefix) {
  counter = (counter + 1) % 100000;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export class PendingRegistry {
  constructor() {
    /** @type {Map<string, {kind: string, data: object, settle: (choice: string) => void}>} */
    this.items = new Map();
    this.onChange = () => {};
  }

  /**
   * Register one pending item; returns its id and the promise it settles.
   *
   * @param executor OPTIONAL hook called immediately with the settle function,
   *   for callers that need to settle from inside a rejection handler. Callers
   *   that just want to wait must NOT pass a function that resolves anything —
   *   awaiting `entry.promise` is the supported way.
   */
  add(kind, id, data, executor) {
    let resolveOnce;
    const promise = new Promise(resolve => {
      resolveOnce = resolve;
    });
    let settled = false;
    const settle = choice => {
      if (settled) return;
      settled = true;
      this.items.delete(id);
      this.onChange();
      resolveOnce(choice);
    };
    // `addedAt` orders concurrent requests so the oldest is shown first.
    this.items.set(id, { kind, data: { ...data, addedAt: Date.now() }, settle });
    if (typeof executor === 'function') executor(settle);
    this.onChange();
    return { id, promise };
  }

  /** Answer a pending item from an outside channel such as HA. */
  answer(id, choice) {
    const item = this.items.get(id);
    if (item === undefined) return false;
    item.settle(choice);
    return true;
  }

  /** Drop an item without deciding it (the request was cancelled). */
  cancel(id) {
    const item = this.items.get(id);
    if (item === undefined) return false;
    item.settle('cancelled');
    return true;
  }

  /** All pending items, for publishing to HA. */
  list() {
    return [...this.items.entries()].map(([id, item]) => ({ id, kind: item.kind, ...item.data }));
  }

  get size() {
    return this.items.size;
  }

  clear() {
    for (const id of [...this.items.keys()]) this.cancel(id);
  }
}
