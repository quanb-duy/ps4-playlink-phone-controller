#!/usr/bin/env node
// That's You! relay: lets phone browsers stand in for the discontinued phone app.
//
// Runs as a normal user. It has no file access and cannot start other programs:
// it only talks to phones (HTTP/WebSocket) and to the console (UDP).
// Extra player addresses are added and removed by play.sh, not here.
//
// Usage: node thats-you.mjs [--port 8080] [--console 192.168.1.50] [--addresses ip,ip,...] [--verbose]
//
// GPL-3.0. Based on the Knowledge is Power relay from https://github.com/TotoBarbota/reverse-of-power-web-version,
// itself derived from https://github.com/synchrone/reverse-of-power (both GPL-3.0).

import http from 'node:http';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';

/*@@include shared/qr.js@@*/
/*@@include shared/join-page.js@@*/

const EMBEDDED = /*@@EMBEDDED@@*/ null;

const RELAY_VERSION = '1.0.0';
const SERVER_PORT = 9066;
const CLIENT_PORT = 9060;
const MAX_PLAYERS = 6;
const GAME_VERSION = '2016-07-12-1645'; // the version string the original app expects
const HISTORY_LIMIT = 5000;
const SILENCE_MS = 20000; // no packet from the console for this long: the game is gone
const STUCK_MS = 30000; // one message unconfirmed for this long: the connection is broken
const MAX_PHONES = 24; // open WebSocket connections
const MAX_WS_BYTES = 8 * 1024 * 1024; // one phone message, fragments included
const MAX_IMAGES = 200; // photos kept per player
const SESSION_IDLE_MS = 30 * 60 * 1000;

// ================================================================ utilities

const args = parseArgs(process.argv.slice(2));

function parseArgs(argv) {
  const out = { port: 8080, console: null, addresses: [], verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--console') out.console = argv[++i];
    else if (a === '--addresses') out.addresses = String(argv[++i] || '').split(',').filter((ip) => net.isIPv4(ip));
    else if (a === '--verbose') out.verbose = true;
  }
  return out;
}

function log(...parts) {
  const ts = new Date().toTimeString().slice(0, 8);
  // Names come from the network: strip control characters before printing them.
  console.log(`[${ts}] ${parts.join(' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')}`);
}
function debug(...parts) {
  if (args.verbose) log(...parts);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ipToInt(ip) {
  return ip.split('.').reduce((acc, o) => ((acc << 8) | Number(o)) >>> 0, 0);
}
function intToIp(n) {
  return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
}
function sameSubnet(a, b, mask) {
  const m = ipToInt(mask);
  return (ipToInt(a) & m) === (ipToInt(b) & m);
}
function localIPv4s() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address, netmask: a.netmask, cidr: a.cidr });
    }
  }
  return out;
}
function hasLocalAddress(ip) {
  return localIPv4s().some((a) => a.address === ip);
}

// ================================================================ protocol codec

/*@@include shared/codec.js@@*/

// The console expects a JFIF JPEG (FFD8 FFE0). Some phone encoders write Exif or
// no APP0 segment, so insert a minimal JFIF header when it is missing.
function ensureJfif(jpeg) {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) return jpeg;
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  return Buffer.concat([jpeg.subarray(0, 2), app0, jpeg.subarray(2)]);
}

// The console may write enum values as names, numbers or numeric strings, and nests
// commands as JSON text. Phones always get numbers and plain objects.
const ENUMS = {
  action: { NotSet: -1, Idle: 1, JokerScreen: 2, AnswerQuestion: 3, ContinueButton: 4, HoldingScreen: 5, Drawing: 7, TextEntry: 8, ScenarioTransition: 9, RoleCall: 11, TakeDrawingCanvasPhoto: 12, StartGameButtonPrompt: 14, EndOfGameMessage: 15, SendAnswer: 16, SendJoker: 17, SendTextEntry: 18, SendDrawing: 19, UGCSelection: 20, MessageCollection: 21, ActivityMessage: 22, MimicThis: 23, SendMimicThisPhoto: 24, QuickDrawTakePhoto: 25, QuickDrawDrawing: 27, SendQuickDrawDrawing: 28, Pause: 29, Unpause: 30, EditProfile: 31 },
  roundID: { TopDrawer: 1, ThatsYou: 2, PictureThis: 4, CanvasOpinion: 8, ThatsYouGC: 16, BlankYou: 32, MimicThis: 64, WouldYouRather: 128, QuickDraw: 256, NoType: 512 },
  HoldingScreenType: { NONE: 0, BLANK: 1, OTHER_PLAYER_CHOOSING_UGC: 2, OTHER_PLAYER_TAKING_PHOTO: 3, LOOK_AT_TV: 4, QUICK_DRAW: 5, CUSTOM_MESSAGE: 6, QUICK_DRAW_MESSAGE: 7, REJOIN: 8, STRING_HACKS: 99 },
  Msg: { Default: 0, GameFull: 2, ConnectionFailed: 3, ConnectionRejected: 4, VersionDisparity: 5, OnlyOnePlayer: 6, ConnectionNotAllowed: 7 },
  Rqrmnt: { NoRequirement: 0, Required: 1, SafeToUnload: 2 },
  type: { NONE: -1, PAUSE: 0, UNPAUSE: 1 },
};
ENUMS.RoundType = ENUMS.roundID;

