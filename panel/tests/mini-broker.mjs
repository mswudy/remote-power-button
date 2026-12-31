/*
 * Minimal MQTT 3.1.1-over-WebSocket broker for the panel's local tests and
 * demo.  It is intentionally test-only and dependency-free (Node >= 22).
 *
 * Supported: CONNECT (username/password, will/LWT), SUBSCRIBE/SUBACK with
 * retained delivery, QoS 0/1 PUBLISH + PUBACK routing, retained messages,
 * UNSUBSCRIBE, PINGREQ, DISCONNECT.  It is NOT a production broker and has no
 * keepalive enforcement, persistence, QoS 2 or topic-alias support.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeRemainingLength(value) {
  const bytes = [];
  let x = value;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    bytes.push(digit);
  } while (x > 0);
  return Buffer.from(bytes);
}

function encodeString(text) {
  const payload = Buffer.from(String(text), 'utf8');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length, 0);
  return Buffer.concat([length, payload]);
}

function mqttPacket(firstByte, body) {
  return Buffer.concat([Buffer.from([firstByte]), encodeRemainingLength(body.length), body]);
}

function asBuffer(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

export function topicMatches(filter, topic) {
  const f = String(filter).split('/');
  const t = String(topic).split('/');
  for (let i = 0; i < f.length; i += 1) {
    if (f[i] === '#') return i === f.length - 1;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

class WsClient {
  constructor(broker, socket, head) {
    this.broker = broker;
    this.socket = socket;
    this.wsBuffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.mqttBuffer = Buffer.alloc(0);
    this.subs = new Map();
    this.clientId = '';
    this.username = null;
    this.will = null;
    this.connected = false;
    this.mqttDisconnected = false;
    this.closed = false;
    this.nextPacketId = 1;
    this.mqttBuffer = Buffer.alloc(0);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClose());
    socket.on('error', () => { /* close handler cleans up */ });
    if (head && head.length) this._onData(head);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.wsBuffer = Buffer.concat([this.wsBuffer, chunk]);
    this._parseFrames();
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const body = payload || Buffer.alloc(0);
    let header;
    if (body.length < 126) {
      header = Buffer.from([0x80 | opcode, body.length]);
    } else if (body.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(body.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeUInt32BE(0, 2);
      header.writeUInt32BE(body.length, 6);
    }
    try {
      this.socket.write(Buffer.concat([header, body]));
    } catch (error) { /* socket closed */ }
  }

  _sendMqtt(buffer) {
    this._sendFrame(0x2, buffer);
  }

  _parseFrames() {
    let buffer = this.wsBuffer;
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) break;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) break;
        const hi = buffer.readUInt32BE(2);
        const lo = buffer.readUInt32BE(6);
        length = hi * 4294967296 + lo;
        offset = 10;
        if (length > 2 * 1024 * 1024) {
          buffer = Buffer.alloc(0);
          this.socket.destroy();
          return;
        }
      }
      let mask = null;
      if (masked) {
        if (buffer.length < offset + 4) break;
        mask = buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buffer.length < offset + length) break;
      let payload = Buffer.from(buffer.subarray(offset, offset + length));
      buffer = buffer.subarray(offset + length);
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      }

      if (opcode === 0x8) {
        // WebSocket close frame: acknowledge and close the TCP socket.  This is
        // not an MQTT DISCONNECT, so a configured will is still published.
        this._sendFrame(0x8, Buffer.alloc(0));
        this.socket.end();
        break;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._onWsMessage(payload);
        } else {
          this.fragments = [payload];
          this.fragmentOpcode = opcode;
        }
      } else if (opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          this.fragments = [];
          this._onWsMessage(whole);
        }
      }
      // Reserved opcodes are ignored.
    }
    this.wsBuffer = buffer;
  }

  _onWsMessage(payload) {
    this.mqttBuffer = Buffer.concat([this.mqttBuffer, payload]);
    this._parseMqtt();
  }

  _parseMqtt() {
    while (true) {
      if (this.closed) return;
      const buf = this.mqttBuffer;
      if (buf.length < 2) return;
      const type = buf[0] >> 4;
      const flags = buf[0] & 0x0f;
      let multiplier = 1;
      let remaining = 0;
      let index = 1;
      let digit;
      do {
        if (index >= buf.length) return;
        digit = buf[index];
        index += 1;
        remaining += (digit & 0x7f) * multiplier;
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128 * 128) {
          this.socket.destroy();
          return;
        }
      } while ((digit & 0x80) !== 0);
      if (buf.length < index + remaining) return;
      const body = buf.subarray(index, index + remaining);
      this.mqttBuffer = buf.subarray(index + remaining);
      try {
        this._handlePacket(type, flags, body);
      } catch (error) {
        this.broker.emit('protocol-error', { clientId: this.clientId, error: String(error && error.message) });
        this.socket.destroy();
        return;
      }
    }
  }

  _handlePacket(type, flags, body) {
    switch (type) {
      case 1: this._handleConnect(body); break;
      case 3: this._handlePublish(flags, body); break;
      case 4: break; // PUBACK for broker->client deliveries
      case 8: this._handleSubscribe(body); break;
      case 10: this._handleUnsubscribe(body); break;
      case 12: this._sendMqtt(Buffer.from([0xD0, 0x00])); break; // PINGRESP
      case 14:
        this.mqttDisconnected = true;
        this.broker.emit('disconnect', { clientId: this.clientId, at: Date.now() });
        try {
          this._sendFrame(0x8, Buffer.alloc(0));
          this.socket.end();
        } catch (error) { /* ignore */ }
        break;
      default:
        this.broker.emit('protocol-error', { clientId: this.clientId, error: `unsupported packet type ${type}` });
        break;
    }
  }

  _handleConnect(body) {
    if (this.connected) {
      this.socket.destroy();
      return;
    }
    let i = 0;
    const readString = () => {
      if (i + 2 > body.length) throw new Error('truncated string length');
      const length = body.readUInt16BE(i);
      i += 2;
      if (i + length > body.length) throw new Error('truncated string');
      const value = body.toString('utf8', i, i + length);
      i += length;
      return value;
    };
    const readBytes = () => {
      if (i + 2 > body.length) throw new Error('truncated bytes length');
      const length = body.readUInt16BE(i);
      i += 2;
      if (i + length > body.length) throw new Error('truncated bytes');
      const value = Buffer.from(body.subarray(i, i + length));
      i += length;
      return value;
    };
    const protocolName = readString();
    const level = body[i];
    i += 1;
    const connectFlags = body[i];
    i += 1;
    const keepalive = body.readUInt16BE(i);
    i += 2;
    const clientId = readString();
    let will = null;
    if ((connectFlags & 0x04) !== 0) {
      const topic = readString();
      const payload = readBytes();
      will = {
        topic,
        payload,
        qos: (connectFlags >> 3) & 0x03,
        retain: (connectFlags & 0x20) !== 0,
      };
    }
    let username = null;
    let password = null;
    if ((connectFlags & 0x80) !== 0) username = readString();
    if ((connectFlags & 0x40) !== 0) password = readBytes().toString('utf8');

    if (protocolName !== 'MQTT' || level !== 4) {
      this._sendMqtt(Buffer.from([0x20, 0x02, 0x00, 0x01]));
      this.socket.end();
      return;
    }

    const expectedUser = this.broker.options.username;
    const expectedPass = this.broker.options.password;
    const authRequired = expectedUser !== null && expectedUser !== undefined;
    if (authRequired && (username !== expectedUser || password !== expectedPass)) {
      this.broker.authFailures.push({ username, at: Date.now() });
      this.broker.emit('auth-failure', { username });
      this._sendMqtt(Buffer.from([0x20, 0x02, 0x00, 0x05])); // Not authorized
      this.socket.end();
      return;
    }

    this.clientId = clientId || `anon-${crypto.randomBytes(4).toString('hex')}`;
    this.username = username;
    this.will = will;
    this.connected = true;
    // Duplicate client id: kick the old connection (MQTT 3.1.1 behaviour).
    for (const other of this.broker.clients) {
      if (other !== this && other.clientId === this.clientId) {
        try { other.socket.destroy(); } catch (error) { /* ignore */ }
      }
    }
    this.broker.clients.add(this);
    const entry = {
      clientId: this.clientId,
      username,
      hasPassword: password !== null,
      hasWill: !!will,
      keepalive,
      clean: (connectFlags & 0x02) !== 0,
      at: Date.now(),
    };
    this.broker.connectLog.push(entry);
    this.broker.emit('connect', entry);
    this._sendMqtt(Buffer.from([0x20, 0x02, 0x00, 0x00]));
  }

  _handlePublish(flags, body) {
    const qos = (flags >> 1) & 0x03;
    const retain = (flags & 0x01) !== 0;
    let i = 0;
    const topicLength = body.readUInt16BE(i);
    i += 2;
    const topic = body.toString('utf8', i, i + topicLength);
    i += topicLength;
    let packetId = null;
    if (qos > 0) {
      packetId = body.readUInt16BE(i);
      i += 2;
    }
    const payload = Buffer.from(body.subarray(i));
    const text = payload.toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch (error) { json = null; }
    const entry = {
      topic,
      payload: text,
      json,
      retain,
      qos,
      clientId: this.clientId,
      at: Date.now(),
    };
    this.broker.clientPublishes.push(entry);
    this.broker.emit('client-publish', entry);

    // Test hooks: simulate the network failing around a client publish.
    const failMode = this.broker.failNextPublish;
    if (failMode) {
      this.broker.failNextPublish = null;
      if (failMode === 'drop') {
        // The broker never acknowledges and never routes; connection dies.
        this.socket.destroy();
        return;
      }
      if (failMode === 'noPuback') {
        // Connection stays open, but no PUBACK and no routing.
        return;
      }
    }

    if (qos === 1) {
      this._sendMqtt(Buffer.from([0x40, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]));
    } else if (qos === 2) {
      // QoS 2 is not supported by the panel; treat it like QoS 1 for tests.
      this._sendMqtt(Buffer.from([0x50, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]));
    }
    if (retain) {
      if (payload.length === 0) this.broker.retained.delete(topic);
      else this.broker.retained.set(topic, { payload, qos });
    }
    this.broker._route(topic, payload, { qos: qos > 0 ? 1 : 0 });
  }

  _handleSubscribe(body) {
    let i = 0;
    const packetId = body.readUInt16BE(i);
    i += 2;
    const granted = [];
    const filters = [];
    while (i < body.length) {
      const length = body.readUInt16BE(i);
      i += 2;
      const filter = body.toString('utf8', i, i + length);
      i += length;
      const qos = body[i];
      i += 1;
      this.subs.set(filter, Math.min(qos, 1));
      granted.push(Math.min(qos, 1));
      filters.push({ filter, qos: Math.min(qos, 1) });
      const entry = { clientId: this.clientId, topic: filter, qos: Math.min(qos, 1), at: Date.now() };
      this.broker.subscribeLog.push(entry);
      this.broker.emit('subscribe', entry);
    }
    const ack = Buffer.concat([
      Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]),
      Buffer.from(granted),
    ]);
    this._sendMqtt(mqttPacket(0x90, ack));
    // Deliver retained messages matching each new subscription.
    for (const { filter, qos } of filters) {
      for (const [topic, stored] of this.broker.retained) {
        if (!topicMatches(filter, topic)) continue;
        this._deliver(topic, stored.payload, {
          qos: Math.min(stored.qos || 0, qos),
          retain: true,
        });
      }
    }
  }

  _handleUnsubscribe(body) {
    let i = 0;
    const packetId = body.readUInt16BE(i);
    i += 2;
    while (i < body.length) {
      const length = body.readUInt16BE(i);
      i += 2;
      const filter = body.toString('utf8', i, i + length);
      i += length;
      this.subs.delete(filter);
    }
    this._sendMqtt(Buffer.from([0xB0, 0x02, (packetId >> 8) & 0xff, packetId & 0xff]));
  }

  _deliver(topic, payload, options = {}) {
    if (!this.connected || this.closed || this.socket.destroyed) return;
    const qos = options.qos === 1 ? 1 : 0;
    const retain = options.retain === true;
    const parts = [encodeString(topic)];
    if (qos > 0) {
      const packetId = this.nextPacketId;
      this.nextPacketId = this.nextPacketId >= 65535 ? 1 : this.nextPacketId + 1;
      const idBuf = Buffer.alloc(2);
      idBuf.writeUInt16BE(packetId, 0);
      parts.push(idBuf);
    }
    parts.push(asBuffer(payload));
    const first = 0x30 | (qos << 1) | (retain ? 0x01 : 0x00);
    this._sendMqtt(mqttPacket(first, Buffer.concat(parts)));
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    this.broker.clients.delete(this);
    const graceful = this.mqttDisconnected;
    if (!graceful && this.will) {
      this.broker._publishWill(this.will, this.clientId);
    }
    this.broker.emit('client-close', { clientId: this.clientId, graceful, at: Date.now() });
  }
}

