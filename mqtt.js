/**
 * Minimal MQTT 3.1.1 client for dsh-usage-relay.
 *
 * Hand-rolled on Node's socket module instead of an npm client: a plugin with
 * no dependencies cannot break on dependency resolution, and the packet set
 * this plugin needs (CONNECT, SUBSCRIBE, PUBLISH, PINGREQ) is small.
 *
 * Supports both directions because Home Assistant must be able to answer:
 * commands arrive on a command topic, state goes out on a state topic.
 */
import net from 'node:net';

/** Encode MQTT's variable-length remaining-length field. */
function encodeLength(length) {
  const bytes = [];
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;
    bytes.push(byte);
  } while (length > 0);
  return Buffer.from(bytes);
}

/** MQTT UTF-8 string: 2-byte big-endian length then the bytes. */
function encodeString(text) {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Read an MQTT string at `offset`; returns the text and the next offset. */
function readString(buffer, offset) {
  if (offset + 2 > buffer.length) return undefined;
  const length = buffer.readUInt16BE(offset);
  const start = offset + 2;
  if (start + length > buffer.length) return undefined;
  return { text: buffer.toString('utf8', start, start + length), next: start + length };
}

/**
 * Build one MQTT control packet.
 * @param type 1 CONNECT, 3 PUBLISH, 8 SUBSCRIBE, 12 PINGREQ, 14 DISCONNECT.
 * @param flags packet-specific bits in the fixed header.
 * @param body variable header plus payload.
 */
function packet(type, flags, body) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);
}

/** Parse one PUBLISH body into its topic and payload. */
function parsePublish(body) {
  const topic = readString(body, 0);
  if (topic === undefined) return undefined;
  // QoS 0 only: the payload starts right after the topic.
  return { topic: topic.text, payload: body.subarray(topic.next).toString('utf8') };
}

