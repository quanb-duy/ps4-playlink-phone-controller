const codec = (() => {
// "That's You!" (Wish Studios, Android 1.6) phone <-> PS4 UDP codec. No dependencies.
// All integers are little-endian.

const SERVER_PORT = 9066; // phone -> console (add UDPPortOffset, normally 0)
const CLIENT_PORT = 9060; // console -> phone (add UDPPortOffset, normally 0)
const APP_VERSION = '2016-07-12-1645'; // InterfaceVersionMessage must equal this
const APP_NAMES = ["It's Who You Know", "That's You!", "C'est Toi!", 'Qui es-tu?', '¡Has Sido Tú!', 'És Tu!', 'To Jesteś Ty!', 'Это ты!', 'Dimmi Chi Sei!'].flatMap((n) => [n, n + '™']);

const MAGIC = {
  joinRequest: Buffer.from('c17cdc0143cf93', 'hex'),
  joinResponse: Buffer.from('6ae4412eb941c1', 'hex'),
  joinRefusal: Buffer.from('98ab6459444e2d', 'hex'),
  packet: Buffer.from('7922', 'hex'), // data segment
  ack: Buffer.from('8a33', 'hex'),
  body: Buffer.from('3154', 'hex'), // message start
  batch: Buffer.from('841240ee', 'hex'),
  batchEnd: Buffer.from('3290', 'hex'),
};
const TYPE_JSON = -7503;
const REFUSE_REASON = { 1: 'NotAllowed', 2: 'NoFreeSlots', 3: 'OnlyOneAllowed' };

const FRAGMENT_SIZE = 1002;
const PART_HEADER_SIZE = 22;
const ACK_SIZE = 38;
const MAX_MESSAGE_SIZE = 131072; // whole message, including the 10-byte body header
const MAX_PARTS = Math.ceil(MAX_MESSAGE_SIZE / FRAGMENT_SIZE);
const JOIN_RETRY_MS = 1500;
const HEARTBEAT_MS = 1000;
const RETRANSMIT_MS = 500;
const CONNECTION_DEATH_MS = 17000;

const EMPTY = Buffer.alloc(0);

function int32le(n) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n | 0);
  return b;
}
const startsWith = (buf, magic) => buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic);

// ---------------------------------------------------------------- encode

// token: one byte (the app picks 0..125 per connection attempt); the console echoes it.
function joinRequest(uid, token) {
  const id = Buffer.from(uid, 'utf8');
  if (id.length > 512) throw new RangeError('uid too long');
  return Buffer.concat([MAGIC.joinRequest, Buffer.from([token & 255]), int32le(id.length), id]);
}

// Console side, for tests and simulators only.
function joinResponse(token) { return Buffer.concat([MAGIC.joinResponse, Buffer.from([token & 255])]); }
function joinRefusal(reason) { return Buffer.concat([MAGIC.joinRefusal, Buffer.from([reason & 255])]); }

// missing: part indexes not received yet. Empty = the whole message arrived.
function ack(messageId, missing = []) {
  const b = Buffer.alloc(ACK_SIZE);
  MAGIC.ack.copy(b, 0);
  b.writeInt32LE(messageId | 0, 2);
  for (const i of missing) {
    if (i < 0 || i > 255) throw new RangeError('part index does not fit the ack bitfield');
    b[6 + (i >> 3)] |= 1 << (i & 7);
  }
  return b;
}

// The heartbeat is the previous ack repeated; before any data arrived it is id -1, all zero.
function heartbeat(lastAck = null) { return lastAck ?? ack(-1); }

function chunk(body, messageId) {
  if (body.length < 1 || body.length > MAX_MESSAGE_SIZE) throw new RangeError(`message size ${body.length} is outside 1..${MAX_MESSAGE_SIZE}`);
  const total = Math.ceil(body.length / FRAGMENT_SIZE);
  const packets = [];
  for (let i = 0; i < total; i++) {
    const offset = i * FRAGMENT_SIZE;
    const part = body.subarray(offset, offset + FRAGMENT_SIZE);
    packets.push(Buffer.concat([MAGIC.packet, int32le(messageId), int32le(total), int32le(i), int32le(part.length), int32le(offset), part]));
  }
  return packets;
}

function message(transferId, payload) {
  return Buffer.concat([MAGIC.body, int32le(transferId), int32le(payload.length), payload]);
}

const jsonBytes = (obj) => Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');

function jsonBody(obj) { return message(TYPE_JSON, jsonBytes(obj)); }

// The receiver looks for the end marker 32 90 before it reads each chunk header, so a chunk whose
// length starts with those bytes (length & 0xffff === 0x9032) would end the batch early. Such a
// chunk gets one harmless trailing byte: a space for JSON, a zero for an image.
function safeChunk({ transferId, data }) {
  if ((data.length & 0xffff) !== MAGIC.batchEnd.readUInt16LE(0)) return { transferId, data };
  return { transferId, data: Buffer.concat([data, Buffer.from([transferId === TYPE_JSON ? 0x20 : 0])]) };
}

// items: [{ transferId, data }]
function batch(rawItems) {
  const items = rawItems.map(safeChunk);
  return Buffer.concat([MAGIC.batch, ...items.flatMap(({ transferId, data }) => [int32le(data.length), int32le(transferId), data]), MAGIC.batchEnd]);
}

// Several JSON messages in one transfer. outerId: a fresh positive transfer id.
function multiJsonBody(objs, outerId) {
  return message(outerId, batch(objs.map((o) => ({ transferId: TYPE_JSON, data: jsonBytes(o) }))));
}