function normalise(m, depth = 0) {
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch { return null; } }
  if (!m || typeof m !== 'object' || Array.isArray(m) || depth > 4) return null;
  const out = { ...m };
  for (const [key, names] of Object.entries(ENUMS)) {
    if (typeof out[key] !== 'string') continue;
    if (Object.hasOwn(names, out[key])) out[key] = names[out[key]];
    else if (/^-?\d+$/.test(out[key])) out[key] = Number(out[key]);
  }
  if (out.PostActivityMesssage !== undefined) {
    out.PostActivityMessage ??= out.PostActivityMesssage;
    delete out.PostActivityMesssage;
  }
  for (const key of ['ActivityMessage', 'PostActivityMessage']) if (out[key]) out[key] = normalise(out[key], depth + 1);
  if (Array.isArray(out.Messages)) out.Messages = out.Messages.map((x) => normalise(x, depth + 1)).filter(Boolean);
  if (Array.isArray(out.Requirements)) out.Requirements = out.Requirements.map((x) => normalise(x, depth + 1)).filter(Boolean);
  return out;
}

// ================================================================ console discovery

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const a of localIPv4s()) {
    out.add(intToIp((ipToInt(a.address) & ipToInt(a.netmask)) | (~ipToInt(a.netmask) >>> 0)));
  }
  return [...out];
}

async function discoverConsoles(timeoutMs = 2500) {
  const sock = dgram.createSocket('udp4');
  const found = new Map();
  sock.on('error', () => {});
  sock.on('message', (msg, rinfo) => {
    const text = msg.toString('utf8');
    if (!text.startsWith('HTTP/')) return;
    const headers = {};
    for (const line of text.split('\n').slice(1)) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const status = Number(text.split(' ')[1]);
    found.set(rinfo.address, {
      ip: rinfo.address,
      name: headers['host-name'] || headers['host-type'] || 'PlayStation',
      type: headers['host-type'] || 'PS',
      awake: status === 200,
    });
  });
  try {
    await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(0, resolve); });
    sock.setBroadcast(true);
    for (const addr of broadcastAddresses()) {
      sock.send(Buffer.from('SRCH * HTTP/1.1\ndevice-discovery-protocol-version:00020020\n'), 987, addr);
      sock.send(Buffer.from('SRCH * HTTP/1.1\ndevice-discovery-protocol-version:00030010\n'), 9302, addr);
    }
    await sleep(timeoutMs);
  } catch (e) {
    log(`Console search failed: ${e.message}`);
  } finally {
    try { sock.close(); } catch { /* closed */ }
  }
  return [...found.values()];
}

let knownConsoles = [];
async function refreshConsoles() {
  if (args.console) {
    knownConsoles = [{ ip: args.console, name: 'PlayStation', type: 'PS', awake: true }];
    return knownConsoles;
  }
  knownConsoles = await discoverConsoles();
  return knownConsoles;
}

// ================================================================ address pool

// One local IPv4 address per player: the computer's own address first, then the
// extra ones play.sh added before starting the relay.
const pool = {
  iface: null,
  extra: args.addresses,
  inUse: new Map(), // ip -> deviceUid
  lastIp: new Map(), // deviceUid -> ip

  get multiEnabled() { return this.extra.length > 0; },
  get size() { return Math.min(MAX_PLAYERS, 1 + this.extra.length); },

  ifaceFor(consoleIp) {
    return localIPv4s().find((a) => !this.extra.includes(a.address) && sameSubnet(a.address, consoleIp, a.netmask)) || null;
  },

  acquire(deviceUid, consoleIp) {
    const iface = this.ifaceFor(consoleIp);
    if (!iface) throw new Error(`This computer has no network address on the same network as the console (${consoleIp}).`);
    this.iface = iface;
    for (const [ip, owner] of this.inUse) if (owner === deviceUid) return ip;
    const usable = [iface.address, ...this.extra].slice(0, MAX_PLAYERS).filter((ip) => !this.inUse.has(ip) && hasLocalAddress(ip));
    if (!usable.length) throw new Error(`All ${this.size} player places are taken. If someone opened the game twice, for example in Messenger and in Safari, leave the game in one of them.`);
    const last = this.lastIp.get(deviceUid);
    const ip = usable.includes(last) ? last : usable[0];
    this.inUse.set(ip, deviceUid);
    this.lastIp.set(deviceUid, ip);
    if (this.lastIp.size > 100) this.lastIp.delete(this.lastIp.keys().next().value);
    return ip;
  },

  release(ip) {
    this.inUse.delete(ip);
  },
};

// ================================================================ console session

