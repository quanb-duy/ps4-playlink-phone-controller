// Photo capture, drawing canvas and placeholder portraits. No dependencies.
const Media = (() => {
  const MAX_BYTES = 63488; // the original app's own JPEG limit
  const PHOTO_W = 480, PHOTO_H = 640;
  const DRAW_W = 384, DRAW_H = 512;
  const WORK_W = DRAW_W * 2, WORK_H = DRAW_H * 2;
  const UNDO_LEVELS = 12;

  // Index + 1 is the game's colour number, and bit (index + 1) of the bitmask.
  const COLOURS = [
    ['Black', '#000000'], ['Red', '#F33C2B'], ['Yellow', '#FFEB04'], ['Blue', '#203FE6'],
    ['Pink', '#DCA48E'], ['Brown', '#724B2B'], ['Grey', '#8F9092'], ['Dark pink', '#B764A7'],
    ['Green', '#00A451'], ['Purple', '#672D87'], ['Orange', '#F5921B'], ['White', '#FFFFFF'],
    ['Khaki', '#A2774B'], ['Turquoise', '#14DAFF'],
  ];
  // Diameters in working pixels (768 wide), from the original's S/M/L sizes.
  const SIZES = { brush: [10, 32, 70], eraser: [20, 45, 90], spray: [27, 45, 102] };

  const ICONS = {
    brush: ['M4 20c3 0 5-1 5-4l-2-2c-2 0-3 1-3 6z', 'M9 14L19 4l2 2-10 10'],
    spray: ['M8 10h7v11H8z', 'M10 10V6h3v4', 'M17 5h.01M20 3h.01M20 7h.01'],
    eraser: ['M4 15L14 5l6 6-9 9H8z', 'M9 10l6 6', 'M11 20h9'],
    undo: ['M8 5L4 9l4 4', 'M4 9h10a5 5 0 010 10H9'],
    camera: ['M3 8h4l2-3h6l2 3h4v12H3z', 'M12 10a3.5 3.5 0 100 7 3.5 3.5 0 000-7z'],
  };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function button(cls, text, onClick) {
    const b = el('button', 'm-btn ' + (cls || ''), text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'm-icon');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ICONS[name]) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  // iOS keeps canvas memory until the canvas is shrunk.
  function freeCanvas(c) { c.width = c.height = 0; }

  function byteLength(b64) {
    return b64.length / 4 * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
  }

  function toJpeg(canvas) {
    let out = '';
    for (const q of [0.75, 0.65, 0.55, 0.45, 0.35, 0.25, 0.15, 0.05]) {
      out = canvas.toDataURL('image/jpeg', q).split(',')[1];
      if (byteLength(out) <= MAX_BYTES) break;
    }
    return out;
  }

  const dataUrl = (b64) => 'data:image/jpeg;base64,' + b64;

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('image could not be read'));
      img.src = src;
    });
  }

  // Centre-crops the source to fill the whole canvas.
  function drawCover(ctx, src, w, h) {
    const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
    const s = Math.max(w / sw, h / sh);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, (w - sw * s) / 2, (h - sh * s) / 2, sw * s, sh * s);
  }

  // <img> applies EXIF orientation on iOS 13.4+ and Chrome 81+.
  async function fileToCanvas(file) {
    const url = URL.createObjectURL(file);
    let src;
    try {
      try {
        src = await loadImage(url);
      } catch (e) {
        if (!window.createImageBitmap) throw e;
        src = await createImageBitmap(file, { imageOrientation: 'from-image' });
      }
      const c = makeCanvas(PHOTO_W, PHOTO_H);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, PHOTO_W, PHOTO_H);
      drawCover(ctx, src, PHOTO_W, PHOTO_H);
      return c;
    } finally {
      URL.revokeObjectURL(url);
      if (src && src.close) src.close();
    }
  }

  function guid() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
  }

  function photo(root, opts) {
    let shot = null, plain = null; // the JPEG to send, and the photo without effects
    let destroyed = false, busy = false, confirmed = false;

    const wrap = el('div', 'm-photo');
    const input = el('input', 'm-file');
    input.type = 'file';
    input.accept = 'image/*';
    input.setAttribute('capture', opts.facing || 'user');
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');

    const frame = el('div', 'm-photo-frame');
    const preview = el('img', 'm-photo-img');
    preview.alt = 'Your photo';
    frame.appendChild(preview);

    const open = () => { if (!busy && !confirmed) input.click(); };
    const take = button('m-take', null, open);
    take.append(icon('camera'), el('span', null, 'Take photo'));
    const note = el('p', 'm-note');
    note.setAttribute('role', 'status');
    const actions = el('div', 'm-actions');
    const retake = button('m-secondary', 'Retake', open);
    const use = button('m-primary', opts.confirmText || 'Use photo', () => {
      if (busy || confirmed || !shot) return;
      confirmed = true;
      render();
      if (opts.onConfirm) opts.onConfirm(shot);
    });
    actions.append(retake, use);
    const effects = PhotoEffects.picker((id) => {
      if (!plain || confirmed) return;
      const c = PhotoEffects.apply(plain, id);
      shot = toJpeg(c);
      freeCanvas(c);
      render();
    });
    wrap.append(input, frame, effects.el, take, note, actions);
    root.appendChild(wrap);

    function render() {
      frame.hidden = actions.hidden = effects.el.hidden = !shot;
      effects.disable(busy || confirmed);
      take.hidden = !!shot;
      if (shot) preview.src = dataUrl(shot);
      take.disabled = retake.disabled = use.disabled = busy || confirmed;
    }

    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file || busy || confirmed) return;
      busy = true;
      note.textContent = 'Preparing photo…';
      render();
      let next = null;
      try { next = await fileToCanvas(file); } catch (e) { /* reported below */ }
      if (destroyed) return;
      busy = false;
      input.value = ''; // so picking the same file again still fires change
      note.textContent = next ? '' : 'That photo could not be read. Please try again.';
      if (next) {
        if (plain) freeCanvas(plain);
        plain = next;
        shot = toJpeg(plain);
        effects.select('none');
        try { effects.preview(plain); } catch (e) { console.warn('no effect previews', e); }
      }
      render();
      if (next && opts.onShot) opts.onShot();
    });

    render();
    return {
      current: () => shot,
      destroy() {
        destroyed = true;
        if (plain) freeCanvas(plain);
        plain = null;
        wrap.remove();
      },
    };
  }

  function drawing(root, opts) {
    const bg = makeCanvas(WORK_W, WORK_H), ink = makeCanvas(WORK_W, WORK_H);
    const bgCtx = bg.getContext('2d'), ctx = ink.getContext('2d');
    bg.className = 'm-layer';
    ink.className = 'm-layer m-ink';
    const undoStack = []; // {canvas, colours}
    let tool = 'brush', size = 1, colour = 1, colours = 0;
    let stroke = null, sprayTimer = 0, clearTimer = 0, bgToken = 0;
    let destroyed = false, confirmed = false;

    // ---- layout
    const wrap = el('div', 'm-draw');
    const top = el('div', 'm-draw-top');
    const text = el('p', 'm-instruction', opts.instruction || '');
    text.addEventListener('click', () => text.classList.toggle('m-open'));
    const clearBtn = button('m-secondary m-clear', 'Clear', onClear);
    const doneBtn = button('m-primary m-done', 'Done', () => {
      if (confirmed) return;
      endStroke();
      confirmed = true;
      doneBtn.disabled = true;
      const r = exportDrawing();
      if (opts.onConfirm) opts.onConfirm(r.data, r.colours);
    });
    top.append(text, clearBtn, doneBtn);

    const stage = el('div', 'm-stage');
    const board = el('div', 'm-board');
    board.append(bg, ink);
    stage.appendChild(board);

    const palette = el('div', 'm-palette');
    const swatches = COLOURS.map(([name, hex], i) => {
      const b = button('m-swatch', null, () => {
        colour = i + 1;
        if (tool === 'eraser') tool = 'brush';
        renderTools();
      });
      b.setAttribute('aria-label', name);
      const dot = el('span', 'm-dot');
      dot.style.backgroundColor = hex;
      b.appendChild(dot);
      palette.appendChild(b);
      return b;
    });

    const tools = el('div', 'm-tools');
    const toolBtns = ['brush', 'spray', 'eraser'].map((name) => {
      const b = button('m-tool', null, () => { tool = name; renderTools(); });
      b.setAttribute('aria-label', name[0].toUpperCase() + name.slice(1));
      b.appendChild(icon(name));
      tools.appendChild(b);
      return [name, b];
    });
    const sizeBtns = ['Small', 'Medium', 'Large'].map((name, i) => {
      const b = button('m-tool', null, () => { size = i; renderTools(); });
      b.setAttribute('aria-label', name);
      b.appendChild(el('span', 'm-size m-size-' + i));
      tools.appendChild(b);
      return b;
    });
    const undoBtn = button('m-tool', null, undo);
    undoBtn.setAttribute('aria-label', 'Undo');
    undoBtn.appendChild(icon('undo'));
    tools.appendChild(undoBtn);

    wrap.append(top, stage, palette, tools);
    root.appendChild(wrap);

    function renderTools() {
      const on = (b, v) => {
        b.classList.toggle('m-on', v);
        b.setAttribute('aria-pressed', String(v));
      };
      for (const [name, b] of toolBtns) on(b, tool === name);
      sizeBtns.forEach((b, i) => on(b, size === i));
      swatches.forEach((b, i) => on(b, colour === i + 1 && tool !== 'eraser'));
      undoBtn.disabled = !undoStack.length;
    }

    // Only CSS size changes here; the canvases keep their pixels.
    function fit() {
      if (destroyed) return;
      wrap.style.height = '';
      const room = window.innerHeight - Math.max(0, wrap.getBoundingClientRect().top);
      // The host gave no usable height, or more than the screen shows.
      if (stage.clientHeight < 120 || wrap.offsetHeight > room + 1) {
        wrap.style.height = Math.max(300, room) + 'px';
      }
      const w = Math.floor(Math.min(stage.clientWidth, stage.clientHeight * 3 / 4));
      board.style.width = w + 'px';
      board.style.height = Math.floor(w * 4 / 3) + 'px';
    }

    // ---- undo and clear
    function snapshot() {
      const c = undoStack.length >= UNDO_LEVELS
        ? undoStack.shift().canvas : makeCanvas(WORK_W, WORK_H);
      const cx = c.getContext('2d');
      cx.clearRect(0, 0, WORK_W, WORK_H);
      cx.drawImage(ink, 0, 0);
      undoStack.push({ canvas: c, colours });
      renderTools();
    }

    function undo() {
      endStroke();
      const last = undoStack.pop();
      if (!last) return;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, WORK_W, WORK_H);
      ctx.drawImage(last.canvas, 0, 0);
      colours = last.colours;
      freeCanvas(last.canvas);
      renderTools();
    }

    function resetClear() {
      clearTimeout(clearTimer);
      clearTimer = 0;
      clearBtn.textContent = 'Clear';
      clearBtn.classList.remove('m-danger');
    }

    function onClear() {
      endStroke();
      if (!clearTimer) {
        clearBtn.textContent = 'Sure?';
        clearBtn.classList.add('m-danger');
        clearTimer = setTimeout(resetClear, 2500);
        return;
      }
      resetClear();
      snapshot();
      ctx.clearRect(0, 0, WORK_W, WORK_H);
      colours = 0;
    }

    // ---- strokes
    function point(e) {
      const r = stroke.rect;
      return {
        x: (e.clientX - r.left) * WORK_W / r.width,
        y: (e.clientY - r.top) * WORK_H / r.height,
      };
    }

    function sprayAt(p) {
      const radius = stroke.width / 2;
      const n = Math.round(10 + radius / 1.5);
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2, d = radius * Math.sqrt(Math.random());
        const s = 2 + Math.random() * 2.5;
        ctx.fillRect(p.x + Math.cos(a) * d - s / 2, p.y + Math.sin(a) * d - s / 2, s, s);
      }
    }

    function extend(p) {
      const s = stroke, dx = p.x - s.last.x, dy = p.y - s.last.y;
      const dist = Math.hypot(dx, dy);
      if (s.tool === 'spray') {
        const step = s.width / 5;
        if (dist < step) return;
        const n = Math.floor(dist / step);
        for (let i = 1; i <= n; i++) sprayAt({ x: s.last.x + dx * i / n, y: s.last.y + dy * i / n });
        s.last = p;
        return;
      }
      if (dist < 1.5) return;
      // Curve through the midpoints, using the sampled points as controls.
      const mid = { x: s.last.x + dx / 2, y: s.last.y + dy / 2 };
      ctx.beginPath();
      ctx.moveTo(s.mid.x, s.mid.y);
      ctx.quadraticCurveTo(s.last.x, s.last.y, mid.x, mid.y);
      ctx.stroke();
      s.last = p;
      s.mid = mid;
    }

    function onDown(e) {
      e.preventDefault();
      if (stroke || confirmed || (e.pointerType === 'mouse' && e.button !== 0)) return;
      if (clearTimer) resetClear();
      snapshot();
      stroke = {
        id: e.pointerId, tool, width: SIZES[tool][size], rect: ink.getBoundingClientRect(),
      };
      try { ink.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
      const p = stroke.last = stroke.mid = point(e);
      ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over';
      ctx.strokeStyle = ctx.fillStyle = COLOURS[colour - 1][1];
      ctx.lineWidth = stroke.width;
      ctx.lineCap = ctx.lineJoin = 'round';
      if (tool !== 'eraser') colours |= 1 << colour;
      if (tool === 'spray') {
        sprayAt(p);
        sprayTimer = setInterval(() => { if (stroke) sprayAt(stroke.last); }, 40);
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, stroke.width / 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function onMove(e) {
      if (!stroke || e.pointerId !== stroke.id) return;
      e.preventDefault();
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      for (const ev of events.length ? events : [e]) extend(point(ev));
    }

    function endStroke() {
      if (!stroke) return;
      clearInterval(sprayTimer);
      if (stroke.tool !== 'spray') {
        ctx.beginPath();
        ctx.moveTo(stroke.mid.x, stroke.mid.y);
        ctx.lineTo(stroke.last.x, stroke.last.y);
        ctx.stroke();
      }
      stroke = null;
      ctx.globalCompositeOperation = 'source-over';
    }

    function onUp(e) {
      if (!stroke || e.pointerId !== stroke.id) return;
      if (e.type === 'pointerup') extend(point(e));
      endStroke();
    }

    ink.addEventListener('pointerdown', onDown);
    ink.addEventListener('pointermove', onMove);
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) ink.addEventListener(t, onUp);
    // iOS Safari still scrolls, pinches or shows the loupe without these.
    const block = (e) => { if (e.cancelable) e.preventDefault(); };
    for (const t of ['touchstart', 'touchmove']) stage.addEventListener(t, block, { passive: false });
    wrap.addEventListener('gesturestart', block);
    wrap.addEventListener('contextmenu', block);

    // ---- background and export
    function blankBackground() {
      bgCtx.fillStyle = '#fff';
      bgCtx.fillRect(0, 0, WORK_W, WORK_H);
    }

    // Resolves to true once shown; a later call wins over an earlier one.
    async function setBackground(b64) {
      const token = ++bgToken;
      if (!b64) { blankBackground(); return true; }
      try {
        const img = await loadImage(dataUrl(b64));
        if (destroyed || token !== bgToken) return false;
        blankBackground();
        drawCover(bgCtx, img, WORK_W, WORK_H);
        return true;
      } catch (e) {
        return false;
      }
    }

    function exportDrawing() {
      const c = makeCanvas(DRAW_W, DRAW_H), cx = c.getContext('2d');
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(bg, 0, 0, DRAW_W, DRAW_H);
      cx.drawImage(ink, 0, 0, DRAW_W, DRAW_H);
      const data = toJpeg(c);
      freeCanvas(c);
      return { data, colours };
    }

    blankBackground();
    if (opts.background) setBackground(opts.background);
    renderTools();
    fit();
    const observer = window.ResizeObserver ? new ResizeObserver(fit) : null;
    if (observer) observer.observe(stage);
    window.addEventListener('resize', fit);

    return {
      setBackground,
      export: exportDrawing,
      destroy() {
        if (destroyed) return;
        endStroke();
        destroyed = true;
        clearTimeout(clearTimer);
        if (observer) observer.disconnect();
        window.removeEventListener('resize', fit);
        wrap.remove();
        [bg, ink, ...undoStack.map((u) => u.canvas)].forEach(freeCanvas);
        undoStack.length = 0;
      },
    };
  }

  function placeholder(name, seed) {
    const label = String(name || '').trim();
    let h = 2166136261;
    for (const ch of String(seed == null ? label : seed)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
    const hue = h % 360;
    const c = makeCanvas(PHOTO_W, PHOTO_H), x = c.getContext('2d');
    const disc = (cx, cy, r, fill) => {
      x.fillStyle = fill;
      x.beginPath();
      x.arc(cx, cy, r, 0, Math.PI * 2);
      x.fill();
    };
    x.fillStyle = `hsl(${hue}, 65%, 45%)`;
    x.fillRect(0, 0, PHOTO_W, PHOTO_H);
    disc(240, 270, 170, `hsl(${(hue + 40) % 360}, 85%, 78%)`);
    disc(180, 235, 20, '#222');
    disc(300, 235, 20, '#222');
    x.strokeStyle = '#222';
    x.lineWidth = 14;
    x.lineCap = 'round';
    x.beginPath();
    x.arc(240, 275, 85, Math.PI * 0.15, Math.PI * 0.85);
    x.stroke();
    x.fillStyle = '#fff';
    x.font = 'bold 130px sans-serif';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText((Array.from(label)[0] || '?').toUpperCase(), 240, 545);
    const out = toJpeg(c);
    freeCanvas(c);
    return out;
  }

  return { guid, photo, drawing, placeholder };
})();
