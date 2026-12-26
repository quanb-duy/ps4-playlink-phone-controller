// Game state: follows the console's commands and decides what is sent and when.
const App = (() => {
  const KICKED = {
    2: 'Could not join because the game is full.',
    3: 'Lost connection to the PS4. Please check your Wi-Fi and try again.',
    5: 'This controller does not match the version of the game on the PS4.',
    6: 'Only one player can be connected to an online game.',
    7: 'Could not join because the game has already started.',
  };
  // What the player owes the console for each kind of command.
  const REPLY = { 3: 'answer', 4: 'continue', 7: 'draw', 8: 'text', 12: 'canvas', 14: 'start', 23: 'mimic', 25: 'quickphoto', 27: 'draw', 31: 'profile' };
  const OUT = {
    AnswerIndexResponseMessage: 'answer', JokerConsumedResponseMessage: 'joker', TextAnswerReponseMessage: 'text',
    StartGameButtonPressedResponseMessage: 'start', ContinuePressedResponseMessage: 'continue',
    UsePicPressedResponseMessage: 'canvas', ClientPlayerProfileMessage: 'profile',
  };
  const OUT_IMAGE = { 1: 'draw', 4: 'mimic', 5: 'quickphoto' };

  // Unset texts arrive as placeholders such as "***NOTSETTEXTENTRYTITLE".
  const clean = (s) => (typeof s === 'string' && !/^[*-]{3,}NOT_?SET/i.test(s) ? s.trim() : '');

  // Quick Draw texts have {0} where the drawn player's name belongs. The console sends that
  // name along. For question texts it never says who is meant, only the TV shows it.
  const fillName = (s, name) => clean(s).split('{0}').join(clean(name) || '👤');

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode or full */ } },
  };

  function deviceUid() {
    let id = store.get('ty.uid');
    if (!/^[0-9a-f]{32}$/.test(id || '')) {
      id = Media.guid().replace(/-/g, '');
      store.set('ty.uid', id);
    }
    return id;
  }

  function loadProfile() {
    let p = {};
    try { p = JSON.parse(store.get('ty.profile')) || {}; } catch { /* start empty */ }
    return { name: String(p.name || '').slice(0, 10), card: p.card || '', photo: p.photo || null, photoGuid: p.photoGuid || null };
  }

  const freshGame = () => ({
    cmd: null, owed: null, me: null, names: {}, slots: {}, answers: {}, options: {}, question: null, jokers: 0,
    paused: false, profileSent: false, rejoined: false, kick: null, quick: null,
  });

  const S = {
    net: 'connecting', status: { state: 'starting' }, consoles: [], shareUrl: null, searching: false,
    ready: false, replaying: false, g: freshGame(), images: new Map(), recent: [],
    profile: loadProfile(), submitted: false, popup: null, confirmLeave: false, log: [], debug: false,
  };
  const uid = deviceUid();
  let autoJoin = true;
  let lastIp = null;
  let attachTimer = 0;
  let localKey = 0;

  const render = () => Screens.render(S);
  const saveProfile = () => store.set('ty.profile', JSON.stringify(S.profile));

  // ---------------------------------------------------------------- sending

  function transmit(item) {
    if (item.img) S.images.set(item.img.guid, item.img.data); // also shown on this player's own cards
    return item.img ? Net.image(item.img.guid, item.img.type, item.img.data) : Net.game(item.m);
  }

  // Each reply is made once per command. What is lost with the link is repeated after
  // the replay, if the relay's history shows that it never got there.
  function deliver(c, kind, items) {
    c.sent[kind] = true;
    for (const item of items) {
      c.outbox.push({ kind, ...item });
      if (S.ready) transmit(item);
    }
  }

  // usesFX only counts towards a trophy. It stays false, the only value tried on a real console.
  const trophy = (guid) => ({ m: { TypeString: 'TrophyPhotoFXInfoMessage', ImageGUID: guid, usesFX: false } });

  function reply(c, kind) {
    if (!c || c.sent[kind]) return;
    switch (kind) {
      case 'answer':
        deliver(c, kind, [{ m: { TypeString: 'AnswerIndexResponseMessage', AnswerIndex: c.sel == null ? -1 : c.sel } }]);
        break;
      case 'joker': {
        if (!c.m.jokersEnabled) return;
        const used = c.joker && S.g.jokers > 0;
        deliver(c, kind, [{ m: { TypeString: 'JokerConsumedResponseMessage', Response: 2, jokerConsumed: used } }]);
        if (used) S.g.jokers--;
        break;
      }
      case 'text': {
        // Like the original, break up words too long for the TV.
        const text = c.text.trim().replace(/\S{18,}/g, (w) => w.match(/.{1,17}/gu).join(' '));
        deliver(c, kind, [{ m: { TypeString: 'TextAnswerReponseMessage', Response: 5, Text: text } }]);
        break;
      }
      case 'start':
        deliver(c, kind, [{ m: { TypeString: 'StartGameButtonPressedResponseMessage', Response: 9 } }]);
        break;
      case 'continue':
        deliver(c, kind, [{ m: { TypeString: 'ContinuePressedResponseMessage', Response: 3 } }]);
        break;
      case 'draw': {
        const r = c.widget && c.widget.export();
        if (r) sendDrawing(c, r.data, r.colours);
        else {
          c.sent.draw = true;
          plainDrawing(background(c)).then((data) => sendDrawing(c, data, 0));
        }
        break;
      }
      case 'mimic': {
        const shot = c.widget && c.widget.current();
        if (shot) sendMimic(c, shot);
        else {
          c.sent.mimic = true;
          ownPhoto().then((data) => sendMimic(c, data));
        }
        break;
      }
      default:
        break;
    }
  }

  function sendDrawing(c, data, colours) {
    deliver(c, 'draw', [
      { img: { guid: Media.guid(), type: 1, data } },
      { m: { TypeString: 'TrophyDrawingColouringInfoMessage', ImageGUID: '', ColoursUsed: colours || 0, ColoursAvailable: 32767 } },
    ]);
  }

  function sendMimic(c, data) {
    const guid = Media.guid();
    deliver(c, 'mimic', [{ img: { guid, type: 4, data } }, trophy(guid)]);
  }

  // The untouched background at drawing size, for a player who drew nothing.
  function plainDrawing(b64) {
    return new Promise((resolve) => {
      const canvas = document.createElement('canvas');
      canvas.width = 384;
      canvas.height = 512;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 384, 512);
      const finish = () => resolve(canvas.toDataURL('image/jpeg', 0.6).split(',')[1]);
      if (!b64) return finish();
      const img = new Image();
      img.onload = () => {
        const s = Math.max(384 / img.width, 512 / img.height);
        ctx.drawImage(img, (384 - img.width * s) / 2, (512 - img.height * s) / 2, img.width * s, img.height * s);
        finish();
      };
      img.onerror = finish;
      img.src = 'data:image/jpeg;base64,' + b64;
    });
  }

  const ownPhoto = () => Promise.resolve(S.profile.photo || Media.placeholder(S.profile.name || 'Player', uid));

  function background(c) {
    return S.images.get(c.action === 27 ? c.quick && c.quick.ImageGUID : c.m.CanvasGUID) || null;
  }

  function sendProfile(c) {
    if (c.sent.profile) return;
    c.sent.profile = true;
    S.submitted = false;
    const p = { ...S.profile };
    ownPhoto().then((data) => {
      if (!S.recent.includes(c)) return; // left the game meanwhile
      const image = () => ({ img: { guid: p.photoGuid, type: 2, data } });
      const profile = {
        TypeString: 'ClientPlayerProfileMessage', isGuest: 0, playerName: p.name, uppercasePlayerName: p.name.toUpperCase(),
        deviceCultureName: 'en-GB', playerCardId: p.card,
        ugcInfo: { scenarioInt: 0, scenario: 0, challengeID: '', creationID: '', set: false },
      };
      S.g.profileSent = true;
      deliver(c, 'profile', [image(), trophy(p.photoGuid), { m: profile }, image(), trophy(p.photoGuid)]);
      render();
    });
  }

  // ---------------------------------------------------------------- receiving

  function setCmd(action, m, key) {
    const g = S.g;
    // A reply is only still wanted while the console waits on a holding screen.
    if (S.replaying && g.owed && ![4, 5].includes(action)) g.owed = null;
    g.cmd = { key, action, m, sent: {}, outbox: [], sel: null, joker: false, text: '', quick: g.quick, widget: null };
    if (!S.replaying) remember(g.cmd);
  }

  function remember(c) {
    S.recent.push(c);
    if (S.recent.length > 6) S.recent.shift();
  }

  // The console wants the reply now. During a replay this is only noted.
  function force(kind, actions) {
    const c = S.g.cmd;
    if (!c || !actions.includes(c.action) || c.sent[kind]) return;
    if (!S.replaying) {
      reply(c, kind);
      return;
    }
    if (!S.g.owed || S.g.owed.c !== c) S.g.owed = { c, kinds: [] };
    S.g.owed.kinds.push(kind);
  }

  function clearOptions() {
    S.g.answers = {};
    S.g.options = {};
    S.g.question = null;
  }

  const LOOK = { HoldingScreenType: 4 };

  function command(m, key) {
    const g = S.g;
    switch (m.action) {
      case 1:
        force('answer', [3]);
        force('joker', [3]);
        setCmd(5, LOOK, key);
        break;
      case 2:
        if (m.CurNumJokers >= 0) g.jokers = m.CurNumJokers;
        setCmd(2, m, key);
        break;
      case 4:
        force('answer', [3]);
        force('joker', [3]);
        clearOptions();
        setCmd(4, m, key);
        break;
      case 5:
        if (!m.HoldingScreenType) break;
        if (m.HoldingScreenType === 1 || m.HoldingScreenType === 7) force('draw', [7, 27]);
        if (m.ImageGUID != null || m.Description != null) g.quick = m;
        setCmd(5, m, key);
        break;
      case 8: case 15:
        clearOptions();
        setCmd(m.action, m, key);
        break;
      case 3: case 7: case 12: case 14: case 23: case 25: case 27:
        setCmd(m.action, m, key);
        break;
      case 16: force('answer', [3]); break;
      case 17:
        if (g.cmd && g.cmd.action === 3) {
          force('joker', [3]);
          setCmd(5, LOOK, key);
        }
        break;
      case 18: force('text', [8]); break;
      case 19: case 28: force('draw', [7, 27]); break;
      case 24: force('mimic', [23]); break;
      case 21: (m.Messages || []).forEach((x, i) => { if (x) command(x, `${key}/${i}`); }); break;
      case 22: if (m.ActivityMessage) command(m.ActivityMessage, key); break;
      case 29: g.paused = true; break;
      case 30: g.paused = false; break;
      case 31:
        if (g.cmd && g.cmd.action === 31 && !g.cmd.sent.profile) break; // already editing
        setCmd(31, m, key);
        if (!S.replaying && S.submitted) sendProfile(g.cmd);
        break;
      default: // 9, 11 and 20 need nothing from this phone
        console.log('ignored command', m.action);
    }
  }

  function receive(m, key) {
    const g = S.g;
    if (m.action != null) return command(m, key);
    switch (m.TypeString) {
      case 'PlayerJoinedMessage':
        if (m.OldPlayerID > 0 && m.OldPlayerID !== m.CurrentPlayerID) {
          if (g.names[m.OldPlayerID]) g.names[m.CurrentPlayerID] = g.names[m.OldPlayerID];
          delete g.names[m.OldPlayerID];
          delete g.slots[m.OldPlayerID];
        }
        g.slots[m.CurrentPlayerID] = m.SlotID;
        break;
      case 'PlayerLeftMessage':
        delete g.slots[m.PlayerID];
        delete g.names[m.PlayerID];
        break;
      case 'AssignPlayerIDAndSlotMessage':
        g.me = m.PlayerID;
        g.slots[m.PlayerID] = m.SlotID;
        break;
      case 'PlayerNameQuizStateMessage': g.names[m.PlayerID] = clean(m.PlayerName); break;
      case 'SyncJokersQuizStateMessage': g.jokers = m.NumJokers; break;
      case 'QuestionDataMessage': g.question = { round: m.RoundType, text: fillName(m.QuestionText) }; break;
      case 'AnswerTextQuizStateMessage': g.answers[m.PlayerID] = clean(m.AnswerText); break;
      case 'WouldYouRatherAnswerTextQuizMessage': g.options[m.AnswerId] = clean(m.AnswerText); break;
      case 'PauseMessage':
        if (m.type === 0) g.paused = true;
        if (m.type === 1) g.paused = false;
        break;
      case 'RejoiningClientOwnProfileMessage':
        if (m.Name && m.CardID) {
          g.rejoined = true;
          if (!S.profile.name) S.profile.name = String(m.Name).slice(0, 10);
          if (!S.profile.card) S.profile.card = m.CardID;
        }
        break;
      case 'ResourceRequirementsMessage':
        for (const r of m.Requirements || []) if (r.Rqrmnt === 2) S.images.delete(r.GUID);
        break;
      case 'JoinLeaveMessage':
        g.kick = { text: 'Only one player can be connected to an online game. Try again?', again: true };
        break;
      case 'DisconnectCommandMessage':
        g.kick = { text: KICKED[m.Msg] || KICKED[3], again: !KICKED[m.Msg] || m.Msg === 3 };
        break;
      default:
        console.log('no handler for', m.TypeString);
    }
    if (g.kick && !S.replaying) kicked();
  }

  // This phone's own earlier messages, from the replay.
  function sentBefore(m) {
    const g = S.g;
    const kind = m.TypeString === 'ClientImageResourceContentTransferMessage' ? OUT_IMAGE[m.ImgType] : OUT[m.TypeString];
    if (!kind) return;
    if (kind === 'profile') g.profileSent = true;
    if (kind === 'joker' && m.jokerConsumed) g.jokers = Math.max(0, g.jokers - 1);
    const wants = (c) => c && !c.sent[kind] && (REPLY[c.action] === kind || (kind === 'joker' && c.action === 3));
    const c = [g.owed && g.owed.c, g.cmd].find(wants);
    if (!c) return;
    c.sent[kind] = true;
    if (kind === 'answer') c.sel = m.AnswerIndex;
  }

  function onMessage(e) {
    const m = e.m;
    if (!m) return;
    S.log.push(`${e.dir === 'out' ? '>' : '<'} ${m.TypeString || '?'}${m.action != null ? ` ${m.action}` : ''}`);
    if (S.log.length > 15) S.log.shift();
    if (e.dir === 'out') {
      if (S.replaying) sentBefore(m);
      return;
    }
    if (m.TypeString === 'InterfaceVersionMessage') {
      S.g = freshGame();
      if (!S.replaying) S.recent = [];
    } else {
      receive(m, `${S.status.sid || ''}:${e.seq != null ? e.seq : `n${++localKey}`}`);
    }
    if (!S.replaying) render();
  }

  // After the relay's history has rebuilt the state, settle what is still open.
  function endReplay() {
    S.replaying = false;
    S.ready = S.status.state === 'connected';
    const g = S.g;
    if (g.kick) {
      kicked();
      return;
    }
    if (g.cmd) g.cmd = settle(g.cmd);
    if (g.owed) {
      const c = g.owed.c.key === g.cmd.key ? g.cmd : settle(g.owed.c);
      for (const kind of g.owed.kinds) reply(c, kind);
      g.owed = null;
    }
    if (g.cmd && g.cmd.action === 31 && S.submitted) sendProfile(g.cmd);
    render();
  }

  // Keeps the page's own copy of a command, with its half-made drawing or text, and
  // repeats replies that the relay never received.
  function settle(c) {
    const mine = S.recent.find((r) => r.key === c.key);
    if (!mine) {
      restoreDraft(c);
      remember(c);
      return c;
    }
    for (const item of mine.outbox) if (!c.sent[item.kind]) transmit(item);
    Object.assign(mine.sent, c.sent);
    return mine;
  }

  // An unsent choice or text also survives the browser reloading the page.
  function keepDraft(c) {
    try {
      sessionStorage.setItem('ty.draft', JSON.stringify({ key: c.key, sel: c.sel, joker: c.joker, text: c.text }));
    } catch { /* private mode */ }
  }

  function restoreDraft(c) {
    let d = null;
    try { d = JSON.parse(sessionStorage.getItem('ty.draft')); } catch { /* none */ }
    if (!d || d.key !== c.key) return;
    c.text = d.text;
    c.joker = d.joker;
    if (!c.sent.answer) c.sel = d.sel;
  }

  // ---------------------------------------------------------------- connection

  function onNet(e) {
    switch (e.op) {
      case 'open': {
        S.net = 'open';
        const device = /iPhone|iPad/.exec(navigator.userAgent);
        Net.raw({
          op: 'hello', page: 'thats-you', deviceUid: uid, name: S.profile.name, model: device ? device[0] : 'Web phone',
          os: device ? 'iOS' : /Android/.test(navigator.userAgent) ? 'Android' : 'Web',
        });
        break;
      }
      case 'closed': case 'neterror': case 'norelay':
        S.net = 'closed';
        S.ready = false;
        S.replaying = false;
        clearTimeout(attachTimer);
        break;
      case 'welcome':
        S.consoles = e.consoles || [];
        S.shareUrl = e.shareUrl || null;
        clearTimeout(attachTimer);
        // A running game answers with its status right away; otherwise this phone is not in one.
        attachTimer = setTimeout(() => {
          const wasIn = ['connected', 'connecting'].includes(S.status.state);
          S.status = { state: 'idle' };
          S.g = freshGame();
          if (wasIn && lastIp) join(lastIp);
          else tryAutoJoin();
          render();
        }, 400);
        break;
      case 'consoles':
        S.consoles = e.consoles || [];
        S.searching = false;
        tryAutoJoin();
        break;
      case 'status':
        clearTimeout(attachTimer);
        S.status = e;
        if (e.consoleIp) lastIp = e.consoleIp;
        S.ready = e.state === 'connected' && !e.replay && !S.replaying;
        if (e.state === 'connected') { autoJoin = false; S.popup = null; }
        if (e.replay) return; // the history follows
        break;
      case 'replayStart':
        S.replaying = true;
        S.ready = false;
        S.g = freshGame();
        S.log = [];
        return;
      case 'replayEnd':
        endReplay();
        return;
      case 'image':
        S.images.set(e.guid, e.data);
        if (S.replaying) return;
        Screens.image(S, e.guid);
        break;
      case 'msg':
        onMessage(e);
        return;
      default:
        return;
    }
    if (!S.replaying) render();
  }

  function tryAutoJoin() {
    if (!autoJoin || S.status.state !== 'idle') return;
    const awake = S.consoles.filter((c) => c.awake);
    if (awake.length === 1) join(awake[0].ip);
  }

  function join(ip) {
    autoJoin = false;
    S.popup = null;
    S.status = { state: 'connecting' };
    if (ip) lastIp = ip;
    Net.raw(ip ? { op: 'connect', consoleIp: ip } : { op: 'connect' });
    render();
  }

  function leave() {
    autoJoin = false;
    S.confirmLeave = false;
    S.submitted = false;
    Net.raw({ op: 'leave' });
    S.status = { state: 'idle' };
    S.ready = false;
    S.recent = [];
    S.g = freshGame();
    render();
  }

  function kicked() {
    const why = S.g.kick;
    leave();
    S.popup = why;
    render();
  }

  // The relay needs a moment to close the old game link before it can open a new one.
  function rejoin() {
    S.popup = null;
    S.status = { state: 'connecting' };
    render();
    setTimeout(() => join(lastIp), 900);
  }

  // ---------------------------------------------------------------- what the screens call

  const actions = {
    join, leave, rejoin, saveProfile, keepDraft,
    discover() { S.searching = Net.raw({ op: 'discover' }); render(); },
    retryNet() { S.net = 'connecting'; Net.reconnect(); render(); },
    askLeave(on) { S.confirmLeave = on; render(); },
    closePopup() { S.popup = null; render(); },
    toggleDebug() { S.debug = !S.debug; render(); },
    setPhoto(b64) {
      S.profile.photo = b64;
      S.profile.photoGuid = b64 ? Media.guid() : null;
      saveProfile();
    },
    submitProfile() {
      // The stand-in picture follows the name, so it is a new picture every time.
      if (!S.profile.photo || !S.profile.photoGuid) S.profile.photoGuid = Media.guid();
      saveProfile();
      const c = S.g.cmd;
      if (c && c.action === 31) sendProfile(c);
      else S.submitted = true;
      render();
    },
    editAgain() { S.submitted = false; render(); },
    reply(c, kind) { reply(c, kind); render(); },
    canvasShot(c) {
      c.shotGuid = Media.guid();
      c.shotItems = [{ m: { TypeString: 'TopDrawerPhotoTakenResponseMessage', Response: 11 } }, trophy(c.shotGuid)];
      if (S.ready && c.shotItems.every(transmit)) c.shotItems = [];
    },
    canvasPhoto(c, data) {
      if (c.sent.canvas) return;
      if (!c.shotGuid) actions.canvasShot(c);
      deliver(c, 'canvas', [
        ...c.shotItems, { img: { guid: c.shotGuid, type: 3, data } }, trophy(c.shotGuid),
        { m: { TypeString: 'UsePicPressedResponseMessage', Response: 4 } },
      ]);
      render();
    },
    quickPhoto(c, data) {
      if (c.sent.quickphoto) return;
      const guid = Media.guid();
      deliver(c, 'quickphoto', [{ img: { guid, type: 5, data } }, trophy(guid)]);
      render();
    },
    mimicPhoto(c, data) { if (!c.sent.mimic) sendMimic(c, data); render(); },
    drawing(c, data, colours) { if (!c.sent.draw) sendDrawing(c, data, colours); render(); },
  };

  // ---------------------------------------------------------------- lookups for the screens

  function playerName(id) {
    const g = S.g;
    if (g.names[id]) return g.names[id];
    if (g.me === Number(id) && S.profile.name) return S.profile.name;
    const slot = g.slots[id];
    return `Player ${slot != null ? slot + 1 : id}`;
  }

  function slotName(slot) {
    const id = Object.keys(S.g.slots).find((k) => S.g.slots[k] === slot);
    return id ? playerName(id) : `Player ${slot + 1}`;
  }

  // The cards of a question and the AnswerIndex each one stands for.
  function choices(c) {
    const g = S.g;
    const known = c.m.roundID > 0 && c.m.roundID !== 512;
    const round = known ? c.m.roundID : g.question ? g.question.round : -1;
    const guids = c.m.ImageGUIDs || [];
    const people = round === 2 || round === 16;
    if (guids.length) {
      return guids.map((guid, i) => ({ value: i + 1, guid, image: S.images.get(guid) || null, label: people ? slotName(i) : '', people }));
    }
    const texts = (map) => Object.keys(map).map((id) => ({ value: Number(id), text: map[id] || '…' }));
    if (round === 32) return texts(g.answers);
    if (round === 128) return texts(g.options);
    if (!people && Object.keys(g.options).length) return texts(g.options);
    if (!people && Object.keys(g.answers).length) return texts(g.answers);
    return Object.keys(g.slots).sort((a, b) => g.slots[a] - g.slots[b])
      .map((id) => ({ value: g.slots[id] + 1, label: playerName(id), image: null, people: true }));
  }

  return {
    actions, choices, background, clean, fillName, REPLY,
    start() {
      Screens.init(document.getElementById('app'), S);
      Net.on(onNet);
      render();
      Net.start();
      // Keeps looking while no console is awake.
      setInterval(() => {
        if (S.net === 'open' && S.status.state === 'idle' && !document.hidden && !S.consoles.some((c) => c.awake)) Net.raw({ op: 'discover' });
      }, 10000);
    },
  };
})();