export class MiniBroker extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = {
      host: '127.0.0.1',
      username: null,
      password: null,
      ...options,
    };
    this.retained = new Map();
    this.clients = new Set();
    this.clientPublishes = [];
    this.connectLog = [];
    this.subscribeLog = [];
    this.authFailures = [];
    this.closeLog = [];
    this.failNextPublish = null; // 'drop' | 'noPuback' | null (test hook)
    this.server = http.createServer((req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('MQTT over WebSocket endpoint (test broker)');
    });
    this.server.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));
    this.server.on('clientError', (error, socket) => {
      try { socket.destroy(); } catch (ignored) { /* ignore */ }
    });
    this.on('client-close', (entry) => this.closeLog.push(entry));
  }

  async listen(port = 0) {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      this.server.once('error', onError);
      this.server.listen(port, this.options.host, () => {
        this.server.removeListener('error', onError);
        resolve();
      });
    });
    this.port = this.server.address().port;
    return this;
  }

  get url() {
    return `ws://${this.options.host}:${this.port}/mqtt`;
  }

  async close() {
    for (const client of [...this.clients]) {
      try { client.socket.destroy(); } catch (error) { /* ignore */ }
    }
    await new Promise((resolve) => this.server.close(() => resolve()));
  }

  dropAllClients() {
    for (const client of [...this.clients]) {
      try { client.socket.destroy(); } catch (error) { /* ignore */ }
    }
  }

  setRetained(topic, payload, qos = 1) {
    this.retained.set(topic, { payload: asBuffer(payload), qos });
  }

  clearRetained(topic) {
    this.retained.delete(topic);
  }

  /** Publish a message as the broker (e.g. a simulated device). */
  publish(topic, payload, options = {}) {
    const qos = options.qos === 0 ? 0 : 1;
    const retain = options.retain === true;
    const buf = asBuffer(payload);
    if (retain) {
      if (buf.length === 0) this.retained.delete(topic);
      else this.retained.set(topic, { payload: buf, qos });
    }
    this._route(topic, buf, { qos });
    this.emit('broker-publish', { topic, payload: buf.toString('utf8'), retain, qos, at: Date.now() });
  }

  _route(topic, payload, options = {}) {
    const qos = options.qos === 1 ? 1 : 0;
    for (const client of [...this.clients]) {
      let delivered = false;
      for (const [filter, subQos] of client.subs) {
        if (!topicMatches(filter, topic)) continue;
        // If several filters match, deliver once at the highest granted QoS
        // that this broker supports (0 or 1).
        const effective = Math.min(qos, subQos);
        if (!delivered || effective > 0) {
          client._deliver(topic, payload, { qos: effective, retain: false });
          delivered = true;
        }
        if (effective === 1) break;
      }
    }
  }

  _publishWill(will, clientId) {
    const payload = will.payload || Buffer.alloc(0);
    if (will.retain) {
      if (payload.length === 0) this.retained.delete(will.topic);
      else this.retained.set(will.topic, { payload, qos: Math.min(will.qos || 0, 1) });
    }
    this._route(will.topic, payload, { qos: Math.min(will.qos || 0, 1) });
    this.emit('will', { clientId, topic: will.topic, payload: payload.toString('utf8'), at: Date.now() });
  }

  _handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const requestedProtocols = String(req.headers['sec-websocket-protocol'] || '')
      .split(',').map((item) => item.trim()).filter(Boolean);
    const protocol = requestedProtocols.includes('mqtt') ? 'mqtt' : requestedProtocols[0] || 'mqtt';
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      `Sec-WebSocket-Protocol: ${protocol}\r\n` +
      '\r\n'
    );
    socket.setNoDelay(true);
    new WsClient(this, socket, head);
  }

  /** Wait (poll) for a matching client publish at or after an index. */
  async waitForClientPublish(options = {}) {
    const afterIndex = options.afterIndex || 0;
    const predicate = options.predicate || (() => true);
    const timeoutMs = options.timeoutMs || 3000;
    const started = Date.now();
    while (true) {
      const found = this.clientPublishes.slice(afterIndex).find(predicate);
      if (found) return found;
      if (Date.now() - started > timeoutMs) {
        throw new Error('timed out waiting for client publish');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

export default MiniBroker;
