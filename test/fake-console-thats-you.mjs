// A pretend PS4 for testing without a console: node test/fake-console-thats-you.mjs <this computer's IP>
// Then: node dist/thats-you.mjs --console <same IP> --verbose
import dgram from 'node:dgram';
import fs from 'node:fs';
import crypto from 'node:crypto';
const src = fs.readFileSync(new URL('../src/shared/codec.js', import.meta.url), 'utf8');
const codec = new Function('Buffer', `${src}; return codec;`)(Buffer);
const ip = process.argv[2];
const BASE = Number(process.env.BASE || 9060); // phone port; the console port is BASE + 6
const sock = dgram.createSocket('udp4');
const frags = new Map();
const seen = new Set();
const got = [];
let peer = null; let id = 0; let queue = []; let flight = null; let waiters = [];
const LOSS = Number(process.env.LOSS || 0);
const send = (b) => { if (Math.random() >= LOSS) (moved ? alt.send(b, BASE + OFFSET, peer) : sock.send(b, BASE, peer)); };
const pump = () => { if (!flight && queue.length) { flight = queue.shift(); flight.p.forEach(send); } };
setInterval(() => { if (flight) flight.p.forEach(send); }, 500);
const body = (b) => { queue.push({ id: ++id, p: codec.chunk(b, id) }); pump(); };
const msg = (o) => { console.log('->', JSON.stringify(o).slice(0, 150)); body(codec.jsonBody(o)); };
const NAMES = { 31: 'EditProfile', 3: 'AnswerQuestion', 5: 'HoldingScreen', 16: 'SendAnswer' }; // some as words, some as numbers
const cmd = (type, action, extra = {}) => msg({ TypeString: type, action: NAMES[action] || action, time: 0, ...extra });
function wait(what, test, ms = 60000) {
  return new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error(`timed out waiting for ${what}`)), ms);
    const w = { test, ok: (m) => { clearTimeout(t); console.log('OK', what); ok(m); } };
    const i = got.findIndex(test);
    if (i >= 0) w.ok(got.splice(i, 1)[0]); else waiters.push(w);
  });
}
const type = (t) => (m) => m.TypeString === t;
const pic = (n) => (m) => m.TypeString === 'ClientImageResourceContentTransferMessage' && m.ImgType === n;
function received(m) {
  console.log('<-', JSON.stringify(m).slice(0, 220));
  const i = waiters.findIndex((w) => w.test(m));
  if (i >= 0) waiters.splice(i, 1)[0].ok(m); else got.push(m);
}
const OFFSET = Number(process.env.OFFSET || 0); // the game may move a player to other ports
let started = false;
const alt = OFFSET ? dgram.createSocket('udp4') : null;
let moved = false;
function onDatagram(d, r) {
  if (Math.random() < LOSS) return;
  peer = r.address;
  const p = codec.decodePacket(d, frags);
  if (p.kind === 'joinRequest') { send(codec.joinResponse(p.token)); if (!started) { started = true; script().catch((e) => { console.log('FAILED', e.message, got); process.exit(1); }); } return; }
  if (p.kind === 'ack' && flight?.id === p.id) { flight = null; pump(); return; }
  if (p.kind === 'fragment') return void send(codec.ack(p.id, p.missing));
  if (p.kind !== 'data') return;
  send(codec.ack(p.id));
  if (seen.has(p.id)) return; seen.add(p.id);
  if (p.error) console.log('BAD MESSAGE', p.error);
  for (const m of p.messages) {
    if (m.TypeString === 'ClientImageResourceContentTransferMessage') {
      const b = p.binaries.find((x) => x.transferId === m.TransferID)?.data;
      if (!b || b.readUInt32BE(0) !== 0xffd8ffe0 || b.length > 63488) throw new Error(`bad picture ${b?.length}`);
      m.bytes = b.length; images.set(m.ImageGUID, Buffer.from(b));
    }
    received(m);
  }
}
sock.on('message', onDatagram);
if (alt) alt.on('message', (d, r) => { moved = true; onDatagram(d, r); }).bind(BASE + 6 + OFFSET, ip);
const images = new Map();
async function script() {
  msg({ TypeString: 'InterfaceVersionMessage', InterfaceVersion: '2016-07-12-1645' });
  msg({ TypeString: 'SessionStateMessage', SessionID: 77 });
  await wait('player id request', type('ClientRequestPlayerIDMessage'));
  msg({ TypeString: 'AssignPlayerIDAndSlotMessage', PlayerID: 1, SlotID: 0, UDPPortOffset: OFFSET, DisplayName: '', PSNID: '' });
  msg({ TypeString: 'PlayerJoinedMessage', CurrentPlayerID: 1, OldPlayerID: -1, SlotID: 0 });
  cmd('ClientQuizCommandMessage', 31);
  await wait('device info', type('DeviceInfoMessage'));
  const portrait = await wait('portrait', pic(2));
  const prof = await wait('profile', type('ClientPlayerProfileMessage'));
  msg({ TypeString: 'PlayerNameQuizStateMessage', PlayerID: 1, PlayerName: prof.playerName });
  cmd('ClientQuizCommandMessage', 14);
  await wait('start pressed', type('StartGameButtonPressedResponseMessage'));
  cmd('ClientHoldingScreenCommandMessage', 5, { HoldingScreenText: '', HoldingScreenType: 4, OtherPlayerIndex: -1, ShowPortraitPhotoControls: false });
  const canvas = crypto.randomUUID();
  const req = [{ GUID: canvas, Rqrmnt: 1 }, { GUID: portrait.ImageGUID, Rqrmnt: 1 }];
  msg({ TypeString: 'ResourceRequirementsMessage', Requirements: req });
  await wait('picture request', (m) => m.TypeString === 'RequestResourceMessage' && m.ResourceGUID === canvas);
  body(codec.imageBody({ TypeString: 'ImageResourceContentTransferMessage', TransferID: 500, ImageGUID: canvas, Acknowledge: false }, images.get(portrait.ImageGUID), 500));
  await wait('all pictures received', type('AllResourcesReceivedMessage'));
  cmd('ClientAnswerCommandMessage', 3, { roundID: 2, questionBarText: 'Who would survive a zombie attack?', jokersEnabled: true, ImageGUIDs: [portrait.ImageGUID, canvas] });
  await new Promise((r) => setTimeout(r, 4000));
  cmd('ClientQuizCommandMessage', 16);
  await wait('answer', type('AnswerIndexResponseMessage'));
  cmd('ClientQuizCommandMessage', 4);
  await wait('continue', type('ContinuePressedResponseMessage'));
  msg({ TypeString: 'ClientActivityCommandMessage', action: 'ActivityMessage', time: 0,
    ActivityMessage: JSON.stringify({ TypeString: 'ClientTextEntryCommandMessage', action: 'TextEntry', time: 0, TitleText: 'Describe Bob in one word' }),
    PostActivityMessage: JSON.stringify({ TypeString: 'ClientHoldingScreenCommandMessage', action: 'HoldingScreen', HoldingScreenType: 'LOOK_AT_TV', HoldingScreenText: '', OtherPlayerIndex: 0 }) });
  await new Promise((r) => setTimeout(r, 4000));
  cmd('ClientQuizCommandMessage', 18);
  await wait('text', type('TextAnswerReponseMessage'));
  cmd('ClientStartDrawingCommandMessage', 7, { CanvasGUID: canvas });
  await new Promise((r) => setTimeout(r, 5000));
  cmd('ClientQuizCommandMessage', 19);
  await wait('drawing', pic(1));
  cmd('ClientMimicThisCommandMessage', 23, { MimicPictureGUID: canvas });
  await new Promise((r) => setTimeout(r, 3000));
  cmd('ClientQuizCommandMessage', 24);
  await wait('mimic photo', pic(4));
  cmd('ClientTopDrawerTakePhotoCommandMessage', 12, { CommandText: 'Photograph someone as a pirate', PlayerName: 'BOB' });
  await wait('photo taken', type('TopDrawerPhotoTakenResponseMessage'));
  await wait('photo to draw on', pic(3));
  await wait('photo confirmed', type('UsePicPressedResponseMessage'));
  cmd('ClientQuickDrawTakePhotoCommandMessage', 25, { CommandText: 'Take a selfie looking smug' });
  await wait('quick draw photo', pic(5));
  msg({ TypeString: 'QuestionDataMessage', RoundType: 8, QuestionText: 'WHAT WOULD {0} MAKE?' });
  cmd('ClientStartDrawingCommandMessage', 7, { CanvasGUID: canvas });
  await new Promise((r) => setTimeout(r, 3000));
  cmd('ClientQuizCommandMessage', 19);
  await wait('drawing for a question about someone', pic(1));
  cmd('ClientQuickDrawHoldingScreenCommandMessage', 5, { HoldingScreenText: '***NOTSETHOLDINGSCREENTEXT', HoldingScreenType: 5, OtherPlayerIndex: -1, ShowPortraitPhotoControls: false,
    ImageGUID: canvas, Heading: '{0} AS A PIRATE', Description: 'Draw {0} as a pirate.', NumberOfDrawingsRemaining: 5, PlayerName: 'A$&B' });
  await new Promise((r) => setTimeout(r, 3000));
  cmd('ClientQuizCommandMessage', 27);
  await new Promise((r) => setTimeout(r, 3000));
  cmd('ClientQuizCommandMessage', 28);
  await wait('quick draw drawing', pic(1));
  cmd('ClientEndOfGameMessage', 15);
  console.log('DONE all steps passed');
  setTimeout(() => process.exit(0), 1000);
}
sock.bind(BASE + 6, ip, () => console.log('fake console on', ip));