// One UDP session with the console per phone. It outlives the phone's WebSocket so
// a phone that locks its screen or reloads the page stays in the game.
class ConsoleSession {
  constructor({ deviceUid, consoleIp, localIp, device }) {
    this.deviceUid = deviceUid;
    this.consoleIp = consoleIp;
    this.localIp = localIp;
    this.device = device;
    this.state = 'connecting';
    this.error = null;
    this.deviceInfoSent = false;
    // A random start keeps the console from mistaking a restarted relay's messages for old ones.
    this.counter = crypto.randomInt(1, 1000000);
    this.token = crypto.randomInt(126); // echoed by the console when it accepts the join
    this.lastAck = null;
    this.outbox = []; // one message is in flight at a time, as in the original app
    this.inFlight = null;
    this.seenIds = new Set();
    this.fragments = new Map();
    this.history = [];
    this.images = new Map();
    this.pendingImageControls = new Map();
    this.pendingImages = new Map();
    this.receivedResources = new Set();
    this.pendingResources = new Map();
    this.pendingRequirements = null;
    this.client = null;
    this.lastClientAt = Date.now();
    this.accepted = false; // the console answered the connection request
    this.refused = false; // the console reported that nothing listens on the game port
    this.sendConnected = false;
    this.connectStartedAt = Date.now();
    this.lastPacketAt = Date.now();
    this.portOffset = 0;
    this.playerId = null;
    this.slotId = null;
    this.sid = crypto.randomBytes(4).toString('hex');
    this.seq = 0;
  }

  async start() {
    await this.openSockets();
    if (this.state === 'closed' || this.state === 'failed') return;
    log(`[${this.tag()}] connecting to ${this.consoleIp} from ${this.localIp}`);
    this.timer = setInterval(() => this.tick(), 1000);
    this.retransmitTimer = setInterval(() => this.retransmit(), 250);
    this.tick();
  }

  async openSockets() {
    this.sendConnected = false;
    this.sendSock = dgram.createSocket('udp4');
    this.recvSock = dgram.createSocket('udp4');
    this.sendSock.on('error', (e) => this.onSendError(e));
    this.sendSock.on('message', (msg, rinfo) => debug(`[${this.tag()}] ignored ${msg.length} bytes from ${rinfo.address}:${rinfo.port} on the sending port`));
    this.recvSock.on('error', (e) => this.fail(`Could not listen on ${this.localIp}:${CLIENT_PORT + this.portOffset} (${e.code}). Is another copy of the relay running?`));
    this.recvSock.on('message', (msg, rinfo) => {
      if (rinfo.address === this.consoleIp) {
        try { this.onPacket(msg); } catch (e) { log(`[${this.tag()}] could not handle a packet: ${e.stack || e}`); }
      }
      else debug(`[${this.tag()}] ignored packet from ${rinfo.address}`);
    });
    await new Promise((resolve, reject) => {
      this.recvSock.once('error', reject);
      this.recvSock.bind(CLIENT_PORT + this.portOffset, this.localIp, resolve);
    });
    await new Promise((resolve) => this.sendSock.bind(0, this.localIp, resolve));
    // Only a connected socket is told when the console refuses the port (ECONNREFUSED).
    await new Promise((resolve) => this.sendSock.connect(SERVER_PORT + this.portOffset, this.consoleIp, (e) => {
      if (e) this.onSendError(e);
      else this.sendConnected = true;
      resolve();
    }));
  }

  // The game may move a player to another pair of ports once it knows them.
  async movePorts(offset) {
    if (offset === this.portOffset) return;
    log(`[${this.tag()}] moving to port offset ${offset}`);
    await sleep(50); // lets the confirmation leave through the old port
    if (this.state !== 'connected') return;
    this.portOffset = offset;
    for (const sock of [this.sendSock, this.recvSock]) { try { sock.close(); } catch { /* closed */ } }
    this.fragments.clear();
    try { await this.openSockets(); } catch (e) { this.fail(`Could not follow the game to its new port: ${e.message}`); }
  }

  tag() {
    return this.device?.name ? `${this.device.name}@${this.localIp}` : this.localIp;
  }

  tick() {
    if (this.state === 'closed') return;
    if (!this.accepted) this.raw(codec.joinRequest(this.deviceUid, this.token));
    else this.raw(codec.heartbeat(this.lastAck));
    if (this.state === 'connecting' && Date.now() - this.connectStartedAt > 12000) {
      this.fail(this.accepted ? 'The game answered but did not finish the join. Close the game completely on the TV, open it again, then try again.'
        : this.refused ? 'The PlayStation is reachable, but the game is not listening for phones. Open the game and wait on the screen that asks players to join.'
        : 'The game did not answer. On the TV, close the game completely, open it again and wait on the screen that asks players to join with their phones.' + (process.platform === 'darwin' ? ' Also make sure play.sh was started in the Apple Terminal app.' : ''));
      return;
    }
    if (this.state === 'connected' && Date.now() - this.lastPacketAt > SILENCE_MS) {
      this.fail('Lost the connection to the game. Check that it is still running on the TV, then join again.');
      return;
    }
    this.retryResources();
    for (const [id, entry] of this.fragments) if (Date.now() - entry.at > 15000) this.fragments.delete(id);
  }

  raw(buf) {
    if (this.state === 'closed') return;
    const done = (e) => { if (e) this.onSendError(e); };
    if (this.sendConnected) this.sendSock.send(buf, done);
    else this.sendSock.send(buf, SERVER_PORT + this.portOffset, this.consoleIp, done);
  }