export class MqttClient {
  /**
   * @param options broker address, credentials, and the topics to use.
   * @param onMessage called with (topic, payload) for every subscribed message.
   * @param onStatus called with a short status string on connect failures.
   */
  constructor(options, onMessage, onStatus = () => {}) {
    this.options = options;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.socket = undefined;
    this.connected = false;
    this.closed = false;
    this.retry = undefined;
    /** Whether ordinary state publishes are retained by default. */
    this.retainByDefault = options.retain !== false;
    // A per-instance suffix keeps a replacement client from being rejected as
    // "session taken over" while the previous socket is still closing, which
    // happened when a settings change rebuilt the connection twice in one tick.
    this.clientId = `dsh-usage-relay-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    this.pingTimer = undefined;
    this.pending = Buffer.alloc(0);
  }

  /** Open the socket and complete the MQTT handshake. */
  connect() {
    if (this.closed) return;
    const { host, port, username, password } = this.options;
    const socket = net.connect({ host, port });
    this.socket = socket;
    socket.setNoDelay(true);

    socket.on('connect', () => {
      const flags = 0x02 | (username ? 0x80 : 0) | (password ? 0x40 : 0);
      const variableHeader = Buffer.concat([
        encodeString('MQTT'),
        Buffer.from([4, flags, 0, 60]), // protocol level 4, keepalive 60s
      ]);
      const payload = Buffer.concat([
        encodeString(this.clientId),
        username ? encodeString(username) : Buffer.alloc(0),
        password ? encodeString(password) : Buffer.alloc(0),
      ]);
      socket.write(packet(1, 0, Buffer.concat([variableHeader, payload])));
    });

    socket.on('data', chunk => this.#onData(chunk));

    socket.on('error', error => {
      this.onStatus(`error:${error.code ?? 'unknown'}`);
    });

    socket.on('close', () => {
      this.connected = false;
      this.#clearPing();
      if (this.closed) return;
      // Retry politely so a broker restart does not spin the CPU.
      this.retry = setTimeout(() => this.connect(), 30_000);
      if (typeof this.retry.unref === 'function') this.retry.unref();
    });
  }

  /** Buffer bytes and dispatch every complete packet they contain. */
  #onData(chunk) {
    this.pending = Buffer.concat([this.pending, chunk]);

    for (;;) {
      if (this.pending.length < 2) return;
      // Decode the remaining length starting at byte 1.
      let length = 0;
      let shift = 0;
      let index = 1;
      let complete = false;
      for (; index < this.pending.length && index <= 4; index++) {
        const byte = this.pending[index];
        length += (byte & 0x7f) << shift;
        shift += 7;
        if ((byte & 0x80) === 0) {
          complete = true;
          index++;
          break;
        }
      }
      if (!complete) return;
      const headerEnd = index;
      if (this.pending.length < headerEnd + length) return;

      const fixed = this.pending[0];
      const body = this.pending.subarray(headerEnd, headerEnd + length);
      this.pending = this.pending.subarray(headerEnd + length);

      const type = fixed >> 4;
      if (type === 2) {
        // CONNACK: byte 1 is the return code; 0 means accepted.
        const accepted = body.length >= 2 && body[1] === 0;
        this.connected = accepted;
        if (accepted) {
          this.onStatus('online');
          this.#subscribe();
          this.#startPing();
        } else {
          this.onStatus(`refused:${body.length >= 2 ? body[1] : 'unknown'}`);
          this.socket?.destroy();
        }
      } else if (type === 3) {
        const message = parsePublish(body);
        if (message !== undefined) this.onMessage(message.topic, message.payload);
      } else if (type === 9 && process.env.DSH_RELAY_DEBUG) {
        console.log('[dsh-usage-relay] SUBACK received:', [...body]);
      }
      // PINGRESP (13) needs no handling.
    }
  }

  /** Subscribe to the command topics HA publishes to. */
  #subscribe() {
    const topics = this.options.subscribe ?? [];
    if (topics.length === 0) return;
    const parts = [];
    for (const topic of topics) parts.push(encodeString(topic), Buffer.from([0])); // QoS 0
    const body = Buffer.concat([Buffer.from([0, 1]), ...parts]); // packet id 1
    this.socket?.write(packet(8, 0x02, body));
  }

  #startPing() {
    this.#clearPing();
    this.pingTimer = setInterval(() => {
      if (this.connected) this.socket?.write(packet(12, 0, Buffer.alloc(0)));
    }, 30_000);
    if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
  }

  #clearPing() {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  /**
   * Publish one message; false when the socket is not ready.
   *
   * @param retain - omit to use this client's `retainByDefault`.
   */
  publish(topic, payload, retain) {
    if (!this.connected || this.socket === undefined) return false;
    const useRetain = retain === undefined ? this.retainByDefault !== false : retain;
    this.socket.write(publishPacket(topic, payload, useRetain));
    return true;
  }

  /**
   * Publish a Home Assistant discovery config.
   * An empty payload removes the entity, which is how a closed question is withdrawn.
   *
   * Discovery configs are always retained regardless of `retainByDefault`:
   * without them Home Assistant would forget the entity after a restart, which
   * no setting should be able to cause by accident.
   */
  publishDiscovery(topic, config) {
    const payload = config === null || config === undefined ? '' : JSON.stringify(config);
    return this.publish(topic, payload, true);
  }

  /** Close the connection and cancel pending retries. */
  close() {
    this.closed = true;
    this.#clearPing();
    if (this.retry !== undefined) clearTimeout(this.retry);
    try {
      if (this.connected) this.socket?.write(packet(14, 0, Buffer.alloc(0)));
      this.socket?.destroy();
    } catch {
      // Already gone.
    }
  }
}

/** Build the retained PUBLISH packet for a topic and payload. */
function publishPacket(topic, payload, retain = true) {
  const body = Buffer.concat([encodeString(topic), Buffer.from(payload, 'utf8')]);
  return packet(3, retain ? 0x01 : 0x00, body);
}

/** Encoding helpers exposed for unit tests only. */
export const __testing = { encodeLength, encodeString, parsePublish, publishPacket };
