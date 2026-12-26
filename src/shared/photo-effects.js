// Funny-mirror effects for a photo that was already taken. Browsers only allow a live
// camera picture on https pages, so the effect is picked after the shot.
const PhotoEffects = (() => {
  const { abs, atan2, cos, sin, hypot, min, max, sign, PI } = Math;
  const fold = (t) => { const m = ((t % 2) + 2) % 2; return m > 1 ? 2 - m : m; }; // 0..1..0

  // For a point of the result, each effect returns the point of the photo to show there.
  // x and y run from -1 to 1. a is height / width, so that circles stay round.
  const EFFECTS = [
    ['mirror', 'Mirror', (x, y) => [-abs(x), y]],
    ['reflection', 'Reflection', (x, y) => [x, -abs(y)]],
    ['warp', 'Wavy', (x, y) => [x + 0.09 * sin(y * 9), y + 0.05 * sin(x * 7)]],
    ['bulge', 'Bulge', (x, y, a) => {
      const r = min(1, hypot(x, y * a) / 0.95);
      const k = 0.4 + 0.6 * r * r * (3 - 2 * r);
      return [x * k, y * k];
    }],
    ['shrink', 'Shrink', (x, y, a) => {
      const r = min(1, hypot(x, y * a) / 0.95);
      const k = 1 + 0.9 * (1 - r) * (1 - r);
      return [x * k, y * k];
    }],
    ['stretch', 'Stretch', (x, y) => [x, sign(y) * abs(y) ** 1.9]],
    ['hourglass', 'Hourglass', (x, y) => [x * (1.5 - 0.85 * y * y), y]],
    ['twist', 'Twist', (x, y, a) => {
      const r = hypot(x, y * a);
      const t = 2.2 * max(0, 1 - r) ** 2;
      return [x * cos(t) - y * a * sin(t), (x * sin(t) + y * a * cos(t)) / a];
    }],
    ['kaleidoscope', 'Kaleidoscope', (x, y, a) => {
      const r = hypot(x, y * a) * 0.75;
      const t = fold(atan2(y * a, x) / (PI / 6)) * (PI / 6) - PI / 2;
      return [r * cos(t), (r * sin(t)) / a];
    }],
    ['blocks', 'Blocks', (x, y, a) => {
      const s = 2 / 28;
      return [(Math.floor(x / s) + 0.5) * s, ((Math.floor((y * a) / s) + 0.5) * s) / a];
    }],
    ['grid', 'Grid', (x, y) => [(((x + 1) * 1.5) % 1) * 2 - 1, (((y + 1) * 1.5) % 1) * 2 - 1]],
  ];
  const LIST = [['none', 'No effect'], ...EFFECTS.map(([id, label]) => [id, label])];

  // iOS keeps canvas memory until the canvas is shrunk.
  function free(canvas) { if (canvas) canvas.width = canvas.height = 0; }

  // Returns a new canvas of the same size; the given one stays as it was. If the effect
  // cannot be made, the result is the plain photo: a photo must never get stuck here.
  function apply(canvas, id) {
    const w = canvas.width, h = canvas.height;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    const effect = EFFECTS.find((e) => e[0] === id);
    if (effect) {
      try { distort(canvas, ctx, effect[2]); } catch (e) { console.warn('photo effect failed', e); }
    }
    return out;
  }

  function distort(canvas, ctx, effect) {
    const w = canvas.width, h = canvas.height;
    const src = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const image = ctx.createImageData(w, h);
    const dst = image.data;
    const a = h / w;
    for (let j = 0, o = 0; j < h; j++) {
      const y = ((j + 0.5) / h) * 2 - 1;
      for (let i = 0; i < w; i++, o += 4) {
        const p = effect(((i + 0.5) / w) * 2 - 1, y, a);
        const sx = min(w - 1, max(0, ((p[0] + 1) / 2) * w - 0.5));
        const sy = min(h - 1, max(0, ((p[1] + 1) / 2) * h - 0.5));
        const x0 = sx | 0, y0 = sy | 0;
        const fx = sx - x0, fy = sy - y0;
        const p00 = (y0 * w + x0) * 4;
        const p01 = x0 < w - 1 ? p00 + 4 : p00;
        const down = y0 < h - 1 ? w * 4 : 0;
        for (let c = 0; c < 3; c++) {
          const top = src[p00 + c] * (1 - fx) + src[p01 + c] * fx;
          const low = src[p00 + down + c] * (1 - fx) + src[p01 + down + c] * fx;
          dst[o + c] = top * (1 - fy) + low * fy;
        }
        dst[o + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  // A row of small previews, one per effect.
  function picker(onPick) {
    const row = document.createElement('div');
    row.className = 'fx-row';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Photo effects');
    const buttons = LIST.map(([id, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fx';
      b.dataset.fx = id;
      const name = document.createElement('span');
      name.textContent = label;
      b.append(document.createElement('canvas'), name);
      b.addEventListener('click', () => { select(id); onPick(id); });
      row.append(b);
      return b;
    });
    function select(id) {
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.fx === id));
    }
    select('none');
    return {
      el: row,
      select,
      disable(on) { for (const b of buttons) b.disabled = on; },
      preview(canvas) {
        const small = document.createElement('canvas');
        small.width = 72;
        small.height = Math.round((72 * canvas.height) / canvas.width);
        const ctx = small.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(canvas, 0, 0, small.width, small.height);
        for (const b of buttons) {
          const old = b.firstChild;
          b.replaceChild(apply(small, b.dataset.fx), old);
          free(old);
        }
        free(small);
      },
    };
  }

  return { LIST, apply, picker, free };
})();