  // macOS reports EHOSTUNREACH when the app that started the relay lacks the
  // Local Network permission, even though the console was found.
  onSendError(e) {
    if (this.state === 'closed' || this.state === 'failed') return;
    if (this.sendErrorCode !== e.code) log(`[${this.tag()}] could not send to the console: ${e.code}`);
    this.sendErrorCode = e.code;
    if (e.code === 'ECONNREFUSED') { this.refused = true; return; } // keep trying: the game may still be loading
    this.sendErrors = (this.sendErrors || 0) + 1;
    if (this.state !== 'connecting' || this.sendErrors < 6) return; // about two seconds of failures, not one glitch
    this.fail(process.platform === 'darwin' && ['EHOSTUNREACH', 'EPERM', 'EACCES'].includes(e.code)
      ? 'This Mac is blocking messages to the PlayStation. Run play.sh in the Apple Terminal app, or allow your terminal app in System Settings > Privacy & Security > Local Network.'
      : `This computer could not send to the console (${e.code}).`);
  }

  sendBody(body) {
    const id = ++this.counter;
    this.outbox.push({ id, packets: codec.chunk(body, id), missing: null });
    this.pump();
    return id;
  }

  pump() {
    if (this.inFlight || !this.outbox.length) return;
    this.inFlight = this.outbox.shift();
    this.inFlight.startedAt = Date.now();
    this.transmit(this.inFlight.packets);
  }

  transmit(packets) {
    packets.forEach((p) => this.raw(p));
    this.inFlight.sentAt = Date.now();
  }

  sendMessage(obj, fromPhone = false) {
    debug(`[${this.tag()}] > ${JSON.stringify(obj).slice(0, 600)}`);
    this.sendBody(codec.jsonBody(obj));
    if (!['RequestResourceMessage', 'AllResourcesReceivedMessage'].includes(obj.TypeString)) this.record({ dir: 'out', m: obj, auto: !fromPhone });
  }

  // The control JSON and the picture travel together in one batch, as in the original app.
  sendImage(jpeg, guid, imgType) {
    const fixed = ensureJfif(jpeg);
    if (fixed.length > 120000) { log(`[${this.tag()}] picture too large (${fixed.length} bytes), not sent`); return; }
    if (!this.images.has(guid) && this.images.size >= MAX_IMAGES) this.images.delete(this.images.keys().next().value);
    this.images.set(guid, fixed);
    const transferId = ++this.counter;
    const control = { TypeString: 'ClientImageResourceContentTransferMessage', TransferID: transferId, ImageGUID: guid, ImgType: imgType };
    this.sendBody(codec.imageBody(control, fixed, transferId));
    this.record({ dir: 'out', m: control });
    log(`[${this.tag()}] sent picture (type ${imgType}, ${fixed.length} bytes)`);
  }

  // Resends the parts the console still misses, until it confirms the whole message.
  retransmit() {
    const m = this.inFlight;
    if (!m || Date.now() - m.sentAt < 500) return;
    if (Date.now() - m.startedAt > STUCK_MS) {
      this.fail('The game stopped confirming messages. Join again.');
      return;
    }
    const parts = m.missing ? m.missing.map((i) => m.packets[i]).filter(Boolean) : m.packets;
    this.transmit(parts.length ? parts : m.packets);
  }

  onAck(id) {
    if (!this.inFlight || id !== this.inFlight.id) return;
    this.inFlight = null;
    this.pump();
  }

  sendAck(id, missing) {
    this.lastAck = codec.ack(id, missing);
    this.raw(this.lastAck);
  }

  onPacket(data) {
    this.lastPacketAt = Date.now();
    if (data.length >= 22 && data[0] === 0x79 && data[1] === 0x22 && this.seenIds.has(data.readInt32LE(2)) && data.readInt32LE(6) > 1) {
      this.sendAck(data.readInt32LE(2)); // a late piece of a message that already arrived whole
      return;
    }
    const decoded = codec.decodePacket(data, this.fragments);
    switch (decoded.kind) {
      case 'joinResponse':
        if (!this.accepted) log(`[${this.tag()}] the game accepted the connection`);
        this.accepted = true;
        return;
      case 'joinRefusal':
        if (this.state !== 'connecting') return;
        this.fail({
          1: 'The game is not accepting players right now. If a round has started, wait for the join screen.',
          2: 'The game is full.',
          3: 'An online game allows only one phone.',
        }[decoded.reason] || `The game refused the connection (reason ${decoded.reason}).`);
        return;
      case 'ack':
        this.onAck(decoded.id);
        return;
      case 'nack':
        if (this.inFlight?.id === decoded.id) this.inFlight.missing = decoded.missing;
        return;
      case 'fragment':
        this.sendAck(decoded.id, decoded.missing);
        return;
      case 'data':
        this.onData(decoded);
        return;
      case 'unknown':
        debug(`[${this.tag()}] unknown packet ${data.subarray(0, 48).toString('hex')} (${data.length} bytes)`);
        return;
      default:
        return;
    }
  }