// ClientImageResourceContentTransferMessage / ClientImageUGCContentMessage: the control JSON
// (its TransferID must be transferId) and the image travel together, JSON first.
function imageBody(controlJson, image, transferId, outerId = transferId + 1) {
  return message(outerId, batch([
    { transferId: TYPE_JSON, data: jsonBytes(controlJson) },
    { transferId, data: image },
  ]));
}

// A bare binary transfer (ImageContentTransferMessage / DrawingCanvasContentTransferMessage):
// send jsonBody(control) as its own message first, then this.
function binaryBody(data, transferId) { return message(transferId, data); }

// ---------------------------------------------------------------- decode

// fragments: a Map the caller keeps per connection. Kinds returned:
//   short | unknown | joinResponse{token} | joinRefusal{reason,reasonName} | joinRequest{token,uid}
//   connectionInit                    ack for id -1 (idle heartbeat)
//   ack{id} | nack{id,missing}        nack = resend exactly the parts in `missing`
//   fragment{id,missing}              answer with ack(id, missing)
//   data{id,messages,binaries}        answer with ack(id); drop ids already handled
function decodePacket(data, fragments) {
  if (startsWith(data, MAGIC.joinResponse) && data.length >= 8) return { kind: 'joinResponse', token: data[7] };
  if (startsWith(data, MAGIC.joinRefusal) && data.length >= 8) return { kind: 'joinRefusal', reason: data[7], reasonName: REFUSE_REASON[data[7]] ?? 'Unknown' };
  if (startsWith(data, MAGIC.joinRequest) && data.length >= 12) {
    return { kind: 'joinRequest', token: data[7], uid: data.toString('utf8', 12, 12 + data.readInt32LE(8)) };
  }
  if (startsWith(data, MAGIC.ack)) {
    if (data.length !== ACK_SIZE) return { kind: data.length < ACK_SIZE ? 'short' : 'unknown' };
    const id = data.readInt32LE(2);
    if (id === -1) return { kind: 'connectionInit' };
    const missing = [];
    for (let i = 0; i < 256; i++) if (data[6 + (i >> 3)] & (1 << (i & 7))) missing.push(i);
    return missing.length ? { kind: 'nack', id, missing } : { kind: 'ack', id };
  }
  if (!startsWith(data, MAGIC.packet)) return { kind: data.length < 2 ? 'short' : 'unknown' };
  if (data.length < PART_HEADER_SIZE) return { kind: 'short' };
  const id = data.readInt32LE(2);
  const total = data.readInt32LE(6);
  const index = data.readInt32LE(10);
  const size = data.readInt32LE(14);
  const offset = data.readInt32LE(18);
  if (total < 1 || total > MAX_PARTS || index < 0 || index >= total) return { kind: 'unknown' };
  if (size < 0 || offset < 0 || offset + size > MAX_MESSAGE_SIZE || data.length < PART_HEADER_SIZE + size) return { kind: 'unknown' };
  const part = data.subarray(PART_HEADER_SIZE, PART_HEADER_SIZE + size);
  if (total === 1) return { kind: 'data', id, ...decodeBody(part) };
  let entry = fragments.get(id);
  if (!entry || entry.total !== total) fragments.set(id, entry = { total, parts: new Map(), at: 0 });
  entry.at = Date.now();
  entry.parts.set(index, { offset, part: Buffer.from(part) });
  if (entry.parts.size < total) {
    const missing = [];
    for (let i = 0; i < total; i++) if (!entry.parts.has(i)) missing.push(i);
    return { kind: 'fragment', id, missing };
  }
  fragments.delete(id);
  const last = entry.parts.get(total - 1);
  const whole = Buffer.alloc(last.offset + last.part.length);
  for (const { offset: o, part: p } of entry.parts.values()) p.copy(whole, o);
  return { kind: 'data', id, ...decodeBody(whole) };
}

// -> { transferId, messages: [parsed JSON], binaries: [{ transferId, data }], error? }
function decodeBody(body) {
  const out = { transferId: 0, messages: [], binaries: [] };
  if (body.length < 10 || !startsWith(body, MAGIC.body)) return { ...out, error: 'bad message start' };
  out.transferId = body.readInt32LE(2);
  const length = body.readInt32LE(6);
  if (length + 10 !== body.length) return { ...out, error: 'bad message length' }; // the app rejects these too
  const payload = body.subarray(10);
  const put = (transferId, data) => {
    if (transferId !== TYPE_JSON) return void out.binaries.push({ transferId, data });
    try { out.messages.push(JSON.parse(data.toString('utf8'))); } catch { out.error = 'bad JSON'; }
  };
  if (!startsWith(payload, MAGIC.batch)) { put(out.transferId, payload); return out; }
  let pos = 4;
  while (pos + 8 <= payload.length) {
    const n = payload.readInt32LE(pos);
    const id = payload.readInt32LE(pos + 4);
    if (n < 0 || pos + 8 + n > payload.length) { out.error = 'bad batch chunk'; break; }
    put(id, n ? payload.subarray(pos + 8, pos + 8 + n) : EMPTY);
    pos += 8 + n;
    if (payload.length - pos <= 2) break; // only the end marker is left
  }
  return out;
}

return { SERVER_PORT, CLIENT_PORT, APP_VERSION, APP_NAMES, MAGIC, TYPE_JSON, REFUSE_REASON, FRAGMENT_SIZE, PART_HEADER_SIZE, ACK_SIZE, MAX_MESSAGE_SIZE, MAX_PARTS, JOIN_RETRY_MS, HEARTBEAT_MS, RETRANSMIT_MS, CONNECTION_DEATH_MS, joinRequest, joinResponse, joinRefusal, ack, heartbeat, chunk, message, jsonBody, batch, multiJsonBody, imageBody, binaryBody, decodePacket, decodeBody };
})();
