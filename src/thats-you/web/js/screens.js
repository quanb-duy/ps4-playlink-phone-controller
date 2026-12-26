// Draws the screen for the current state. A screen is only rebuilt when its key changes,
// so a half-made drawing or text survives everything that does not concern it.
const Screens = (() => {
  const CARDS = [
    ['Artist', '🎨', '#ff6f61'], ['Caregiver', '🧸', '#f7a072'], ['Everyman', '👋', '#7fb069'], ['Explorer', '🧭', '#2a9d8f'],
    ['Hero', '🦸', '#e63946'], ['Innocent', '😇', '#8ecae6'], ['Joker', '🤡', '#b565d9'], ['Lover', '💘', '#ff5d8f'],
    ['Magician', '🎩', '#5e60ce'], ['Rebel', '🎸', '#6c757d'], ['Ruler', '👑', '#e0a100'], ['Sage', '🦉', '#8d6e63'],
  ];
  const TINTS = ['#ff6f61', '#ffc93c', '#4ecdc4', '#b565d9', '#7fb069', '#5aa9e6'];

  let stage, banner, overlay, debugBox, leaveButton;
  let current = { key: null, cleanup: null, onImage: null };
  let overlayKey = null;

  function h(tag, cls, ...kids) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k of kids) if (k != null && k !== false) n.append(k);
    return n;
  }
  function btn(cls, label, onClick) {
    const b = h('button', cls, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }
  const act = () => App.actions;
  const src = (b64) => 'data:image/jpeg;base64,' + b64;
  function picture(b64, cls, alt) {
    const img = h('img', cls);
    img.alt = alt || '';
    img.draggable = false;
    if (b64) img.src = src(b64);
    return img;
  }

  function init(root) {
    let taps = [];
    const title = btn('brand', "That's You!", () => {
      const now = Date.now();
      taps = taps.filter((t) => now - t < 3000).concat(now);
      if (taps.length >= 5) { taps = []; act().toggleDebug(); }
    });
    leaveButton = btn('leave', 'Leave', () => act().askLeave(true));
    banner = h('div', 'banner', 'Reconnecting…');
    banner.setAttribute('role', 'status');
    stage = h('main', 'stage');
    overlay = h('div', 'overlay');
    debugBox = h('pre', 'debug');
    root.append(h('header', 'top', title, leaveButton), banner, stage, overlay, debugBox);
  }

  // ---------------------------------------------------------------- which screen

  function pick(S) {
    const st = S.status.state;
    if (st !== 'connected') {
      if (S.net === 'closed') return ['offline', offline];
      if (st === 'connecting' || st === 'starting') {
        return [`wait:${st}`, () => message('📺', st === 'connecting' ? 'Joining the game…' : 'Getting ready…', '', true)];
      }
      return [`lobby:${st}:${S.status.error}:${S.searching}:${JSON.stringify(S.consoles)}`, lobby];
    }
    const g = S.g;
    const c = g.cmd;
    if (c ? c.action === 31 && !c.sent.profile : !g.profileSent && !g.rejoined) {
      return S.submitted ? ['submitted', submitted] : ['profile', profileForm];
    }
    if (!c || c.action === 31) {
      const text = g.rejoined && !g.profileSent ? 'You will rejoin the game at the next question.' : 'Waiting for the others. Watch the TV.';
      return [`joined:${text}`, () => message('🎉', "You're in!", text)];
    }
    const sent = !!c.sent[App.REPLY[c.action]];
    if (c.action === 3) {
      if (sent && !(c.m.jokersEnabled && !c.sent.joker && g.jokers > 0)) return [`${c.key}:done`, lookAtTv];
      const cards = App.choices(c);
      const data = cards.map((x) => [x.value, x.label, x.text, x.guid, !!x.image]);
      return [`${c.key}:${sent}:${g.jokers}:${JSON.stringify(data)}:${questionText(S, c)}`, () => answer(S, c, cards, sent)];
    }
    if (sent) return [`${c.key}:done`, lookAtTv];
    const screen = {
      2: jokers, 4: goOn, 5: holding, 7: draw, 8: textEntry, 12: canvasPhoto, 14: startGame, 15: theEnd, 23: mimic, 25: quickPhoto, 27: draw,
    }[c.action];
    return [`${c.key}:${c.action}`, () => screen(S, c)];
  }

  function render(S) {
    const [key, build] = pick(S);
    if (key !== current.key) {
      if (current.cleanup) current.cleanup();
      current = { key, cleanup: null, onImage: null };
      stage.className = 'stage';
      stage.replaceChildren();
      stage.scrollTop = 0;
      const node = build(S);
      if (node) stage.append(node);
    }
    leaveButton.hidden = !['connected', 'connecting'].includes(S.status.state);
    banner.hidden = S.net === 'open' || S.status.state !== 'connected';
    debugBox.hidden = !S.debug;
    if (S.debug) debugBox.textContent = `${S.status.state} ready=${S.ready} action=${S.g.cmd ? S.g.cmd.action : '-'}\n${S.log.join('\n')}`;
    renderOverlay(S);
  }

  function renderOverlay(S) {
    const key = S.popup ? `popup:${S.popup.text}` : S.confirmLeave ? 'leave' : S.status.state === 'connected' && S.g.paused ? 'paused' : '';
    if (key === overlayKey) return;
    overlayKey = key;
    overlay.hidden = !key;
    overlay.replaceChildren();
    if (!key) return;
    const box = h('div', 'dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    if (S.popup) {
      box.append(h('h2', '', 'Disconnected'), h('p', '', S.popup.text));
      if (S.popup.again) box.append(btn('big', 'Try again', () => act().rejoin()));
      box.append(btn('quiet', 'Close', () => act().closePopup()));
    } else if (S.confirmLeave) {
      box.append(h('h2', '', 'Leave the game?'), h('p', '', 'You can join again later from this phone.'),
        btn('big', 'Stay', () => act().askLeave(false)), btn('quiet', 'Leave game', () => act().leave()));
    } else {
      box.append(h('div', 'emoji', '⏸️'), h('h2', '', 'Paused'), h('p', '', 'The game has been paused.'),
        btn('quiet', 'Leave game', () => act().askLeave(true)));
    }
    overlay.append(box);
  }

  // A picture that arrives late lands in the open screen without rebuilding it.
  function image(S, guid) {
    if (current.onImage) current.onImage(guid);
  }

  // ---------------------------------------------------------------- lobby and profile

  function message(emoji, title, text, busy) {
    return h('section', 'center', h('div', busy ? 'emoji busy' : 'emoji', emoji), h('h1', '', title), text ? h('p', '', text) : null);
  }

  function offline() {
    const node = message('📡', "Can't reach the computer", 'Check that this phone is on the same Wi-Fi and that the controller program is still running.');
    node.append(btn('big', 'Try again', () => act().retryNet()));
    return node;
  }

  function lobby(S) {
    const node = h('section', 'lobby', h('h1', '', 'Join the game'));
    if (S.status.state !== 'idle') {
      const err = h('div', 'error', S.status.error || 'The connection to the PS4 was lost.');
      err.setAttribute('role', 'alert');
      node.append(err, btn('big', 'Try again', () => act().rejoin()));
    }
    node.append(h('p', '', S.consoles.length ? "Open That's You! on the PS4, then tap your console."
      : "No PlayStation found yet. Turn it on, open That's You! and search again."));
    for (const c of S.consoles) {
      const b = btn('console', null, () => act().join(c.ip));
      b.append(h('span', 'console-icon', '🎮'),
        h('span', 'console-text', h('strong', '', c.name || 'PlayStation'), h('small', '', c.awake ? 'Ready' : 'In rest mode')));
      node.append(b);
    }
    const search = btn('quiet', S.searching ? 'Searching…' : 'Search again', () => act().discover());
    search.disabled = S.searching;
    node.append(search);
    if (S.shareUrl) node.append(h('p', 'hint', `Other players open ${S.shareUrl}`));
    return node;
  }

  function submitted() {
    const node = message('✨', 'Looking good!', 'Your profile is sent as soon as the TV asks for it.');
    node.append(btn('quiet', 'Change something', () => act().editAgain()));
    return node;
  }

  function profileForm(S) {
    const p = S.profile;
    const name = h('input', 'field');
    name.type = 'text';
    name.maxLength = 10;
    name.value = p.name;
    name.placeholder = 'Your name';
    name.autocomplete = 'off';
    name.spellcheck = false;
    name.setAttribute('aria-label', 'Your name');
    name.setAttribute('enterkeyhint', 'done');
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); });

    const cards = h('div', 'cards');
    CARDS.forEach(([label, emoji, colour], i) => {
      const id = `CARD_${i + 1}`;
      const b = btn('pcard', null, () => { p.card = id; act().saveProfile(); update(); });
      b.dataset.id = id;
      b.style.setProperty('--tint', colour);
      b.append(h('span', 'pcard-emoji', emoji), h('span', '', label));
      cards.append(b);
    });

    const photoBox = h('div', 'selfie');
    let widget = null;
    function closeWidget() {
      if (widget) widget.destroy();
      widget = null;
    }
    function showPhoto() {
      closeWidget();
      photoBox.replaceChildren();
      if (p.photo) {
        photoBox.append(picture(p.photo, 'polaroid', 'Your selfie'), btn('quiet', 'Remove photo', () => { act().setPhoto(null); showPhoto(); }));
      } else {
        widget = Media.photo(photoBox, { facing: 'user', confirmText: 'Use photo', onConfirm: (b64) => { act().setPhoto(b64); showPhoto(); } });
        photoBox.append(h('p', 'hint', 'Optional. Skip it and you get a drawn face.'));
      }
    }
    const go = btn('big', '', () => {
      // A photo that was taken but not confirmed is still the one the player wants.
      const shot = widget && widget.current();
      if (shot) act().setPhoto(shot);
      act().submitProfile();
    });
    function update() {
      p.name = name.value.trim();
      for (const b of cards.children) b.setAttribute('aria-pressed', String(b.dataset.id === p.card));
      go.disabled = !p.name || !p.card;
      go.textContent = !p.name ? 'Enter your name' : !p.card ? 'Pick a card' : "I'm ready!";
    }
    name.addEventListener('input', () => { update(); act().saveProfile(); });
    showPhoto();
    update();
    current.cleanup = closeWidget;
    stage.classList.add('with-dock');
    return h('section', 'profile', h('h1', '', 'Who are you?'), name, h('h2', '', 'Pick your card'), cards,
      h('h2', '', 'Selfie'), photoBox, h('div', 'dock', go));
  }

  // ---------------------------------------------------------------- waiting

  function lookAtTv() {
    return message('📺', 'Look at the TV', '');
  }

  function holding(S, c) {
    const m = c.m;
    const text = App.clean(m.HoldingScreenText);
    switch (m.HoldingScreenType) {
      case 3: return message('📸', `${text || 'Someone'} is snapping a photo`, 'Get ready to pose! Match the topic shown on the TV.');
      case 5: {
        const left = m.NumberOfDrawingsRemaining;
        const img = picture(S.images.get(m.ImageGUID), 'polaroid', '');
        img.hidden = !S.images.has(m.ImageGUID);
        current.onImage = (guid) => { if (guid === m.ImageGUID) { img.src = src(S.images.get(guid)); img.hidden = false; } };
        return h('section', 'center', h('h1', '', App.fillName(m.Heading, m.PlayerName) || 'Get ready to draw'), img,
          h('h2', '', App.clean(m.PlayerName)), h('p', '', App.fillName(m.Description, m.PlayerName)),
          left > 0 ? h('p', 'hint', `${['', 'One', 'Two', 'Three', 'Four', 'Five'][left] || left} to go`) : null);
      }
      case 2: case 6: case 7: return text ? message('💬', text, '') : lookAtTv();
      case 8: return message('👋', 'Welcome back!', 'You are connected, and will rejoin the game at the next question.');
      default: return message('📺', 'Look at the TV', text);
    }
  }

  function jokers(S, c) {
    return message('🃏', c.m.CurNumJokers - c.m.PreNumJokers === 1 ? 'Joker added!' : 'Jokers added!',
      `You have ${S.g.jokers}. A joker doubles your points.`);
  }

  function theEnd() {
    return message('🏁', 'Thanks for playing!', 'Stay here for another game.');
  }

  function startGame(S, c) {
    const node = message('🙌', 'Are all players ready?', 'Start when everyone has joined.');
    node.append(btn('big', 'Start game', () => act().reply(c, 'start')));
    return node;
  }

  function goOn(S, c) {
    const node = message('👉', 'Ready for more?', '');
    node.append(btn('big', 'Continue', () => act().reply(c, 'continue')));
    return node;
  }

  // ---------------------------------------------------------------- answering

  function questionText(S, c) {
    return (S.g.question && S.g.question.text) || App.clean(c.m.questionBarText);
  }

  function answer(S, c, cards, sent) {
    const texts = cards.length > 0 && cards[0].text != null;
    const grid = h('div', `choices ${texts ? 'texts' : cards.length > 4 ? 'three' : 'two'}`);
    const send = btn('big', '', () => act().reply(c, 'answer'));
    const jokerText = h('span', '');
    const toggle = btn('joker', null, () => { c.joker = !c.joker; act().keepDraft(c); update(); });
    toggle.setAttribute('role', 'switch');
    toggle.append(h('span', '', '🃏'), jokerText);

    cards.forEach((x, i) => {
      const b = btn('choice', null, () => {
        if (sent || c.sel === x.value) return;
        c.sel = x.value;
        c.joker = false; // the original also turns the joker off with a new choice
        act().keepDraft(c);
        update();
      });
      b.dataset.value = x.value;
      b.disabled = sent;
      b.style.setProperty('--tint', TINTS[i % TINTS.length]);
      if (texts) b.append(h('span', 'choice-text', x.text));
      else {
        b.append(x.image ? picture(x.image, x.people ? 'fill' : 'fit', x.label || `Picture ${i + 1}`)
          : h('span', 'initial', x.people ? (Array.from(x.label)[0] || '?').toUpperCase() : String(i + 1)));
        if (x.label) b.append(h('span', 'choice-name', x.label));
      }
      grid.append(b);
    });

    function update() {
      const left = S.g.jokers;
      for (const b of grid.children) b.setAttribute('aria-pressed', String(Number(b.dataset.value) === c.sel));
      send.disabled = c.sel == null;
      send.textContent = c.sel == null ? 'Pick an answer' : 'Send answer';
      toggle.disabled = left <= 0;
      toggle.setAttribute('aria-checked', String(c.joker));
      jokerText.textContent = left <= 0 ? 'No jokers left' : c.joker ? 'Joker on: double points!' : `Use a joker (${left} left)`;
    }
    update();
    stage.classList.add('full');
    return h('section', 'answer', h('h1', 'question', sent ? 'Answer sent!' : questionText(S, c) || 'Pick an answer'), grid,
      h('div', 'answer-foot', c.m.jokersEnabled ? toggle : null, sent ? null : send));
  }

  function textEntry(S, c) {
    const box = h('textarea', 'field area');
    box.maxLength = 70;
    box.rows = 3;
    box.value = c.text;
    box.placeholder = 'Type your answer';
    box.setAttribute('aria-label', 'Your answer');
    box.setAttribute('enterkeyhint', 'done');
    const count = h('span', 'hint', '');
    const send = btn('big', 'Send answer', () => { box.blur(); act().reply(c, 'text'); });
    const update = () => {
      c.text = box.value.replace(/\s*\n\s*/g, ' ');
      count.textContent = `${box.value.length} / 70`;
      send.disabled = !c.text.trim();
    };
    box.addEventListener('input', () => { update(); act().keepDraft(c); });
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); box.blur(); } });
    update();
    return h('section', 'text-entry', h('h1', '', App.clean(c.m.TitleText) || 'Your answer'), box, count, send);
  }

  // ---------------------------------------------------------------- photos and drawings

  function photoScreen(c, title, extra, options) {
    const box = h('div', 'shoot');
    c.widget = Media.photo(box, { facing: 'user', confirmText: 'Send photo', ...options });
    current.cleanup = () => { c.widget.destroy(); c.widget = null; };
    return h('section', 'photo', h('h1', '', title), extra, box);
  }

  function canvasPhoto(S, c) {
    return photoScreen(c, App.clean(c.m.CommandText) || 'Take a photo', null, {
      facing: 'environment', onShot: () => act().canvasShot(c), onConfirm: (b64) => act().canvasPhoto(c, b64),
    });
  }

  function quickPhoto(S, c) {
    return photoScreen(c, App.clean(c.m.CommandText) || 'Take a selfie', null, { onConfirm: (b64) => act().quickPhoto(c, b64) });
  }

  function mimic(S, c) {
    const guid = c.m.MimicPictureGUID;
    const target = picture(S.images.get(guid), 'target', 'Picture to copy');
    target.hidden = !S.images.has(guid);
    current.onImage = (g) => { if (g === guid) { target.src = src(S.images.get(g)); target.hidden = false; } };
    return photoScreen(c, 'Mimic this!', target, { onConfirm: (b64) => act().mimicPhoto(c, b64) });
  }

  function draw(S, c) {
    const box = h('section', 'draw');
    stage.classList.add('full');
    stage.append(box); // the canvas measures its room when it is made
    const guid = c.action === 27 ? c.quick && c.quick.ImageGUID : c.m.CanvasGUID;
    const topic = c.action === 27 ? App.fillName(c.quick && c.quick.Description, c.quick && c.quick.PlayerName) : S.g.question ? S.g.question.text : '';
    c.widget = Media.drawing(box, {
      background: App.background(c), instruction: topic || 'Draw on the picture',
      onConfirm: (data, colours) => act().drawing(c, data, colours),
    });
    current.onImage = (g) => { if (g === guid) c.widget.setBackground(S.images.get(g)); };
    current.cleanup = () => { c.widget.destroy(); c.widget = null; };
    return null;
  }

  return { init, render, image };
})();