  onData(decoded) {
    this.sendAck(decoded.id);
    if (decoded.error) log(`[${this.tag()}] message ${decoded.id}: ${decoded.error}`);
    const types = decoded.messages.map((m) => m?.TypeString);
    if (types.includes('InterfaceVersionMessage')) this.seenIds.clear();
    if (types.includes('InterfaceVersionMessage') || types.includes('SessionStateMessage')) this.accepted = true;
    if (this.seenIds.has(decoded.id)) return;
    this.seenIds.add(decoded.id);
    if (this.seenIds.size > 5000) this.seenIds = new Set([...this.seenIds].slice(-2000));

    for (const image of decoded.binaries) this.onImageData(image.transferId, Buffer.from(image.data));
    for (const original of decoded.messages) {
      debug(`[${this.tag()}] < ${JSON.stringify(original).slice(0, 1500)}`);
      const msg = normalise(original);
      if (!msg || typeof msg.TypeString !== 'string') continue;
      if (msg.TypeString === 'ImageResourceContentTransferMessage') {
        this.onImageControl(msg);
        continue;
      }
      this.handleProtocol(msg);
      this.record({ dir: 'in', m: msg });
    }
  }

  handleProtocol(msg) {
    switch (msg.TypeString) {
      case 'InterfaceVersionMessage':
        this.history = [];
        this.deviceInfoSent = false;
        if (msg.InterfaceVersion !== GAME_VERSION) log(`[${this.tag()}] unexpected game version ${msg.InterfaceVersion}, trying anyway`);
        this.setState('connected');
        log(`[${this.tag()}] joined That's You! (${msg.InterfaceVersion})`);
        break;
      case 'SessionStateMessage':
        if (this.state === 'connecting') this.setState('connected');
        this.sendMessage({ TypeString: 'ClientRequestPlayerIDMessage', UID: this.deviceUid });
        break;
      case 'AssignPlayerIDAndSlotMessage':
        this.playerId = msg.PlayerID;
        this.slotId = msg.SlotID;
        if (Number.isInteger(msg.UDPPortOffset) && msg.UDPPortOffset >= 0 && msg.UDPPortOffset < 1000) this.movePorts(msg.UDPPortOffset);
        this.toClient(this.statusMessage());
        break;
      case 'ResourceRequirementsMessage':
        this.onResourceRequirements(msg.Requirements || []);
        break;
      case 'DisconnectCommandMessage':
        log(`[${this.tag()}] the game asked this phone to leave (reason ${msg.Msg})`);
        break;
      default:
        if (this.opensProfile(msg) && !this.deviceInfoSent) this.sendDeviceInfo();
        break;
    }
  }

  // "Edit profile" can also arrive wrapped in a collection of commands.
  opensProfile(msg) {
    return !!msg && (msg.action === 31 || [msg.ActivityMessage, ...(msg.Messages || [])].some((m) => m?.action === 31));
  }

  sendDeviceInfo() {
    this.deviceInfoSent = true;
    this.sendMessage({
      TypeString: 'DeviceInfoMessage', Response: 10, DeviceSize: 2, DeviceOS: 1,
      DeviceModel: this.device?.model || 'Web phone', DeviceType: 'Handheld', DeviceUID: this.deviceUid,
      DeviceOperatingSystem: this.device?.os || 'Web',
    });
  }

  // The console lists images (player photos) the phone must hold. Request the
  // missing ones, re-request any that do not arrive, and confirm once with the full
  // list when everything is in.
  onResourceRequirements(requirements) {
    for (const r of requirements) if (r.Rqrmnt === 2 && this.receivedResources.delete(r.GUID)) this.images.delete(r.GUID);
    const missing = requirements.filter((r) => r.Rqrmnt === 1 && !this.images.has(r.GUID));
    this.pendingResources.clear();
    if (!missing.length) {
      this.pendingRequirements = null;
      this.sendMessage({ TypeString: 'AllResourcesReceivedMessage', Requirements: requirements });
      return;
    }
    this.pendingRequirements = requirements;
    for (const r of missing) {
      this.pendingResources.set(r.GUID, Date.now());
      this.sendMessage({ TypeString: 'RequestResourceMessage', ResourceGUID: r.GUID });
    }
  }

  retryResources() {
    const now = Date.now();
    if (this.inFlight || this.outbox.length || this.fragments.size) return; // still busy
    for (const [guid, at] of this.pendingResources) {
      if (now - at < 8000) continue;
      this.pendingResources.set(guid, now);
      debug(`[${this.tag()}] re-requesting image ${guid}`);
      this.sendMessage({ TypeString: 'RequestResourceMessage', ResourceGUID: guid });
    }
  }

  onImageControl(msg) {
    const jpeg = this.pendingImages.get(msg.TransferID);
    if (jpeg) {
      this.pendingImages.delete(msg.TransferID);
      this.imageComplete(msg.ImageGUID, jpeg);
    } else {
      this.pendingImageControls.set(msg.TransferID, msg.ImageGUID);
    }
  }

  onImageData(transferId, jpeg) {
    const guid = this.pendingImageControls.get(transferId);
    if (guid) {
      this.pendingImageControls.delete(transferId);
      this.imageComplete(guid, jpeg);
    } else {
      if (this.pendingImages.size >= 16) this.pendingImages.delete(this.pendingImages.keys().next().value);
      this.pendingImages.set(transferId, jpeg);
    }
  }

  imageComplete(guid, jpeg) {
    if (!this.images.has(guid) && this.images.size >= MAX_IMAGES) this.images.delete([...this.images.keys()].find((g) => this.receivedResources.has(g)) ?? this.images.keys().next().value);
    this.images.set(guid, jpeg);
    this.receivedResources.add(guid);
    this.pendingResources.delete(guid);
    this.toClient({ op: 'image', guid, data: jpeg.toString('base64') });
    if (this.pendingRequirements && this.pendingResources.size === 0) {
      const requirements = this.pendingRequirements;
      this.pendingRequirements = null;
      this.sendMessage({ TypeString: 'AllResourcesReceivedMessage', Requirements: requirements });
    }
  }

  record(entry) {
    const item = { ...entry, t: Date.now(), seq: ++this.seq };
    this.history.push(item);
    if (this.history.length > HISTORY_LIMIT) this.history.splice(0, this.history.length - HISTORY_LIMIT);
    if (entry.dir === 'in' || entry.auto) this.toClient({ op: 'msg', dir: entry.dir, m: entry.m, age: 0, seq: item.seq });
  }

  setState(state, error = null) {
    this.state = state;
    this.error = error;
    this.toClient(this.statusMessage());
  }

  statusMessage() {
    return {
      op: 'status', state: this.state, error: this.error,
      consoleIp: this.consoleIp, localIp: this.localIp, playerId: this.playerId, slotId: this.slotId, sid: this.sid,
    };
  }

  attach(client) {
    if (this.client && this.client !== client) this.client.close(4000, 'replaced');
    this.client = client;
    this.lastClientAt = Date.now();
    const now = Date.now();
    client.sendJson({ ...this.statusMessage(), replay: true });
    client.sendJson({ op: 'replayStart', count: this.history.length });
    for (const [guid, jpeg] of this.images) client.sendJson({ op: 'image', guid, data: jpeg.toString('base64') });
    for (const h of this.history) client.sendJson({ op: 'msg', dir: h.dir, m: h.m, age: now - h.t, seq: h.seq, replay: true });
    client.sendJson({ op: 'replayEnd' });
  }

  detach(client) {
    if (this.client === client) {
      this.client = null;
      this.lastClientAt = Date.now();
    }
  }

  toClient(obj) {
    if (this.client) this.client.sendJson(obj);
  }

  fail(error) {
    log(`[${this.tag()}] ${error}`);
    this.setState('failed', error);
    this.close();
  }

  close() {
    if (this.done) return;
    this.done = true;
    if (this.state !== 'failed') this.state = 'closed';
    clearInterval(this.timer);
    clearInterval(this.retransmitTimer);
    try { this.sendSock?.close(); } catch { /* closed */ }
    try { this.recvSock?.close(); } catch { /* closed */ }
    pool.release(this.localIp);
    if (sessions.get(this.deviceUid) === this) sessions.delete(this.deviceUid);
  }
}

const sessions = new Map(); // deviceUid -> ConsoleSession
const leavingNow = new Map(); // deviceUid -> promise that ends when the old session is closed

setInterval(() => {
  for (const s of sessions.values()) {
    if (!s.client && Date.now() - s.lastClientAt > SESSION_IDLE_MS) {
      log(`[${s.tag()}] phone gone for 30 minutes, leaving the game`);
      s.close();
    }
  }
}, 60000);

// ================================================================ WebSocket server

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WsClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    this.lastPong = Date.now();
    this.onMessage = () => {};
    this.onClose = () => {};
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastPong > 45000) return this.close(1001, 'timeout');
      this.frame(0x9, Buffer.alloc(0));
    }, 15000);
  }

  onData(chunk) {
    if (this.closed) return this.socket.destroy();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      let len = b1 & 0x7f;
      let pos = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        pos = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        pos = 10;
      }
      if (len > MAX_WS_BYTES) return this.close(1009, 'too big');
      const masked = (b1 & 0x80) !== 0;
      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < pos + maskLen + len) return;
      const mask = masked ? this.buffer.subarray(pos, pos + 4) : null;
      const payload = Buffer.from(this.buffer.subarray(pos + maskLen, pos + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = this.buffer.subarray(pos + maskLen + len);
      this.onFrame(b0 & 0x80, b0 & 0x0f, payload);
    }
  }

  onFrame(fin, opcode, payload) {
    if (opcode === 0x8) return this.close(1000, '');
    if (opcode === 0x9) return this.frame(0xa, payload);
    if (opcode === 0xa) { this.lastPong = Date.now(); return; }
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      this.fragments.push(payload);
      this.fragmentBytes = (this.fragmentBytes || 0) + payload.length;
      if (this.fragmentBytes > MAX_WS_BYTES || this.fragments.length > 4096) return this.close(1009, 'too big');
      if (!fin) return;
      const whole = Buffer.concat(this.fragments);
      this.fragments = [];
      this.fragmentBytes = 0;
      this.lastPong = Date.now();
      let parsed;
      try {
        parsed = JSON.parse(whole.toString('utf8'));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      Promise.resolve(this.onMessage(parsed)).catch((e) => log(`Error handling phone message: ${e.stack || e}`));
    }
  }

  frame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  sendJson(obj) {
    this.frame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.frame(0x8, body);
    this.socket.end();
    this.finish();
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
    this.onClose();
  }
}

function handlePhone(client, remote) {
  let deviceUid = null;
  let session = null;

  client.onClose = () => {
    if (session) session.detach(client);
    debug(`phone ${remote} disconnected`);
  };

  client.onMessage = async (msg) => {
    client.lastMsgAt = Date.now();
    switch (msg.op) {
      case 'hello': {
        // A tab left open from Knowledge is Power reconnects here by itself, but it is the wrong page.
        if (msg.page !== 'thats-you') {
          log('A phone still has the old Knowledge is Power page open: reload the page on that phone.');
          client.sendJson({ op: 'welcome', relayVersion: RELAY_VERSION, consoles: [], multiPlayer: false, playersConnected: 0, maxPlayers: 0, shareUrl: null });
          client.sendJson({ op: 'status', state: 'failed', error: "This is the old Knowledge is Power page. Reload it to play That's You!" });
          return;
        }
        deviceUid = String(msg.deviceUid || '').replace(/[^a-f0-9]/gi, '').slice(0, 64) || crypto.randomBytes(16).toString('hex');
        const device = { name: String(msg.name || '').replace(/[\r\n]/g, ' ').slice(0, 24), model: String(msg.model || 'Web phone').slice(0, 60), os: String(msg.os || 'Web').slice(0, 80) };
        client.device = device;
        if (knownConsoles.length === 0) await refreshConsoles();
        client.sendJson({
          op: 'welcome', relayVersion: RELAY_VERSION, consoles: knownConsoles,
          multiPlayer: pool.multiEnabled, playersConnected: sessions.size, maxPlayers: pool.size,
          shareUrl: shareUrl(),
        });
        session = sessions.get(deviceUid) || null;
        if (session) {
          session.device = { ...session.device, ...device };
          session.attach(client);
        }
        break;
      }
      case 'discover': {
        await refreshConsoles();
        client.sendJson({ op: 'consoles', consoles: knownConsoles });
        break;
      }
      case 'connect': {
        if (!deviceUid) {
          client.sendJson({ op: 'status', state: 'failed', error: "This is the old Knowledge is Power page. Reload it to play That's You!" });
          return;
        }
        await leavingNow.get(deviceUid);
        if (session && session.state !== 'failed' && session.state !== 'closed') {
          session.attach(client);
          return;
        }
        if (sessions.has(deviceUid)) {
          session = sessions.get(deviceUid);
          session.attach(client);
          return;
        }
        const consoleIp = msg.consoleIp || knownConsoles.find((c) => c.awake)?.ip || knownConsoles[0]?.ip;
        if (!consoleIp) {
          client.sendJson({ op: 'status', state: 'failed', error: 'No PlayStation found on this network. Turn the console on and open the game.' });
          return;
        }
        if (!net.isIPv4(consoleIp)) {
          client.sendJson({ op: 'status', state: 'failed', error: 'That is not a valid console address.' });
          return;
        }
        client.sendJson({ op: 'status', state: 'connecting', consoleIp });
        let localIp;
        try {
          localIp = pool.acquire(deviceUid, consoleIp);
        } catch (e) {
          client.sendJson({ op: 'status', state: 'failed', error: e.message });
          return;
        }
        session = new ConsoleSession({ deviceUid, consoleIp, localIp, device: client.device });
        sessions.set(deviceUid, session);
        session.client = client;
        try {
          await session.start();
        } catch (e) {
          session.fail(`Could not open the game connection: ${e.message}`);
        }
        break;
      }
      case 'send': {
        if (!session || session.state !== 'connected') return;
        if (!msg.m || typeof msg.m.TypeString !== 'string') return;
        session.sendMessage(msg.m, true);
        break;
      }
      case 'image': {
        if (!session || session.state !== 'connected') return;
        const jpeg = Buffer.from(String(msg.data || ''), 'base64');
        if (jpeg.length < 100) return;
        session.sendImage(jpeg, String(msg.guid).slice(0, 64), Number(msg.imgType) || 2);
        break;
      }
      case 'leave': {
        if (session) {
          log(`[${session.tag()}] left the game`);
          const leaving = session;
          leaving.client = null;
          session = null;
          if (sessions.get(deviceUid) === leaving) sessions.delete(deviceUid);
          if (leaving.state === 'connected') {
            leaving.outbox = [];
            leaving.inFlight = null;
            leaving.sendMessage({ TypeString: 'ClientDisconnectMessage' });
            const closing = sleep(400).then(() => { leaving.close(); leavingNow.delete(deviceUid); });
            leavingNow.set(deviceUid, closing);
          } else leaving.close();
        }
        client.sendJson({ op: 'status', state: 'idle' });
        break;
      }
      case 'ping':
        client.sendJson({ op: 'pong', t: msg.t });
        break;
      default:
        break;
    }
  };
}

// ================================================================ HTTP server

function shareUrl() {
  const ip = pool.iface?.address || preferredLanAddress();
  return ip ? `http://${ip}:${httpPort}/` : null;
}

function preferredLanAddress() {
  const consoleIp = knownConsoles[0]?.ip;
  const all = localIPv4s().filter((a) => !pool.extra.includes(a.address));
  const onConsoleNet = consoleIp && all.find((a) => sameSubnet(a.address, consoleIp, a.netmask));
  if (onConsoleNet) return onConsoleNet.address;
  const privateLan = all.find((a) => /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(a.address) && !/^172\.(1[6-9]|2\d|3[01])\./.test(a.address));
  return (privateLan || all[0])?.address || null;
}

const MANIFEST = JSON.stringify({
  name: "That's You! controller",
  short_name: "That's You",
  start_url: './',
  scope: './',
  display: 'standalone',
  orientation: 'portrait',
  background_color: '#2a1257',
  theme_color: '#2a1257',
});

function loadPage() {
  if (!EMBEDDED) throw new Error('Run dist/thats-you.mjs, not the source file.');
  return { html: EMBEDDED.html, icon: Buffer.from(EMBEDDED.icon || '', 'base64') };
}

// The page may only load what is inside it and only talk back to this relay.
function securityHeaders(host) {
  return {
    'Content-Security-Policy': `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; manifest-src 'self'; connect-src ws://${host}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

// Only answer requests addressed to this computer by IP, which stops web pages
// elsewhere from reaching the relay through a phone's or laptop's browser.
function validHost(req) {
  const host = String(req.headers.host || '');
  const m = host.match(/^(\d+\.\d+\.\d+\.\d+)(?::\d+)?$/);
  return m && net.isIPv4(m[1]) ? host : null;
}

function pathOf(req) {
  return String(req.url || '/').split('?')[0];
}

let httpPort = args.port;
let phones = 0;

function startHttp() {
  const page = loadPage();
  const server = http.createServer((req, res) => {
    const host = validHost(req);
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...(host ? securityHeaders(host) : {}), ...extra });
      res.end(body);
    };
    if (!host) return send(400, 'text/plain', 'bad host');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'not allowed');
    switch (pathOf(req)) {
      case '/':
      case '/index.html':
        return send(200, 'text/html; charset=utf-8', page.html);
      case '/manifest.webmanifest':
        return send(200, 'application/manifest+json', MANIFEST);
      case '/icon.png':
      case '/apple-touch-icon.png':
      case '/apple-touch-icon-precomposed.png':
      case '/favicon.ico':
        return page.icon.length ? send(200, 'image/png', page.icon) : send(404, 'text/plain', 'not found');
      case '/join': {
        // Same address the page was opened with, unless that only works on this computer.
        const url = host.startsWith('127.') ? shareUrl() : `http://${host}/`;
        return url ? send(200, 'text/html; charset=utf-8', joinPage("That's You!", url)) : send(503, 'text/plain', 'no network');
      }
      case '/health':
        return send(200, 'application/json', JSON.stringify({ ok: true, app: 'playlink-phones', version: RELAY_VERSION, players: sessions.size }));
      default:
        return send(404, 'text/plain', 'not found');
    }
  });
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    const host = validHost(req);
    if (!host || pathOf(req) !== '/ws' || req.headers.origin !== `http://${host}` || phones >= MAX_PHONES) return socket.destroy();
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    phones++;
    socket.once('close', () => { phones--; });
    const remote = socket.remoteAddress?.replace('::ffff:', '');
    debug(`phone ${remote} connected`);
    handlePhone(new WsClient(socket), remote);
  });
  return new Promise((resolve) => {
    const tryListen = (port, attemptsLeft) => {
      server.once('error', (e) => {
        if (e.code === 'EADDRINUSE' && attemptsLeft > 0) return tryListen(port + 1, attemptsLeft - 1);
        log(`Could not start the web server: ${e.message}`);
        process.exit(1);
      });
      server.listen(port, '0.0.0.0', () => {
        httpPort = port;
        resolve(server);
      });
    };
    tryListen(httpPort, 10);
  });
}

// ================================================================ startup

function installExitHandlers() {
  let exiting = false;
  const cleanup = () => {
    if (exiting) return;
    exiting = true;
    for (const s of sessions.values()) {
      try { s.close(); } catch { /* closing */ }
    }
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      log('Stopping.');
      cleanup();
      process.exit(0);
    });
  }
  process.on('uncaughtException', (e) => {
    log(`Unexpected error: ${e.stack || e}`);
  });
}

async function main() {
  console.log('');
  console.log('  That\'s You! relay ' + RELAY_VERSION);
  console.log('  ------------------------------');

  installExitHandlers();
  await startHttp();

  log('Looking for the PlayStation...');
  await refreshConsoles();
  if (knownConsoles.length) {
    for (const c of knownConsoles) log(`  found ${c.name} (${c.type}) at ${c.ip}${c.awake ? '' : ' (in rest mode)'}`);
  } else {
    log('  none found yet. Turn on the console and open the game; phones can search again from the page.');
  }

  const url = shareUrl();
  console.log('');
  log(pool.multiEnabled
    ? `Ready for up to ${pool.size} phones.`
    : 'Ready for ONE phone (start with play.sh to allow more).');
  console.log('');
  if (url) {
    console.log(`  QR code for the phones:   ${url}join   (open it on this computer)`);
    console.log(`  Or type this on a phone:  ${url}`);
  } else console.log('  No network found. Connect this computer to your Wi-Fi and start again.');
  console.log('');
  log('Keep this window open while you play. Press Ctrl+C to stop.');

  setInterval(() => {
    if (!sessions.size) refreshConsoles().catch(() => {});
  }, 30000);
}

main().catch((e) => {
  log(`Relay failed to start: ${e.stack || e}`);
  process.exit(1);
});
