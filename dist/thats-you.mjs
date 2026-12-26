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

// Minimal QR Code encoder (byte mode, error correction level M, versions 1-10).
// Follows the structure of Project Nayuki's QR Code generator (MIT).
// Exposes qrEncode(text) -> { size, modules } where modules[y][x] is true for dark.

function qrEncode(text) {
  const ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const NUM_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const data = Array.from(new TextEncoder().encode(text));

  const rawModules = (ver) => {
    let result = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      const numAlign = Math.floor(ver / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (ver >= 7) result -= 36;
    }
    return result;
  };
  const dataCodewords = (ver) => Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver] * NUM_BLOCKS[ver];

  let version = 1;
  for (; version <= 10; version++) {
    const countBits = version < 10 ? 8 : 16;
    if (4 + countBits + data.length * 8 <= dataCodewords(version) * 8) break;
  }
  if (version > 10) throw new Error('Text too long for QR code');

  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(4, 4);
  push(data.length, version < 10 ? 8 : 16);
  data.forEach((b) => push(b, 8));
  const capacity = dataCodewords(version) * 8;
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) codewords.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

  const gfMul = (x, y) => {
    let z = 0;
    for (let i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  };
  const rsDivisor = (degree) => {
    const result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < result.length; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  };
  const rsRemainder = (msg, divisor) => {
    const result = divisor.map(() => 0);
    for (const b of msg) {
      const factor = b ^ result.shift();
      result.push(0);
      divisor.forEach((coef, i) => { result[i] ^= gfMul(coef, factor); });
    }
    return result;
  };

  const numBlocks = NUM_BLOCKS[version];
  const blockEccLen = ECC_PER_BLOCK[version];
  const rawCodewords = Math.floor(rawModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const blocks = [];
  const divisor = rsDivisor(blockEccLen);
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = codewords.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, divisor);
    if (i < numShortBlocks) dat.push(-1);
    blocks.push(dat.concat(ecc));
  }
  const allCodewords = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) allCodewords.push(block[i]);
    });
  }

  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunction = (x, y, dark) => { modules[y][x] = dark; isFunction[y][x] = true; };

  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) setFunction(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(size - 4, 3);
  finder(3, size - 4);

  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    const step = Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
    const positions = [6];
    for (let pos = size - 7; positions.length < numAlign; pos -= step) positions.splice(1, 0, pos);
    const last = positions.length - 1;
    positions.forEach((py, i) => positions.forEach((px, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) setFunction(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }));
  }

  const drawFormat = (mask) => {
    const formatData = (0 << 3) | mask;
    let rem = formatData;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fbits = ((formatData << 10) | rem) ^ 0x5412;
    const bit = (i) => ((fbits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) setFunction(8, i, bit(i));
    setFunction(8, 7, bit(6));
    setFunction(8, 8, bit(7));
    setFunction(7, 8, bit(8));
    for (let i = 9; i < 15; i++) setFunction(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, bit(i));
    setFunction(8, size - 8, true);
  };
  drawFormat(0);

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vbits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vbits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, dark);
      setFunction(b, a, dark);
    }
  }

  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bitIndex < allCodewords.length * 8) {
          modules[y][x] = ((allCodewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex++;
        }
      }
    }
  }

  const maskFn = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const applyMask = (mask) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!isFunction[y][x] && maskFn[mask](x, y)) modules[y][x] = !modules[y][x];
      }
    }
  };
  const penalty = () => {
    let score = 0;
    for (let a = 0; a < size; a++) {
      let runRow = 1;
      let runCol = 1;
      for (let b = 1; b < size; b++) {
        if (modules[a][b] === modules[a][b - 1]) { runRow++; if (runRow === 5) score += 3; else if (runRow > 5) score++; } else runRow = 1;
        if (modules[b][a] === modules[b - 1][a]) { runCol++; if (runCol === 5) score += 3; else if (runCol > 5) score++; } else runCol = 1;
      }
    }
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3;
      }
    }
    const dark = modules.flat().filter(Boolean).length;
    const total = size * size;
    score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return score;
  };

  let bestMask = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const score = penalty();
    if (score < bestScore) { bestScore = score; bestMask = mask; }
    applyMask(mask);
  }
  applyMask(bestMask);
  drawFormat(bestMask);
  return { size, modules };
}

// The page play.sh opens on the computer: a large QR code for the phones to scan.
// It is a picture on a page because Terminal leaves gaps between its lines, which can make a QR code unreadable.
function joinPage(game, url) {
  const { size, modules } = qrEncode(url);
  let d = '';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x]) d += `M${x + 4},${y + 4}h1v1h-1z`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>Join ${game}</title>
<style>
body { margin: 0; padding: 24px 16px; background: #fff; color: #1d1d1f; font: 20px/1.45 system-ui, sans-serif; text-align: center; }
h1 { margin: 0; font-size: 32px; }
svg { display: block; width: min(56vh, 90vw); margin: 0 auto; }
p { max-width: 34em; margin: 12px auto; }
.url { font-size: 28px; font-weight: 700; overflow-wrap: anywhere; user-select: all; -webkit-user-select: all; }
</style>
</head>
<body>
<h1>Join ${game}</h1>
<p>Connect your phone to this Wi-Fi, then scan the code with its camera.</p>
<svg viewBox="0 0 ${size + 8} ${size + 8}" shape-rendering="crispEdges" role="img" aria-label="QR code for ${url}"><path fill="#fff" d="M0 0h${size + 8}v${size + 8}H0z"/><path d="${d}"/></svg>
<p>No camera? Type this into Safari or Chrome on the phone:</p>
<p class="url">${url}</p>
<p>If you send the link in a chat, copy it into Safari or Chrome. Don't tap it in the chat: opening it in both places counts as two players.</p>
</body>
</html>`;
}


const EMBEDDED = {"html":"<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">\n<meta name=\"apple-mobile-web-app-title\" content=\"That's You\">\n<meta name=\"theme-color\" content=\"#2b1230\">\n<meta name=\"format-detection\" content=\"telephone=no\">\n<title>That's You! controller</title>\n<link rel=\"manifest\" href=\"manifest.webmanifest\">\n<link rel=\"icon\" href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23ff6f61'/%3E%3Ccircle cx='11' cy='13' r='2.5' fill='%232b1230'/%3E%3Ccircle cx='21' cy='13' r='2.5' fill='%232b1230'/%3E%3Cpath d='M8 19q8 9 16 0' stroke='%232b1230' stroke-width='3' fill='none' stroke-linecap='round'/%3E%3C/svg%3E\">\n<style>:root {\n  --bg: #2b1230; --panel: #43204a; --card: #55295d; --text: #fff6ea; --soft: #dcc3dc;\n  --accent: #ffc93c; --coral: #ff6f61; --ink: #2b1230;\n  color-scheme: dark;\n}\n* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }\n[hidden] { display: none !important; }\nhtml, body { margin: 0; height: 100%; overflow: hidden; overscroll-behavior: none; background: var(--bg); color: var(--text); }\nbody { position: fixed; inset: 0; font: 500 17px/1.4 ui-rounded, \"SF Pro Rounded\", system-ui, -apple-system, Roboto, sans-serif; -webkit-text-size-adjust: 100%; }\nbutton, input, textarea { font: inherit; color: inherit; }\nbutton { border: 0; cursor: pointer; touch-action: manipulation; -webkit-user-select: none; user-select: none; }\nbutton:focus-visible { outline: 3px solid var(--text); outline-offset: 2px; }\nh1, h2, p { margin: 0; overflow-wrap: anywhere; text-wrap: balance; }\nh1 { font-size: 27px; line-height: 1.15; font-weight: 800; }\nh2 { font-size: 18px; font-weight: 700; }\nh2:empty, p:empty { display: none; }\n\n#app { height: 100%; display: flex; flex-direction: column; padding: env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);\n  background: radial-gradient(120% 60% at 50% 0, #552356 0, var(--bg) 70%); }\n.top { flex: none; display: flex; justify-content: space-between; align-items: center; min-height: 44px; padding: 0 16px; }\n.brand { min-height: 44px; padding: 0; background: none; font-size: 18px; font-weight: 800; color: var(--accent); }\n.leave { min-height: 44px; margin-right: -10px; padding: 0 10px; background: none; color: var(--soft); font-size: 15px; }\n.banner { flex: none; padding: 6px 16px; background: var(--accent); color: var(--ink); text-align: center; font-weight: 700; font-size: 15px; }\n.stage { flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 8px 16px calc(16px + env(safe-area-inset-bottom)); }\n.stage.full { overflow: hidden; }\n.stage.with-dock { padding-bottom: 0; }\n.stage > * { max-width: 480px; margin: 0 auto; animation: enter .22s ease-out; }\n.stage.full > * { animation: none; }\n@keyframes enter { from { opacity: 0; transform: translateY(8px); } }\n\n.big, .quiet { display: block; width: 100%; min-height: 58px; padding: 10px 18px; border-radius: 18px; font-weight: 800; font-size: 19px; }\n.big { background: var(--coral); color: #2b0a12; box-shadow: 0 4px 0 #b83f37; }\n.big:active { transform: translateY(3px); box-shadow: 0 1px 0 #b83f37; }\n.big:disabled { background: var(--panel); color: var(--soft); box-shadow: none; transform: none; }\n.quiet { min-height: 50px; background: var(--panel); font-size: 16px; font-weight: 700; }\n.hint { font-size: 15px; color: var(--soft); }\n\n.center { min-height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; text-align: center; }\n.center .big { max-width: 320px; margin-top: 12px; }\n.center .quiet { max-width: 320px; }\n.emoji { font-size: 76px; line-height: 1.1; }\n.busy { animation: nod 1.2s ease-in-out infinite alternate; }\n@keyframes nod { from { transform: rotate(-7deg); } to { transform: rotate(7deg); } }\n\n.lobby, .profile, .text-entry, .photo { display: flex; flex-direction: column; gap: 14px; }\n.lobby { padding-top: 16px; }\n.error { padding: 12px 14px; border-radius: 14px; background: #7a1f2b; }\n.console { display: flex; align-items: center; gap: 14px; width: 100%; min-height: 76px; padding: 10px 16px; border-radius: 18px; background: var(--card); text-align: left; }\n.console:active { background: var(--panel); }\n.console-icon { font-size: 34px; }\n.console-text { display: flex; flex-direction: column; min-width: 0; overflow-wrap: anywhere; }\n.console-text small { color: var(--soft); font-size: 15px; }\n\n.field { width: 100%; min-height: 56px; padding: 12px 16px; border: 2px solid transparent; border-radius: 16px; background: var(--text); color: var(--ink); font-size: 20px; font-weight: 700; outline: none; -webkit-appearance: none; }\n.field:focus { border-color: var(--accent); }\n.field::placeholder { color: #7a607a; }\n.area { resize: none; }\n.cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }\n.pcard { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 0; min-height: 78px; padding: 6px 2px; border-radius: 14px; background: var(--card); border-bottom: 5px solid var(--tint); font-size: 13px; font-weight: 700; }\n.pcard-emoji { font-size: 30px; line-height: 1.15; }\n.pcard[aria-pressed=\"true\"] { background: var(--accent); color: var(--ink); }\n.selfie { display: flex; flex-direction: column; align-items: center; gap: 10px; }\n.selfie .m-take { min-height: 110px; }\n.polaroid { width: min(56%, 220px); aspect-ratio: 3 / 4; object-fit: cover; border: 8px solid #fff; border-bottom-width: 26px; border-radius: 4px; transform: rotate(-2deg); }\n.dock { position: sticky; bottom: 0; margin: 0 -16px; padding: 18px 16px calc(16px + env(safe-area-inset-bottom)); background: linear-gradient(transparent, var(--bg) 28%); }\n\n.answer { height: 100%; display: flex; flex-direction: column; gap: 10px; }\n.question { flex: none; max-height: 24%; overflow-y: auto; font-size: 20px; text-align: center; }\n.choices { flex: 1; min-height: 0; display: grid; gap: 10px; }\n.two { grid-template-columns: 1fr 1fr; grid-auto-rows: minmax(0, 1fr); }\n.three { grid-template-columns: 1fr 1fr 1fr; grid-auto-rows: minmax(0, 1fr); }\n.texts { grid-auto-rows: minmax(56px, max-content); align-content: center; align-content: safe center; overflow-y: auto; padding: 4px; }\n.choice { position: relative; min-width: 0; min-height: 0; padding: 0; overflow: hidden; border-radius: 18px; background: var(--card); }\n.choice img { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }\n.fill { object-fit: cover; }\n.fit { object-fit: contain; }\n.initial { position: absolute; inset: 0; display: grid; place-items: center; background: var(--tint); color: var(--ink); font-size: 54px; font-weight: 800; }\n.choice-name { position: absolute; left: 0; right: 0; bottom: 0; padding: 5px 6px; background: var(--text); color: var(--ink); font-weight: 800; font-size: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n.texts .choice { padding: 12px 14px; text-align: left; border-left: 8px solid var(--tint); }\n.choice-text { overflow-wrap: anywhere; font-weight: 700; }\n.choice[aria-pressed=\"true\"] { box-shadow: 0 0 0 5px var(--accent); }\n.choice[aria-pressed=\"true\"] .choice-name, .texts .choice[aria-pressed=\"true\"] { background: var(--accent); color: var(--ink); }\n.answer-foot { flex: none; display: flex; flex-direction: column; gap: 10px; padding-bottom: 4px; }\n.joker { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 48px; border-radius: 16px; background: var(--panel); font-weight: 700; }\n.joker[aria-checked=\"true\"] { background: var(--accent); color: var(--ink); }\n.joker:disabled { opacity: .6; }\n\n.photo { text-align: center; }\n.photo h1 { font-size: 23px; }\n.shoot { display: flex; justify-content: center; }\n.target { align-self: center; width: min(46%, 190px); aspect-ratio: 3 / 4; object-fit: cover; border-radius: 12px; border: 4px solid #fff; }\n.draw { height: 100%; }\n\n.overlay { position: fixed; inset: 0; z-index: 10; display: grid; place-items: center; padding: 24px; background: rgba(24, 8, 28, .86); }\n.dialog { width: 100%; max-width: 340px; display: flex; flex-direction: column; gap: 12px; padding: 22px; border-radius: 24px; background: var(--card); text-align: center; }\n.dialog h2 { font-size: 23px; }\n.dialog .quiet { background: var(--bg); }\n.debug { position: fixed; z-index: 20; left: 0; right: 0; bottom: 0; max-height: 45%; overflow: auto; margin: 0; padding: 8px 10px calc(8px + env(safe-area-inset-bottom)); background: rgba(0, 0, 0, .82); color: #b7f5c0; font: 11px/1.35 ui-monospace, Menlo, monospace; white-space: pre-wrap; pointer-events: none; }\n\n@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }\n\n/* Media module: photo and drawing screens */\n.m-photo, .m-draw, .m-photo *, .m-draw * { box-sizing: border-box; }\n.m-photo [hidden] { display: none !important; }\n\n.m-btn {\n  min-width: 40px; min-height: 40px; margin: 0; padding: 0 12px;\n  border: 0; border-radius: 10px;\n  background: var(--card, #2a2540); color: var(--text, #fff);\n  font: 600 15px/1.2 system-ui, -apple-system, sans-serif;\n  touch-action: manipulation; -webkit-tap-highlight-color: transparent;\n  -webkit-user-select: none; user-select: none;\n}\n.m-btn:disabled { opacity: .4; }\n.m-btn:focus-visible { outline: 3px solid var(--text, #fff); outline-offset: 1px; }\n.m-primary, .m-take { background: var(--accent, #ffcc33); color: #1a1626; }\n.m-danger { background: #c62828; color: #fff; }\n.m-icon { width: 24px; height: 24px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }\n\n.m-photo { position: relative; display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%; color: var(--text, #fff); }\n.m-file { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }\n.m-photo-frame { width: min(100%, 320px, 42vh); border-radius: 14px; overflow: hidden; background: var(--card, #2a2540); }\n.m-photo-img { display: block; width: 100%; aspect-ratio: 3 / 4; object-fit: cover; }\n.m-take { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; width: min(100%, 320px); min-height: 160px; font-size: 22px; }\n.m-take .m-icon { width: 56px; height: 56px; }\n.m-note { margin: 0; font-size: 15px; text-align: center; }\n.m-note:empty { display: none; }\n.m-actions { display: flex; gap: 10px; width: min(100%, 320px); }\n.m-actions .m-btn { flex: 1; min-height: 52px; font-size: 17px; }\n\n.m-draw {\n  display: flex; flex-direction: column; gap: 6px; width: 100%; height: 100%;\n  color: var(--text, #fff); overflow: hidden;\n  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none;\n}\n.m-draw-top { position: relative; flex: none; display: flex; align-items: center; gap: 6px; min-height: 40px; }\n.m-instruction {\n  flex: 1; min-width: 0; margin: 0; font: 600 14px/1.2 system-ui, -apple-system, sans-serif;\n  overflow-wrap: anywhere; overflow: hidden;\n  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3;\n}\n.m-instruction.m-open { -webkit-line-clamp: unset; }\n.m-clear { min-width: 62px; padding: 0 8px; }\n.m-stage { flex: 1 1 0; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; touch-action: none; }\n.m-board { position: relative; flex: none; background: #fff; border-radius: 6px; overflow: hidden; }\n.m-layer { position: absolute; left: 0; top: 0; width: 100%; height: 100%; display: block; touch-action: none; }\n.m-ink { cursor: crosshair; }\n.m-palette, .m-tools { flex: none; display: grid; grid-template-columns: repeat(7, minmax(40px, 1fr)); gap: 2px 4px; }\n.m-tool, .m-swatch { display: flex; align-items: center; justify-content: center; padding: 0; }\n.m-tool { min-height: 44px; }\n.m-swatch { background: transparent; }\n.m-dot { width: 30px; height: 30px; border-radius: 50%; border: 2px solid rgba(255, 255, 255, .55); }\n.m-swatch.m-on .m-dot { width: 38px; height: 38px; border: 4px solid var(--accent, #ffcc33); }\n.m-tool.m-on { background: var(--accent, #ffcc33); color: #1a1626; }\n.m-size { border-radius: 50%; background: currentColor; }\n.m-size-0 { width: 6px; height: 6px; }\n.m-size-1 { width: 13px; height: 13px; }\n.m-size-2 { width: 23px; height: 23px; }\n\n/* Short screens: one scrolling colour row leaves more room to draw. */\n@media (max-height: 500px) {\n  .m-palette { display: flex; overflow-x: auto; -webkit-overflow-scrolling: touch; }\n  .m-swatch { flex: 0 0 40px; touch-action: pan-x; }\n}\n\n/* Photo effects */\n.fx-row { flex: none; display: flex; gap: 8px; width: 100%; max-width: 100%; padding: 4px 2px 6px; overflow-x: auto; -webkit-overflow-scrolling: touch; touch-action: pan-x; }\n.fx { flex: none; width: 72px; padding: 0; border: 0; border-radius: 10px; background: none; color: var(--text, #fff); font: 600 11px/1.2 system-ui, -apple-system, sans-serif; text-align: center; }\n.fx canvas { display: block; width: 72px; height: 72px; margin-bottom: 4px; object-fit: cover; border-radius: 10px; border: 3px solid transparent; }\n.fx[aria-pressed=\"true\"] canvas { border-color: var(--accent, #ffcc33); }\n.fx:disabled { opacity: .5; }\n</style>\n</head>\n<body>\n<div id=\"app\"></div>\n<script>\n(function () {\n'use strict';\n// WebSocket link to the relay. It reconnects by itself; the relay keeps the game\n// connection to the console open while the phone is away and replays what was missed.\nconst Net = (() => {\n  let ws = null;\n  let started = false; // nothing connects before start()\n  let open = false;\n  let retry = 0;\n  let retryTimer = 0;\n  let lastPong = 0;\n  let pingTimer = 0;\n  const listeners = new Set();\n\n  // Only ever the relay that served this page.\n  function relayAddress() {\n    return location.host;\n  }\n\n  function wsUrl() {\n    return location.host ? `ws://${location.host}/ws` : null;\n  }\n\n  function emit(ev) {\n    for (const fn of listeners) {\n      try { fn(ev); } catch (e) { console.error(e); }\n    }\n  }\n\n  function connect() {\n    clearTimeout(retryTimer);\n    const url = wsUrl();\n    if (!url) {\n      emit({ op: 'norelay' });\n      return;\n    }\n    if (ws) drop();\n    let sock;\n    try {\n      sock = new WebSocket(url);\n    } catch (e) {\n      emit({ op: 'neterror', error: String(e.message || e) });\n      schedule();\n      return;\n    }\n    ws = sock;\n    sock.startedAt = Date.now();\n    sock.onopen = () => {\n      if (ws !== sock) return;\n      open = true;\n      retry = 0;\n      lastPong = Date.now();\n      emit({ op: 'open' });\n    };\n    sock.onmessage = (e) => {\n      if (ws !== sock) return;\n      lastPong = Date.now();\n      let msg;\n      try { msg = JSON.parse(e.data); } catch { return; }\n      if (msg.op === 'pong') return;\n      emit(msg);\n    };\n    sock.onclose = (e) => {\n      if (ws !== sock) return;\n      // Another tab on this phone took over; wake() reconnects if this one is shown again.\n      if (e.code === 4000 && document.hidden) {\n        drop();\n        return;\n      }\n      lost();\n    };\n    sock.onerror = () => {};\n  }\n\n  function drop() {\n    const old = ws;\n    ws = null;\n    open = false;\n    if (old) {\n      old.onopen = old.onmessage = old.onclose = old.onerror = null;\n      try { old.close(); } catch { /* already closed */ }\n    }\n  }\n\n  function lost() {\n    const wasOpen = open;\n    drop();\n    emit({ op: 'closed', wasOpen });\n    schedule();\n  }\n\n  function schedule() {\n    clearTimeout(retryTimer);\n    const delay = Math.min(5000, 500 * 2 ** Math.min(retry, 4));\n    retry++;\n    retryTimer = setTimeout(connect, document.hidden ? Math.max(delay, 3000) : delay);\n  }\n\n  function raw(obj) {\n    if (!ws || !open) return false;\n    try {\n      ws.send(JSON.stringify(obj));\n      return true;\n    } catch {\n      return false;\n    }\n  }\n\n  function heartbeat() {\n    clearInterval(pingTimer);\n    pingTimer = setInterval(() => {\n      if (!ws) return;\n      if (!open && Date.now() - ws.startedAt > 8000) {\n        lost();\n        return;\n      }\n      if (open && Date.now() - lastPong > 25000) {\n        lost();\n        return;\n      }\n      raw({ op: 'ping', t: Date.now() });\n    }, 8000);\n  }\n\n  // Phones freeze pages in the background and the socket often dies silently.\n  function wake() {\n    if (!started || document.hidden) return;\n    if (ws && !open && Date.now() - ws.startedAt < 6000) return;\n    if (!ws || !open) {\n      retry = 0;\n      connect();\n      return;\n    }\n    const before = lastPong;\n    raw({ op: 'ping', t: Date.now() });\n    setTimeout(() => {\n      if (ws && lastPong === before) lost();\n    }, 2500);\n  }\n\n  document.addEventListener('visibilitychange', wake);\n  window.addEventListener('pageshow', wake);\n  window.addEventListener('online', wake);\n\n  return {\n    start() {\n      started = true;\n      heartbeat();\n      connect();\n    },\n    reconnect() {\n      retry = 0;\n      connect();\n    },\n    on(fn) {\n      listeners.add(fn);\n      return () => listeners.delete(fn);\n    },\n    get open() { return open; },\n    get address() { return relayAddress(); },\n    raw,\n    // False when the link is down; app.js keeps what it sent and repeats it after the replay.\n    game(m) { return raw({ op: 'send', m }); },\n    image(guid, imgType, data) { return raw({ op: 'image', guid, imgType, data }); },\n  };\n})();\n\n// Funny-mirror effects for a photo that was already taken. Browsers only allow a live\n// camera picture on https pages, so the effect is picked after the shot.\nconst PhotoEffects = (() => {\n  const { abs, atan2, cos, sin, hypot, min, max, sign, PI } = Math;\n  const fold = (t) => { const m = ((t % 2) + 2) % 2; return m > 1 ? 2 - m : m; }; // 0..1..0\n\n  // For a point of the result, each effect returns the point of the photo to show there.\n  // x and y run from -1 to 1. a is height / width, so that circles stay round.\n  const EFFECTS = [\n    ['mirror', 'Mirror', (x, y) => [-abs(x), y]],\n    ['reflection', 'Reflection', (x, y) => [x, -abs(y)]],\n    ['warp', 'Wavy', (x, y) => [x + 0.09 * sin(y * 9), y + 0.05 * sin(x * 7)]],\n    ['bulge', 'Bulge', (x, y, a) => {\n      const r = min(1, hypot(x, y * a) / 0.95);\n      const k = 0.4 + 0.6 * r * r * (3 - 2 * r);\n      return [x * k, y * k];\n    }],\n    ['shrink', 'Shrink', (x, y, a) => {\n      const r = min(1, hypot(x, y * a) / 0.95);\n      const k = 1 + 0.9 * (1 - r) * (1 - r);\n      return [x * k, y * k];\n    }],\n    ['stretch', 'Stretch', (x, y) => [x, sign(y) * abs(y) ** 1.9]],\n    ['hourglass', 'Hourglass', (x, y) => [x * (1.5 - 0.85 * y * y), y]],\n    ['twist', 'Twist', (x, y, a) => {\n      const r = hypot(x, y * a);\n      const t = 2.2 * max(0, 1 - r) ** 2;\n      return [x * cos(t) - y * a * sin(t), (x * sin(t) + y * a * cos(t)) / a];\n    }],\n    ['kaleidoscope', 'Kaleidoscope', (x, y, a) => {\n      const r = hypot(x, y * a) * 0.75;\n      const t = fold(atan2(y * a, x) / (PI / 6)) * (PI / 6) - PI / 2;\n      return [r * cos(t), (r * sin(t)) / a];\n    }],\n    ['blocks', 'Blocks', (x, y, a) => {\n      const s = 2 / 28;\n      return [(Math.floor(x / s) + 0.5) * s, ((Math.floor((y * a) / s) + 0.5) * s) / a];\n    }],\n    ['grid', 'Grid', (x, y) => [(((x + 1) * 1.5) % 1) * 2 - 1, (((y + 1) * 1.5) % 1) * 2 - 1]],\n  ];\n  const LIST = [['none', 'No effect'], ...EFFECTS.map(([id, label]) => [id, label])];\n\n  // iOS keeps canvas memory until the canvas is shrunk.\n  function free(canvas) { if (canvas) canvas.width = canvas.height = 0; }\n\n  // Returns a new canvas of the same size; the given one stays as it was. If the effect\n  // cannot be made, the result is the plain photo: a photo must never get stuck here.\n  function apply(canvas, id) {\n    const w = canvas.width, h = canvas.height;\n    const out = document.createElement('canvas');\n    out.width = w;\n    out.height = h;\n    const ctx = out.getContext('2d');\n    ctx.drawImage(canvas, 0, 0);\n    const effect = EFFECTS.find((e) => e[0] === id);\n    if (effect) {\n      try { distort(canvas, ctx, effect[2]); } catch (e) { console.warn('photo effect failed', e); }\n    }\n    return out;\n  }\n\n  function distort(canvas, ctx, effect) {\n    const w = canvas.width, h = canvas.height;\n    const src = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;\n    const image = ctx.createImageData(w, h);\n    const dst = image.data;\n    const a = h / w;\n    for (let j = 0, o = 0; j < h; j++) {\n      const y = ((j + 0.5) / h) * 2 - 1;\n      for (let i = 0; i < w; i++, o += 4) {\n        const p = effect(((i + 0.5) / w) * 2 - 1, y, a);\n        const sx = min(w - 1, max(0, ((p[0] + 1) / 2) * w - 0.5));\n        const sy = min(h - 1, max(0, ((p[1] + 1) / 2) * h - 0.5));\n        const x0 = sx | 0, y0 = sy | 0;\n        const fx = sx - x0, fy = sy - y0;\n        const p00 = (y0 * w + x0) * 4;\n        const p01 = x0 < w - 1 ? p00 + 4 : p00;\n        const down = y0 < h - 1 ? w * 4 : 0;\n        for (let c = 0; c < 3; c++) {\n          const top = src[p00 + c] * (1 - fx) + src[p01 + c] * fx;\n          const low = src[p00 + down + c] * (1 - fx) + src[p01 + down + c] * fx;\n          dst[o + c] = top * (1 - fy) + low * fy;\n        }\n        dst[o + 3] = 255;\n      }\n    }\n    ctx.putImageData(image, 0, 0);\n  }\n\n  // A row of small previews, one per effect.\n  function picker(onPick) {\n    const row = document.createElement('div');\n    row.className = 'fx-row';\n    row.setAttribute('role', 'group');\n    row.setAttribute('aria-label', 'Photo effects');\n    const buttons = LIST.map(([id, label]) => {\n      const b = document.createElement('button');\n      b.type = 'button';\n      b.className = 'fx';\n      b.dataset.fx = id;\n      const name = document.createElement('span');\n      name.textContent = label;\n      b.append(document.createElement('canvas'), name);\n      b.addEventListener('click', () => { select(id); onPick(id); });\n      row.append(b);\n      return b;\n    });\n    function select(id) {\n      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.fx === id));\n    }\n    select('none');\n    return {\n      el: row,\n      select,\n      disable(on) { for (const b of buttons) b.disabled = on; },\n      preview(canvas) {\n        const small = document.createElement('canvas');\n        small.width = 72;\n        small.height = Math.round((72 * canvas.height) / canvas.width);\n        const ctx = small.getContext('2d');\n        ctx.imageSmoothingQuality = 'high';\n        ctx.drawImage(canvas, 0, 0, small.width, small.height);\n        for (const b of buttons) {\n          const old = b.firstChild;\n          b.replaceChild(apply(small, b.dataset.fx), old);\n          free(old);\n        }\n        free(small);\n      },\n    };\n  }\n\n  return { LIST, apply, picker, free };\n})();\n\n// Photo capture, drawing canvas and placeholder portraits. No dependencies.\nconst Media = (() => {\n  const MAX_BYTES = 63488; // the original app's own JPEG limit\n  const PHOTO_W = 480, PHOTO_H = 640;\n  const DRAW_W = 384, DRAW_H = 512;\n  const WORK_W = DRAW_W * 2, WORK_H = DRAW_H * 2;\n  const UNDO_LEVELS = 12;\n\n  // Index + 1 is the game's colour number, and bit (index + 1) of the bitmask.\n  const COLOURS = [\n    ['Black', '#000000'], ['Red', '#F33C2B'], ['Yellow', '#FFEB04'], ['Blue', '#203FE6'],\n    ['Pink', '#DCA48E'], ['Brown', '#724B2B'], ['Grey', '#8F9092'], ['Dark pink', '#B764A7'],\n    ['Green', '#00A451'], ['Purple', '#672D87'], ['Orange', '#F5921B'], ['White', '#FFFFFF'],\n    ['Khaki', '#A2774B'], ['Turquoise', '#14DAFF'],\n  ];\n  // Diameters in working pixels (768 wide), from the original's S/M/L sizes.\n  const SIZES = { brush: [10, 32, 70], eraser: [20, 45, 90], spray: [27, 45, 102] };\n\n  const ICONS = {\n    brush: ['M4 20c3 0 5-1 5-4l-2-2c-2 0-3 1-3 6z', 'M9 14L19 4l2 2-10 10'],\n    spray: ['M8 10h7v11H8z', 'M10 10V6h3v4', 'M17 5h.01M20 3h.01M20 7h.01'],\n    eraser: ['M4 15L14 5l6 6-9 9H8z', 'M9 10l6 6', 'M11 20h9'],\n    undo: ['M8 5L4 9l4 4', 'M4 9h10a5 5 0 010 10H9'],\n    camera: ['M3 8h4l2-3h6l2 3h4v12H3z', 'M12 10a3.5 3.5 0 100 7 3.5 3.5 0 000-7z'],\n  };\n\n  function el(tag, cls, text) {\n    const n = document.createElement(tag);\n    if (cls) n.className = cls;\n    if (text != null) n.textContent = text;\n    return n;\n  }\n\n  function button(cls, text, onClick) {\n    const b = el('button', 'm-btn ' + (cls || ''), text);\n    b.type = 'button';\n    b.addEventListener('click', onClick);\n    return b;\n  }\n\n  function icon(name) {\n    const ns = 'http://www.w3.org/2000/svg';\n    const svg = document.createElementNS(ns, 'svg');\n    svg.setAttribute('viewBox', '0 0 24 24');\n    svg.setAttribute('class', 'm-icon');\n    svg.setAttribute('aria-hidden', 'true');\n    for (const d of ICONS[name]) {\n      const p = document.createElementNS(ns, 'path');\n      p.setAttribute('d', d);\n      svg.appendChild(p);\n    }\n    return svg;\n  }\n\n  function makeCanvas(w, h) {\n    const c = document.createElement('canvas');\n    c.width = w;\n    c.height = h;\n    return c;\n  }\n\n  // iOS keeps canvas memory until the canvas is shrunk.\n  function freeCanvas(c) { c.width = c.height = 0; }\n\n  function byteLength(b64) {\n    return b64.length / 4 * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);\n  }\n\n  function toJpeg(canvas) {\n    let out = '';\n    for (const q of [0.75, 0.65, 0.55, 0.45, 0.35, 0.25, 0.15, 0.05]) {\n      out = canvas.toDataURL('image/jpeg', q).split(',')[1];\n      if (byteLength(out) <= MAX_BYTES) break;\n    }\n    return out;\n  }\n\n  const dataUrl = (b64) => 'data:image/jpeg;base64,' + b64;\n\n  function loadImage(src) {\n    return new Promise((resolve, reject) => {\n      const img = new Image();\n      img.onload = () => resolve(img);\n      img.onerror = () => reject(new Error('image could not be read'));\n      img.src = src;\n    });\n  }\n\n  // Centre-crops the source to fill the whole canvas.\n  function drawCover(ctx, src, w, h) {\n    const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;\n    const s = Math.max(w / sw, h / sh);\n    ctx.imageSmoothingEnabled = true;\n    ctx.imageSmoothingQuality = 'high';\n    ctx.drawImage(src, (w - sw * s) / 2, (h - sh * s) / 2, sw * s, sh * s);\n  }\n\n  // <img> applies EXIF orientation on iOS 13.4+ and Chrome 81+.\n  async function fileToCanvas(file) {\n    const url = URL.createObjectURL(file);\n    let src;\n    try {\n      try {\n        src = await loadImage(url);\n      } catch (e) {\n        if (!window.createImageBitmap) throw e;\n        src = await createImageBitmap(file, { imageOrientation: 'from-image' });\n      }\n      const c = makeCanvas(PHOTO_W, PHOTO_H);\n      const ctx = c.getContext('2d');\n      ctx.fillStyle = '#fff';\n      ctx.fillRect(0, 0, PHOTO_W, PHOTO_H);\n      drawCover(ctx, src, PHOTO_W, PHOTO_H);\n      return c;\n    } finally {\n      URL.revokeObjectURL(url);\n      if (src && src.close) src.close();\n    }\n  }\n\n  function guid() {\n    const b = crypto.getRandomValues(new Uint8Array(16));\n    b[6] = (b[6] & 0x0f) | 0x40;\n    b[8] = (b[8] & 0x3f) | 0x80;\n    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');\n    return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');\n  }\n\n  function photo(root, opts) {\n    let shot = null, plain = null; // the JPEG to send, and the photo without effects\n    let destroyed = false, busy = false, confirmed = false;\n\n    const wrap = el('div', 'm-photo');\n    const input = el('input', 'm-file');\n    input.type = 'file';\n    input.accept = 'image/*';\n    input.setAttribute('capture', opts.facing || 'user');\n    input.tabIndex = -1;\n    input.setAttribute('aria-hidden', 'true');\n\n    const frame = el('div', 'm-photo-frame');\n    const preview = el('img', 'm-photo-img');\n    preview.alt = 'Your photo';\n    frame.appendChild(preview);\n\n    const open = () => { if (!busy && !confirmed) input.click(); };\n    const take = button('m-take', null, open);\n    take.append(icon('camera'), el('span', null, 'Take photo'));\n    const note = el('p', 'm-note');\n    note.setAttribute('role', 'status');\n    const actions = el('div', 'm-actions');\n    const retake = button('m-secondary', 'Retake', open);\n    const use = button('m-primary', opts.confirmText || 'Use photo', () => {\n      if (busy || confirmed || !shot) return;\n      confirmed = true;\n      render();\n      if (opts.onConfirm) opts.onConfirm(shot);\n    });\n    actions.append(retake, use);\n    const effects = PhotoEffects.picker((id) => {\n      if (!plain || confirmed) return;\n      const c = PhotoEffects.apply(plain, id);\n      shot = toJpeg(c);\n      freeCanvas(c);\n      render();\n    });\n    wrap.append(input, frame, effects.el, take, note, actions);\n    root.appendChild(wrap);\n\n    function render() {\n      frame.hidden = actions.hidden = effects.el.hidden = !shot;\n      effects.disable(busy || confirmed);\n      take.hidden = !!shot;\n      if (shot) preview.src = dataUrl(shot);\n      take.disabled = retake.disabled = use.disabled = busy || confirmed;\n    }\n\n    input.addEventListener('change', async () => {\n      const file = input.files && input.files[0];\n      if (!file || busy || confirmed) return;\n      busy = true;\n      note.textContent = 'Preparing photo…';\n      render();\n      let next = null;\n      try { next = await fileToCanvas(file); } catch (e) { /* reported below */ }\n      if (destroyed) return;\n      busy = false;\n      input.value = ''; // so picking the same file again still fires change\n      note.textContent = next ? '' : 'That photo could not be read. Please try again.';\n      if (next) {\n        if (plain) freeCanvas(plain);\n        plain = next;\n        shot = toJpeg(plain);\n        effects.select('none');\n        try { effects.preview(plain); } catch (e) { console.warn('no effect previews', e); }\n      }\n      render();\n      if (next && opts.onShot) opts.onShot();\n    });\n\n    render();\n    return {\n      current: () => shot,\n      destroy() {\n        destroyed = true;\n        if (plain) freeCanvas(plain);\n        plain = null;\n        wrap.remove();\n      },\n    };\n  }\n\n  function drawing(root, opts) {\n    const bg = makeCanvas(WORK_W, WORK_H), ink = makeCanvas(WORK_W, WORK_H);\n    const bgCtx = bg.getContext('2d'), ctx = ink.getContext('2d');\n    bg.className = 'm-layer';\n    ink.className = 'm-layer m-ink';\n    const undoStack = []; // {canvas, colours}\n    let tool = 'brush', size = 1, colour = 1, colours = 0;\n    let stroke = null, sprayTimer = 0, clearTimer = 0, bgToken = 0;\n    let destroyed = false, confirmed = false;\n\n    // ---- layout\n    const wrap = el('div', 'm-draw');\n    const top = el('div', 'm-draw-top');\n    const text = el('p', 'm-instruction', opts.instruction || '');\n    text.addEventListener('click', () => text.classList.toggle('m-open'));\n    const clearBtn = button('m-secondary m-clear', 'Clear', onClear);\n    const doneBtn = button('m-primary m-done', 'Done', () => {\n      if (confirmed) return;\n      endStroke();\n      confirmed = true;\n      doneBtn.disabled = true;\n      const r = exportDrawing();\n      if (opts.onConfirm) opts.onConfirm(r.data, r.colours);\n    });\n    top.append(text, clearBtn, doneBtn);\n\n    const stage = el('div', 'm-stage');\n    const board = el('div', 'm-board');\n    board.append(bg, ink);\n    stage.appendChild(board);\n\n    const palette = el('div', 'm-palette');\n    const swatches = COLOURS.map(([name, hex], i) => {\n      const b = button('m-swatch', null, () => {\n        colour = i + 1;\n        if (tool === 'eraser') tool = 'brush';\n        renderTools();\n      });\n      b.setAttribute('aria-label', name);\n      const dot = el('span', 'm-dot');\n      dot.style.backgroundColor = hex;\n      b.appendChild(dot);\n      palette.appendChild(b);\n      return b;\n    });\n\n    const tools = el('div', 'm-tools');\n    const toolBtns = ['brush', 'spray', 'eraser'].map((name) => {\n      const b = button('m-tool', null, () => { tool = name; renderTools(); });\n      b.setAttribute('aria-label', name[0].toUpperCase() + name.slice(1));\n      b.appendChild(icon(name));\n      tools.appendChild(b);\n      return [name, b];\n    });\n    const sizeBtns = ['Small', 'Medium', 'Large'].map((name, i) => {\n      const b = button('m-tool', null, () => { size = i; renderTools(); });\n      b.setAttribute('aria-label', name);\n      b.appendChild(el('span', 'm-size m-size-' + i));\n      tools.appendChild(b);\n      return b;\n    });\n    const undoBtn = button('m-tool', null, undo);\n    undoBtn.setAttribute('aria-label', 'Undo');\n    undoBtn.appendChild(icon('undo'));\n    tools.appendChild(undoBtn);\n\n    wrap.append(top, stage, palette, tools);\n    root.appendChild(wrap);\n\n    function renderTools() {\n      const on = (b, v) => {\n        b.classList.toggle('m-on', v);\n        b.setAttribute('aria-pressed', String(v));\n      };\n      for (const [name, b] of toolBtns) on(b, tool === name);\n      sizeBtns.forEach((b, i) => on(b, size === i));\n      swatches.forEach((b, i) => on(b, colour === i + 1 && tool !== 'eraser'));\n      undoBtn.disabled = !undoStack.length;\n    }\n\n    // Only CSS size changes here; the canvases keep their pixels.\n    function fit() {\n      if (destroyed) return;\n      wrap.style.height = '';\n      const room = window.innerHeight - Math.max(0, wrap.getBoundingClientRect().top);\n      // The host gave no usable height, or more than the screen shows.\n      if (stage.clientHeight < 120 || wrap.offsetHeight > room + 1) {\n        wrap.style.height = Math.max(300, room) + 'px';\n      }\n      const w = Math.floor(Math.min(stage.clientWidth, stage.clientHeight * 3 / 4));\n      board.style.width = w + 'px';\n      board.style.height = Math.floor(w * 4 / 3) + 'px';\n    }\n\n    // ---- undo and clear\n    function snapshot() {\n      const c = undoStack.length >= UNDO_LEVELS\n        ? undoStack.shift().canvas : makeCanvas(WORK_W, WORK_H);\n      const cx = c.getContext('2d');\n      cx.clearRect(0, 0, WORK_W, WORK_H);\n      cx.drawImage(ink, 0, 0);\n      undoStack.push({ canvas: c, colours });\n      renderTools();\n    }\n\n    function undo() {\n      endStroke();\n      const last = undoStack.pop();\n      if (!last) return;\n      ctx.globalCompositeOperation = 'source-over';\n      ctx.clearRect(0, 0, WORK_W, WORK_H);\n      ctx.drawImage(last.canvas, 0, 0);\n      colours = last.colours;\n      freeCanvas(last.canvas);\n      renderTools();\n    }\n\n    function resetClear() {\n      clearTimeout(clearTimer);\n      clearTimer = 0;\n      clearBtn.textContent = 'Clear';\n      clearBtn.classList.remove('m-danger');\n    }\n\n    function onClear() {\n      endStroke();\n      if (!clearTimer) {\n        clearBtn.textContent = 'Sure?';\n        clearBtn.classList.add('m-danger');\n        clearTimer = setTimeout(resetClear, 2500);\n        return;\n      }\n      resetClear();\n      snapshot();\n      ctx.clearRect(0, 0, WORK_W, WORK_H);\n      colours = 0;\n    }\n\n    // ---- strokes\n    function point(e) {\n      const r = stroke.rect;\n      return {\n        x: (e.clientX - r.left) * WORK_W / r.width,\n        y: (e.clientY - r.top) * WORK_H / r.height,\n      };\n    }\n\n    function sprayAt(p) {\n      const radius = stroke.width / 2;\n      const n = Math.round(10 + radius / 1.5);\n      for (let i = 0; i < n; i++) {\n        const a = Math.random() * Math.PI * 2, d = radius * Math.sqrt(Math.random());\n        const s = 2 + Math.random() * 2.5;\n        ctx.fillRect(p.x + Math.cos(a) * d - s / 2, p.y + Math.sin(a) * d - s / 2, s, s);\n      }\n    }\n\n    function extend(p) {\n      const s = stroke, dx = p.x - s.last.x, dy = p.y - s.last.y;\n      const dist = Math.hypot(dx, dy);\n      if (s.tool === 'spray') {\n        const step = s.width / 5;\n        if (dist < step) return;\n        const n = Math.floor(dist / step);\n        for (let i = 1; i <= n; i++) sprayAt({ x: s.last.x + dx * i / n, y: s.last.y + dy * i / n });\n        s.last = p;\n        return;\n      }\n      if (dist < 1.5) return;\n      // Curve through the midpoints, using the sampled points as controls.\n      const mid = { x: s.last.x + dx / 2, y: s.last.y + dy / 2 };\n      ctx.beginPath();\n      ctx.moveTo(s.mid.x, s.mid.y);\n      ctx.quadraticCurveTo(s.last.x, s.last.y, mid.x, mid.y);\n      ctx.stroke();\n      s.last = p;\n      s.mid = mid;\n    }\n\n    function onDown(e) {\n      e.preventDefault();\n      if (stroke || confirmed || (e.pointerType === 'mouse' && e.button !== 0)) return;\n      if (clearTimer) resetClear();\n      snapshot();\n      stroke = {\n        id: e.pointerId, tool, width: SIZES[tool][size], rect: ink.getBoundingClientRect(),\n      };\n      try { ink.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }\n      const p = stroke.last = stroke.mid = point(e);\n      ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over';\n      ctx.strokeStyle = ctx.fillStyle = COLOURS[colour - 1][1];\n      ctx.lineWidth = stroke.width;\n      ctx.lineCap = ctx.lineJoin = 'round';\n      if (tool !== 'eraser') colours |= 1 << colour;\n      if (tool === 'spray') {\n        sprayAt(p);\n        sprayTimer = setInterval(() => { if (stroke) sprayAt(stroke.last); }, 40);\n      } else {\n        ctx.beginPath();\n        ctx.arc(p.x, p.y, stroke.width / 2, 0, Math.PI * 2);\n        ctx.fill();\n      }\n    }\n\n    function onMove(e) {\n      if (!stroke || e.pointerId !== stroke.id) return;\n      e.preventDefault();\n      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [];\n      for (const ev of events.length ? events : [e]) extend(point(ev));\n    }\n\n    function endStroke() {\n      if (!stroke) return;\n      clearInterval(sprayTimer);\n      if (stroke.tool !== 'spray') {\n        ctx.beginPath();\n        ctx.moveTo(stroke.mid.x, stroke.mid.y);\n        ctx.lineTo(stroke.last.x, stroke.last.y);\n        ctx.stroke();\n      }\n      stroke = null;\n      ctx.globalCompositeOperation = 'source-over';\n    }\n\n    function onUp(e) {\n      if (!stroke || e.pointerId !== stroke.id) return;\n      if (e.type === 'pointerup') extend(point(e));\n      endStroke();\n    }\n\n    ink.addEventListener('pointerdown', onDown);\n    ink.addEventListener('pointermove', onMove);\n    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) ink.addEventListener(t, onUp);\n    // iOS Safari still scrolls, pinches or shows the loupe without these.\n    const block = (e) => { if (e.cancelable) e.preventDefault(); };\n    for (const t of ['touchstart', 'touchmove']) stage.addEventListener(t, block, { passive: false });\n    wrap.addEventListener('gesturestart', block);\n    wrap.addEventListener('contextmenu', block);\n\n    // ---- background and export\n    function blankBackground() {\n      bgCtx.fillStyle = '#fff';\n      bgCtx.fillRect(0, 0, WORK_W, WORK_H);\n    }\n\n    // Resolves to true once shown; a later call wins over an earlier one.\n    async function setBackground(b64) {\n      const token = ++bgToken;\n      if (!b64) { blankBackground(); return true; }\n      try {\n        const img = await loadImage(dataUrl(b64));\n        if (destroyed || token !== bgToken) return false;\n        blankBackground();\n        drawCover(bgCtx, img, WORK_W, WORK_H);\n        return true;\n      } catch (e) {\n        return false;\n      }\n    }\n\n    function exportDrawing() {\n      const c = makeCanvas(DRAW_W, DRAW_H), cx = c.getContext('2d');\n      cx.imageSmoothingQuality = 'high';\n      cx.drawImage(bg, 0, 0, DRAW_W, DRAW_H);\n      cx.drawImage(ink, 0, 0, DRAW_W, DRAW_H);\n      const data = toJpeg(c);\n      freeCanvas(c);\n      return { data, colours };\n    }\n\n    blankBackground();\n    if (opts.background) setBackground(opts.background);\n    renderTools();\n    fit();\n    const observer = window.ResizeObserver ? new ResizeObserver(fit) : null;\n    if (observer) observer.observe(stage);\n    window.addEventListener('resize', fit);\n\n    return {\n      setBackground,\n      export: exportDrawing,\n      destroy() {\n        if (destroyed) return;\n        endStroke();\n        destroyed = true;\n        clearTimeout(clearTimer);\n        if (observer) observer.disconnect();\n        window.removeEventListener('resize', fit);\n        wrap.remove();\n        [bg, ink, ...undoStack.map((u) => u.canvas)].forEach(freeCanvas);\n        undoStack.length = 0;\n      },\n    };\n  }\n\n  function placeholder(name, seed) {\n    const label = String(name || '').trim();\n    let h = 2166136261;\n    for (const ch of String(seed == null ? label : seed)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;\n    const hue = h % 360;\n    const c = makeCanvas(PHOTO_W, PHOTO_H), x = c.getContext('2d');\n    const disc = (cx, cy, r, fill) => {\n      x.fillStyle = fill;\n      x.beginPath();\n      x.arc(cx, cy, r, 0, Math.PI * 2);\n      x.fill();\n    };\n    x.fillStyle = `hsl(${hue}, 65%, 45%)`;\n    x.fillRect(0, 0, PHOTO_W, PHOTO_H);\n    disc(240, 270, 170, `hsl(${(hue + 40) % 360}, 85%, 78%)`);\n    disc(180, 235, 20, '#222');\n    disc(300, 235, 20, '#222');\n    x.strokeStyle = '#222';\n    x.lineWidth = 14;\n    x.lineCap = 'round';\n    x.beginPath();\n    x.arc(240, 275, 85, Math.PI * 0.15, Math.PI * 0.85);\n    x.stroke();\n    x.fillStyle = '#fff';\n    x.font = 'bold 130px sans-serif';\n    x.textAlign = 'center';\n    x.textBaseline = 'middle';\n    x.fillText((Array.from(label)[0] || '?').toUpperCase(), 240, 545);\n    const out = toJpeg(c);\n    freeCanvas(c);\n    return out;\n  }\n\n  return { guid, photo, drawing, placeholder };\n})();\n\n// Draws the screen for the current state. A screen is only rebuilt when its key changes,\n// so a half-made drawing or text survives everything that does not concern it.\nconst Screens = (() => {\n  const CARDS = [\n    ['Artist', '🎨', '#ff6f61'], ['Caregiver', '🧸', '#f7a072'], ['Everyman', '👋', '#7fb069'], ['Explorer', '🧭', '#2a9d8f'],\n    ['Hero', '🦸', '#e63946'], ['Innocent', '😇', '#8ecae6'], ['Joker', '🤡', '#b565d9'], ['Lover', '💘', '#ff5d8f'],\n    ['Magician', '🎩', '#5e60ce'], ['Rebel', '🎸', '#6c757d'], ['Ruler', '👑', '#e0a100'], ['Sage', '🦉', '#8d6e63'],\n  ];\n  const TINTS = ['#ff6f61', '#ffc93c', '#4ecdc4', '#b565d9', '#7fb069', '#5aa9e6'];\n\n  let stage, banner, overlay, debugBox, leaveButton;\n  let current = { key: null, cleanup: null, onImage: null };\n  let overlayKey = null;\n\n  function h(tag, cls, ...kids) {\n    const n = document.createElement(tag);\n    if (cls) n.className = cls;\n    for (const k of kids) if (k != null && k !== false) n.append(k);\n    return n;\n  }\n  function btn(cls, label, onClick) {\n    const b = h('button', cls, label);\n    b.type = 'button';\n    b.addEventListener('click', onClick);\n    return b;\n  }\n  const act = () => App.actions;\n  const src = (b64) => 'data:image/jpeg;base64,' + b64;\n  function picture(b64, cls, alt) {\n    const img = h('img', cls);\n    img.alt = alt || '';\n    img.draggable = false;\n    if (b64) img.src = src(b64);\n    return img;\n  }\n\n  function init(root) {\n    let taps = [];\n    const title = btn('brand', \"That's You!\", () => {\n      const now = Date.now();\n      taps = taps.filter((t) => now - t < 3000).concat(now);\n      if (taps.length >= 5) { taps = []; act().toggleDebug(); }\n    });\n    leaveButton = btn('leave', 'Leave', () => act().askLeave(true));\n    banner = h('div', 'banner', 'Reconnecting…');\n    banner.setAttribute('role', 'status');\n    stage = h('main', 'stage');\n    overlay = h('div', 'overlay');\n    debugBox = h('pre', 'debug');\n    root.append(h('header', 'top', title, leaveButton), banner, stage, overlay, debugBox);\n  }\n\n  // ---------------------------------------------------------------- which screen\n\n  function pick(S) {\n    const st = S.status.state;\n    if (st !== 'connected') {\n      if (S.net === 'closed') return ['offline', offline];\n      if (st === 'connecting' || st === 'starting') {\n        return [`wait:${st}`, () => message('📺', st === 'connecting' ? 'Joining the game…' : 'Getting ready…', '', true)];\n      }\n      return [`lobby:${st}:${S.status.error}:${S.searching}:${JSON.stringify(S.consoles)}`, lobby];\n    }\n    const g = S.g;\n    const c = g.cmd;\n    if (c ? c.action === 31 && !c.sent.profile : !g.profileSent && !g.rejoined) {\n      return S.submitted ? ['submitted', submitted] : ['profile', profileForm];\n    }\n    if (!c || c.action === 31) {\n      const text = g.rejoined && !g.profileSent ? 'You will rejoin the game at the next question.' : 'Waiting for the others. Watch the TV.';\n      return [`joined:${text}`, () => message('🎉', \"You're in!\", text)];\n    }\n    const sent = !!c.sent[App.REPLY[c.action]];\n    if (c.action === 3) {\n      if (sent && !(c.m.jokersEnabled && !c.sent.joker && g.jokers > 0)) return [`${c.key}:done`, lookAtTv];\n      const cards = App.choices(c);\n      const data = cards.map((x) => [x.value, x.label, x.text, x.guid, !!x.image]);\n      return [`${c.key}:${sent}:${g.jokers}:${JSON.stringify(data)}:${questionText(S, c)}`, () => answer(S, c, cards, sent)];\n    }\n    if (sent) return [`${c.key}:done`, lookAtTv];\n    const screen = {\n      2: jokers, 4: goOn, 5: holding, 7: draw, 8: textEntry, 12: canvasPhoto, 14: startGame, 15: theEnd, 23: mimic, 25: quickPhoto, 27: draw,\n    }[c.action];\n    return [`${c.key}:${c.action}`, () => screen(S, c)];\n  }\n\n  function render(S) {\n    const [key, build] = pick(S);\n    if (key !== current.key) {\n      if (current.cleanup) current.cleanup();\n      current = { key, cleanup: null, onImage: null };\n      stage.className = 'stage';\n      stage.replaceChildren();\n      stage.scrollTop = 0;\n      const node = build(S);\n      if (node) stage.append(node);\n    }\n    leaveButton.hidden = !['connected', 'connecting'].includes(S.status.state);\n    banner.hidden = S.net === 'open' || S.status.state !== 'connected';\n    debugBox.hidden = !S.debug;\n    if (S.debug) debugBox.textContent = `${S.status.state} ready=${S.ready} action=${S.g.cmd ? S.g.cmd.action : '-'}\\n${S.log.join('\\n')}`;\n    renderOverlay(S);\n  }\n\n  function renderOverlay(S) {\n    const key = S.popup ? `popup:${S.popup.text}` : S.confirmLeave ? 'leave' : S.status.state === 'connected' && S.g.paused ? 'paused' : '';\n    if (key === overlayKey) return;\n    overlayKey = key;\n    overlay.hidden = !key;\n    overlay.replaceChildren();\n    if (!key) return;\n    const box = h('div', 'dialog');\n    box.setAttribute('role', 'dialog');\n    box.setAttribute('aria-modal', 'true');\n    if (S.popup) {\n      box.append(h('h2', '', 'Disconnected'), h('p', '', S.popup.text));\n      if (S.popup.again) box.append(btn('big', 'Try again', () => act().rejoin()));\n      box.append(btn('quiet', 'Close', () => act().closePopup()));\n    } else if (S.confirmLeave) {\n      box.append(h('h2', '', 'Leave the game?'), h('p', '', 'You can join again later from this phone.'),\n        btn('big', 'Stay', () => act().askLeave(false)), btn('quiet', 'Leave game', () => act().leave()));\n    } else {\n      box.append(h('div', 'emoji', '⏸️'), h('h2', '', 'Paused'), h('p', '', 'The game has been paused.'),\n        btn('quiet', 'Leave game', () => act().askLeave(true)));\n    }\n    overlay.append(box);\n  }\n\n  // A picture that arrives late lands in the open screen without rebuilding it.\n  function image(S, guid) {\n    if (current.onImage) current.onImage(guid);\n  }\n\n  // ---------------------------------------------------------------- lobby and profile\n\n  function message(emoji, title, text, busy) {\n    return h('section', 'center', h('div', busy ? 'emoji busy' : 'emoji', emoji), h('h1', '', title), text ? h('p', '', text) : null);\n  }\n\n  function offline() {\n    const node = message('📡', \"Can't reach the computer\", 'Check that this phone is on the same Wi-Fi and that the controller program is still running.');\n    node.append(btn('big', 'Try again', () => act().retryNet()));\n    return node;\n  }\n\n  function lobby(S) {\n    const node = h('section', 'lobby', h('h1', '', 'Join the game'));\n    if (S.status.state !== 'idle') {\n      const err = h('div', 'error', S.status.error || 'The connection to the PS4 was lost.');\n      err.setAttribute('role', 'alert');\n      node.append(err, btn('big', 'Try again', () => act().rejoin()));\n    }\n    node.append(h('p', '', S.consoles.length ? \"Open That's You! on the PS4, then tap your console.\"\n      : \"No PlayStation found yet. Turn it on, open That's You! and search again.\"));\n    for (const c of S.consoles) {\n      const b = btn('console', null, () => act().join(c.ip));\n      b.append(h('span', 'console-icon', '🎮'),\n        h('span', 'console-text', h('strong', '', c.name || 'PlayStation'), h('small', '', c.awake ? 'Ready' : 'In rest mode')));\n      node.append(b);\n    }\n    const search = btn('quiet', S.searching ? 'Searching…' : 'Search again', () => act().discover());\n    search.disabled = S.searching;\n    node.append(search);\n    if (S.shareUrl) node.append(h('p', 'hint', `Other players open ${S.shareUrl}`));\n    return node;\n  }\n\n  function submitted() {\n    const node = message('✨', 'Looking good!', 'Your profile is sent as soon as the TV asks for it.');\n    node.append(btn('quiet', 'Change something', () => act().editAgain()));\n    return node;\n  }\n\n  function profileForm(S) {\n    const p = S.profile;\n    const name = h('input', 'field');\n    name.type = 'text';\n    name.maxLength = 10;\n    name.value = p.name;\n    name.placeholder = 'Your name';\n    name.autocomplete = 'off';\n    name.spellcheck = false;\n    name.setAttribute('aria-label', 'Your name');\n    name.setAttribute('enterkeyhint', 'done');\n    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); });\n\n    const cards = h('div', 'cards');\n    CARDS.forEach(([label, emoji, colour], i) => {\n      const id = `CARD_${i + 1}`;\n      const b = btn('pcard', null, () => { p.card = id; act().saveProfile(); update(); });\n      b.dataset.id = id;\n      b.style.setProperty('--tint', colour);\n      b.append(h('span', 'pcard-emoji', emoji), h('span', '', label));\n      cards.append(b);\n    });\n\n    const photoBox = h('div', 'selfie');\n    let widget = null;\n    function closeWidget() {\n      if (widget) widget.destroy();\n      widget = null;\n    }\n    function showPhoto() {\n      closeWidget();\n      photoBox.replaceChildren();\n      if (p.photo) {\n        photoBox.append(picture(p.photo, 'polaroid', 'Your selfie'), btn('quiet', 'Remove photo', () => { act().setPhoto(null); showPhoto(); }));\n      } else {\n        widget = Media.photo(photoBox, { facing: 'user', confirmText: 'Use photo', onConfirm: (b64) => { act().setPhoto(b64); showPhoto(); } });\n        photoBox.append(h('p', 'hint', 'Optional. Skip it and you get a drawn face.'));\n      }\n    }\n    const go = btn('big', '', () => {\n      // A photo that was taken but not confirmed is still the one the player wants.\n      const shot = widget && widget.current();\n      if (shot) act().setPhoto(shot);\n      act().submitProfile();\n    });\n    function update() {\n      p.name = name.value.trim();\n      for (const b of cards.children) b.setAttribute('aria-pressed', String(b.dataset.id === p.card));\n      go.disabled = !p.name || !p.card;\n      go.textContent = !p.name ? 'Enter your name' : !p.card ? 'Pick a card' : \"I'm ready!\";\n    }\n    name.addEventListener('input', () => { update(); act().saveProfile(); });\n    showPhoto();\n    update();\n    current.cleanup = closeWidget;\n    stage.classList.add('with-dock');\n    return h('section', 'profile', h('h1', '', 'Who are you?'), name, h('h2', '', 'Pick your card'), cards,\n      h('h2', '', 'Selfie'), photoBox, h('div', 'dock', go));\n  }\n\n  // ---------------------------------------------------------------- waiting\n\n  function lookAtTv() {\n    return message('📺', 'Look at the TV', '');\n  }\n\n  function holding(S, c) {\n    const m = c.m;\n    const text = App.clean(m.HoldingScreenText);\n    switch (m.HoldingScreenType) {\n      case 3: return message('📸', `${text || 'Someone'} is snapping a photo`, 'Get ready to pose! Match the topic shown on the TV.');\n      case 5: {\n        const left = m.NumberOfDrawingsRemaining;\n        const img = picture(S.images.get(m.ImageGUID), 'polaroid', '');\n        img.hidden = !S.images.has(m.ImageGUID);\n        current.onImage = (guid) => { if (guid === m.ImageGUID) { img.src = src(S.images.get(guid)); img.hidden = false; } };\n        return h('section', 'center', h('h1', '', App.fillName(m.Heading, m.PlayerName) || 'Get ready to draw'), img,\n          h('h2', '', App.clean(m.PlayerName)), h('p', '', App.fillName(m.Description, m.PlayerName)),\n          left > 0 ? h('p', 'hint', `${['', 'One', 'Two', 'Three', 'Four', 'Five'][left] || left} to go`) : null);\n      }\n      case 2: case 6: case 7: return text ? message('💬', text, '') : lookAtTv();\n      case 8: return message('👋', 'Welcome back!', 'You are connected, and will rejoin the game at the next question.');\n      default: return message('📺', 'Look at the TV', text);\n    }\n  }\n\n  function jokers(S, c) {\n    return message('🃏', c.m.CurNumJokers - c.m.PreNumJokers === 1 ? 'Joker added!' : 'Jokers added!',\n      `You have ${S.g.jokers}. A joker doubles your points.`);\n  }\n\n  function theEnd() {\n    return message('🏁', 'Thanks for playing!', 'Stay here for another game.');\n  }\n\n  function startGame(S, c) {\n    const node = message('🙌', 'Are all players ready?', 'Start when everyone has joined.');\n    node.append(btn('big', 'Start game', () => act().reply(c, 'start')));\n    return node;\n  }\n\n  function goOn(S, c) {\n    const node = message('👉', 'Ready for more?', '');\n    node.append(btn('big', 'Continue', () => act().reply(c, 'continue')));\n    return node;\n  }\n\n  // ---------------------------------------------------------------- answering\n\n  function questionText(S, c) {\n    return (S.g.question && S.g.question.text) || App.clean(c.m.questionBarText);\n  }\n\n  function answer(S, c, cards, sent) {\n    const texts = cards.length > 0 && cards[0].text != null;\n    const grid = h('div', `choices ${texts ? 'texts' : cards.length > 4 ? 'three' : 'two'}`);\n    const send = btn('big', '', () => act().reply(c, 'answer'));\n    const jokerText = h('span', '');\n    const toggle = btn('joker', null, () => { c.joker = !c.joker; act().keepDraft(c); update(); });\n    toggle.setAttribute('role', 'switch');\n    toggle.append(h('span', '', '🃏'), jokerText);\n\n    cards.forEach((x, i) => {\n      const b = btn('choice', null, () => {\n        if (sent || c.sel === x.value) return;\n        c.sel = x.value;\n        c.joker = false; // the original also turns the joker off with a new choice\n        act().keepDraft(c);\n        update();\n      });\n      b.dataset.value = x.value;\n      b.disabled = sent;\n      b.style.setProperty('--tint', TINTS[i % TINTS.length]);\n      if (texts) b.append(h('span', 'choice-text', x.text));\n      else {\n        b.append(x.image ? picture(x.image, x.people ? 'fill' : 'fit', x.label || `Picture ${i + 1}`)\n          : h('span', 'initial', x.people ? (Array.from(x.label)[0] || '?').toUpperCase() : String(i + 1)));\n        if (x.label) b.append(h('span', 'choice-name', x.label));\n      }\n      grid.append(b);\n    });\n\n    function update() {\n      const left = S.g.jokers;\n      for (const b of grid.children) b.setAttribute('aria-pressed', String(Number(b.dataset.value) === c.sel));\n      send.disabled = c.sel == null;\n      send.textContent = c.sel == null ? 'Pick an answer' : 'Send answer';\n      toggle.disabled = left <= 0;\n      toggle.setAttribute('aria-checked', String(c.joker));\n      jokerText.textContent = left <= 0 ? 'No jokers left' : c.joker ? 'Joker on: double points!' : `Use a joker (${left} left)`;\n    }\n    update();\n    stage.classList.add('full');\n    return h('section', 'answer', h('h1', 'question', sent ? 'Answer sent!' : questionText(S, c) || 'Pick an answer'), grid,\n      h('div', 'answer-foot', c.m.jokersEnabled ? toggle : null, sent ? null : send));\n  }\n\n  function textEntry(S, c) {\n    const box = h('textarea', 'field area');\n    box.maxLength = 70;\n    box.rows = 3;\n    box.value = c.text;\n    box.placeholder = 'Type your answer';\n    box.setAttribute('aria-label', 'Your answer');\n    box.setAttribute('enterkeyhint', 'done');\n    const count = h('span', 'hint', '');\n    const send = btn('big', 'Send answer', () => { box.blur(); act().reply(c, 'text'); });\n    const update = () => {\n      c.text = box.value.replace(/\\s*\\n\\s*/g, ' ');\n      count.textContent = `${box.value.length} / 70`;\n      send.disabled = !c.text.trim();\n    };\n    box.addEventListener('input', () => { update(); act().keepDraft(c); });\n    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); box.blur(); } });\n    update();\n    return h('section', 'text-entry', h('h1', '', App.clean(c.m.TitleText) || 'Your answer'), box, count, send);\n  }\n\n  // ---------------------------------------------------------------- photos and drawings\n\n  function photoScreen(c, title, extra, options) {\n    const box = h('div', 'shoot');\n    c.widget = Media.photo(box, { facing: 'user', confirmText: 'Send photo', ...options });\n    current.cleanup = () => { c.widget.destroy(); c.widget = null; };\n    return h('section', 'photo', h('h1', '', title), extra, box);\n  }\n\n  function canvasPhoto(S, c) {\n    return photoScreen(c, App.clean(c.m.CommandText) || 'Take a photo', null, {\n      facing: 'environment', onShot: () => act().canvasShot(c), onConfirm: (b64) => act().canvasPhoto(c, b64),\n    });\n  }\n\n  function quickPhoto(S, c) {\n    return photoScreen(c, App.clean(c.m.CommandText) || 'Take a selfie', null, { onConfirm: (b64) => act().quickPhoto(c, b64) });\n  }\n\n  function mimic(S, c) {\n    const guid = c.m.MimicPictureGUID;\n    const target = picture(S.images.get(guid), 'target', 'Picture to copy');\n    target.hidden = !S.images.has(guid);\n    current.onImage = (g) => { if (g === guid) { target.src = src(S.images.get(g)); target.hidden = false; } };\n    return photoScreen(c, 'Mimic this!', target, { onConfirm: (b64) => act().mimicPhoto(c, b64) });\n  }\n\n  function draw(S, c) {\n    const box = h('section', 'draw');\n    stage.classList.add('full');\n    stage.append(box); // the canvas measures its room when it is made\n    const guid = c.action === 27 ? c.quick && c.quick.ImageGUID : c.m.CanvasGUID;\n    const topic = c.action === 27 ? App.fillName(c.quick && c.quick.Description, c.quick && c.quick.PlayerName) : S.g.question ? S.g.question.text : '';\n    c.widget = Media.drawing(box, {\n      background: App.background(c), instruction: topic || 'Draw on the picture',\n      onConfirm: (data, colours) => act().drawing(c, data, colours),\n    });\n    current.onImage = (g) => { if (g === guid) c.widget.setBackground(S.images.get(g)); };\n    current.cleanup = () => { c.widget.destroy(); c.widget = null; };\n    return null;\n  }\n\n  return { init, render, image };\n})();\n\n// Game state: follows the console's commands and decides what is sent and when.\nconst App = (() => {\n  const KICKED = {\n    2: 'Could not join because the game is full.',\n    3: 'Lost connection to the PS4. Please check your Wi-Fi and try again.',\n    5: 'This controller does not match the version of the game on the PS4.',\n    6: 'Only one player can be connected to an online game.',\n    7: 'Could not join because the game has already started.',\n  };\n  // What the player owes the console for each kind of command.\n  const REPLY = { 3: 'answer', 4: 'continue', 7: 'draw', 8: 'text', 12: 'canvas', 14: 'start', 23: 'mimic', 25: 'quickphoto', 27: 'draw', 31: 'profile' };\n  const OUT = {\n    AnswerIndexResponseMessage: 'answer', JokerConsumedResponseMessage: 'joker', TextAnswerReponseMessage: 'text',\n    StartGameButtonPressedResponseMessage: 'start', ContinuePressedResponseMessage: 'continue',\n    UsePicPressedResponseMessage: 'canvas', ClientPlayerProfileMessage: 'profile',\n  };\n  const OUT_IMAGE = { 1: 'draw', 4: 'mimic', 5: 'quickphoto' };\n\n  // Unset texts arrive as placeholders such as \"***NOTSETTEXTENTRYTITLE\".\n  const clean = (s) => (typeof s === 'string' && !/^[*-]{3,}NOT_?SET/i.test(s) ? s.trim() : '');\n\n  // Quick Draw texts have {0} where the drawn player's name belongs. The console sends that\n  // name along. For question texts it never says who is meant, only the TV shows it.\n  const fillName = (s, name) => clean(s).split('{0}').join(clean(name) || '👤');\n\n  const store = {\n    get(k) { try { return localStorage.getItem(k); } catch { return null; } },\n    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode or full */ } },\n  };\n\n  function deviceUid() {\n    let id = store.get('ty.uid');\n    if (!/^[0-9a-f]{32}$/.test(id || '')) {\n      id = Media.guid().replace(/-/g, '');\n      store.set('ty.uid', id);\n    }\n    return id;\n  }\n\n  function loadProfile() {\n    let p = {};\n    try { p = JSON.parse(store.get('ty.profile')) || {}; } catch { /* start empty */ }\n    return { name: String(p.name || '').slice(0, 10), card: p.card || '', photo: p.photo || null, photoGuid: p.photoGuid || null };\n  }\n\n  const freshGame = () => ({\n    cmd: null, owed: null, me: null, names: {}, slots: {}, answers: {}, options: {}, question: null, jokers: 0,\n    paused: false, profileSent: false, rejoined: false, kick: null, quick: null,\n  });\n\n  const S = {\n    net: 'connecting', status: { state: 'starting' }, consoles: [], shareUrl: null, searching: false,\n    ready: false, replaying: false, g: freshGame(), images: new Map(), recent: [],\n    profile: loadProfile(), submitted: false, popup: null, confirmLeave: false, log: [], debug: false,\n  };\n  const uid = deviceUid();\n  let autoJoin = true;\n  let lastIp = null;\n  let attachTimer = 0;\n  let localKey = 0;\n\n  const render = () => Screens.render(S);\n  const saveProfile = () => store.set('ty.profile', JSON.stringify(S.profile));\n\n  // ---------------------------------------------------------------- sending\n\n  function transmit(item) {\n    if (item.img) S.images.set(item.img.guid, item.img.data); // also shown on this player's own cards\n    return item.img ? Net.image(item.img.guid, item.img.type, item.img.data) : Net.game(item.m);\n  }\n\n  // Each reply is made once per command. What is lost with the link is repeated after\n  // the replay, if the relay's history shows that it never got there.\n  function deliver(c, kind, items) {\n    c.sent[kind] = true;\n    for (const item of items) {\n      c.outbox.push({ kind, ...item });\n      if (S.ready) transmit(item);\n    }\n  }\n\n  // usesFX only counts towards a trophy. It stays false, the only value tried on a real console.\n  const trophy = (guid) => ({ m: { TypeString: 'TrophyPhotoFXInfoMessage', ImageGUID: guid, usesFX: false } });\n\n  function reply(c, kind) {\n    if (!c || c.sent[kind]) return;\n    switch (kind) {\n      case 'answer':\n        deliver(c, kind, [{ m: { TypeString: 'AnswerIndexResponseMessage', AnswerIndex: c.sel == null ? -1 : c.sel } }]);\n        break;\n      case 'joker': {\n        if (!c.m.jokersEnabled) return;\n        const used = c.joker && S.g.jokers > 0;\n        deliver(c, kind, [{ m: { TypeString: 'JokerConsumedResponseMessage', Response: 2, jokerConsumed: used } }]);\n        if (used) S.g.jokers--;\n        break;\n      }\n      case 'text': {\n        // Like the original, break up words too long for the TV.\n        const text = c.text.trim().replace(/\\S{18,}/g, (w) => w.match(/.{1,17}/gu).join(' '));\n        deliver(c, kind, [{ m: { TypeString: 'TextAnswerReponseMessage', Response: 5, Text: text } }]);\n        break;\n      }\n      case 'start':\n        deliver(c, kind, [{ m: { TypeString: 'StartGameButtonPressedResponseMessage', Response: 9 } }]);\n        break;\n      case 'continue':\n        deliver(c, kind, [{ m: { TypeString: 'ContinuePressedResponseMessage', Response: 3 } }]);\n        break;\n      case 'draw': {\n        const r = c.widget && c.widget.export();\n        if (r) sendDrawing(c, r.data, r.colours);\n        else {\n          c.sent.draw = true;\n          plainDrawing(background(c)).then((data) => sendDrawing(c, data, 0));\n        }\n        break;\n      }\n      case 'mimic': {\n        const shot = c.widget && c.widget.current();\n        if (shot) sendMimic(c, shot);\n        else {\n          c.sent.mimic = true;\n          ownPhoto().then((data) => sendMimic(c, data));\n        }\n        break;\n      }\n      default:\n        break;\n    }\n  }\n\n  function sendDrawing(c, data, colours) {\n    deliver(c, 'draw', [\n      { img: { guid: Media.guid(), type: 1, data } },\n      { m: { TypeString: 'TrophyDrawingColouringInfoMessage', ImageGUID: '', ColoursUsed: colours || 0, ColoursAvailable: 32767 } },\n    ]);\n  }\n\n  function sendMimic(c, data) {\n    const guid = Media.guid();\n    deliver(c, 'mimic', [{ img: { guid, type: 4, data } }, trophy(guid)]);\n  }\n\n  // The untouched background at drawing size, for a player who drew nothing.\n  function plainDrawing(b64) {\n    return new Promise((resolve) => {\n      const canvas = document.createElement('canvas');\n      canvas.width = 384;\n      canvas.height = 512;\n      const ctx = canvas.getContext('2d');\n      ctx.fillStyle = '#fff';\n      ctx.fillRect(0, 0, 384, 512);\n      const finish = () => resolve(canvas.toDataURL('image/jpeg', 0.6).split(',')[1]);\n      if (!b64) return finish();\n      const img = new Image();\n      img.onload = () => {\n        const s = Math.max(384 / img.width, 512 / img.height);\n        ctx.drawImage(img, (384 - img.width * s) / 2, (512 - img.height * s) / 2, img.width * s, img.height * s);\n        finish();\n      };\n      img.onerror = finish;\n      img.src = 'data:image/jpeg;base64,' + b64;\n    });\n  }\n\n  const ownPhoto = () => Promise.resolve(S.profile.photo || Media.placeholder(S.profile.name || 'Player', uid));\n\n  function background(c) {\n    return S.images.get(c.action === 27 ? c.quick && c.quick.ImageGUID : c.m.CanvasGUID) || null;\n  }\n\n  function sendProfile(c) {\n    if (c.sent.profile) return;\n    c.sent.profile = true;\n    S.submitted = false;\n    const p = { ...S.profile };\n    ownPhoto().then((data) => {\n      if (!S.recent.includes(c)) return; // left the game meanwhile\n      const image = () => ({ img: { guid: p.photoGuid, type: 2, data } });\n      const profile = {\n        TypeString: 'ClientPlayerProfileMessage', isGuest: 0, playerName: p.name, uppercasePlayerName: p.name.toUpperCase(),\n        deviceCultureName: 'en-GB', playerCardId: p.card,\n        ugcInfo: { scenarioInt: 0, scenario: 0, challengeID: '', creationID: '', set: false },\n      };\n      S.g.profileSent = true;\n      deliver(c, 'profile', [image(), trophy(p.photoGuid), { m: profile }, image(), trophy(p.photoGuid)]);\n      render();\n    });\n  }\n\n  // ---------------------------------------------------------------- receiving\n\n  function setCmd(action, m, key) {\n    const g = S.g;\n    // A reply is only still wanted while the console waits on a holding screen.\n    if (S.replaying && g.owed && ![4, 5].includes(action)) g.owed = null;\n    g.cmd = { key, action, m, sent: {}, outbox: [], sel: null, joker: false, text: '', quick: g.quick, widget: null };\n    if (!S.replaying) remember(g.cmd);\n  }\n\n  function remember(c) {\n    S.recent.push(c);\n    if (S.recent.length > 6) S.recent.shift();\n  }\n\n  // The console wants the reply now. During a replay this is only noted.\n  function force(kind, actions) {\n    const c = S.g.cmd;\n    if (!c || !actions.includes(c.action) || c.sent[kind]) return;\n    if (!S.replaying) {\n      reply(c, kind);\n      return;\n    }\n    if (!S.g.owed || S.g.owed.c !== c) S.g.owed = { c, kinds: [] };\n    S.g.owed.kinds.push(kind);\n  }\n\n  function clearOptions() {\n    S.g.answers = {};\n    S.g.options = {};\n    S.g.question = null;\n  }\n\n  const LOOK = { HoldingScreenType: 4 };\n\n  function command(m, key) {\n    const g = S.g;\n    switch (m.action) {\n      case 1:\n        force('answer', [3]);\n        force('joker', [3]);\n        setCmd(5, LOOK, key);\n        break;\n      case 2:\n        if (m.CurNumJokers >= 0) g.jokers = m.CurNumJokers;\n        setCmd(2, m, key);\n        break;\n      case 4:\n        force('answer', [3]);\n        force('joker', [3]);\n        clearOptions();\n        setCmd(4, m, key);\n        break;\n      case 5:\n        if (!m.HoldingScreenType) break;\n        if (m.HoldingScreenType === 1 || m.HoldingScreenType === 7) force('draw', [7, 27]);\n        if (m.ImageGUID != null || m.Description != null) g.quick = m;\n        setCmd(5, m, key);\n        break;\n      case 8: case 15:\n        clearOptions();\n        setCmd(m.action, m, key);\n        break;\n      case 3: case 7: case 12: case 14: case 23: case 25: case 27:\n        setCmd(m.action, m, key);\n        break;\n      case 16: force('answer', [3]); break;\n      case 17:\n        if (g.cmd && g.cmd.action === 3) {\n          force('joker', [3]);\n          setCmd(5, LOOK, key);\n        }\n        break;\n      case 18: force('text', [8]); break;\n      case 19: case 28: force('draw', [7, 27]); break;\n      case 24: force('mimic', [23]); break;\n      case 21: (m.Messages || []).forEach((x, i) => { if (x) command(x, `${key}/${i}`); }); break;\n      case 22: if (m.ActivityMessage) command(m.ActivityMessage, key); break;\n      case 29: g.paused = true; break;\n      case 30: g.paused = false; break;\n      case 31:\n        if (g.cmd && g.cmd.action === 31 && !g.cmd.sent.profile) break; // already editing\n        setCmd(31, m, key);\n        if (!S.replaying && S.submitted) sendProfile(g.cmd);\n        break;\n      default: // 9, 11 and 20 need nothing from this phone\n        console.log('ignored command', m.action);\n    }\n  }\n\n  function receive(m, key) {\n    const g = S.g;\n    if (m.action != null) return command(m, key);\n    switch (m.TypeString) {\n      case 'PlayerJoinedMessage':\n        if (m.OldPlayerID > 0 && m.OldPlayerID !== m.CurrentPlayerID) {\n          if (g.names[m.OldPlayerID]) g.names[m.CurrentPlayerID] = g.names[m.OldPlayerID];\n          delete g.names[m.OldPlayerID];\n          delete g.slots[m.OldPlayerID];\n        }\n        g.slots[m.CurrentPlayerID] = m.SlotID;\n        break;\n      case 'PlayerLeftMessage':\n        delete g.slots[m.PlayerID];\n        delete g.names[m.PlayerID];\n        break;\n      case 'AssignPlayerIDAndSlotMessage':\n        g.me = m.PlayerID;\n        g.slots[m.PlayerID] = m.SlotID;\n        break;\n      case 'PlayerNameQuizStateMessage': g.names[m.PlayerID] = clean(m.PlayerName); break;\n      case 'SyncJokersQuizStateMessage': g.jokers = m.NumJokers; break;\n      case 'QuestionDataMessage': g.question = { round: m.RoundType, text: fillName(m.QuestionText) }; break;\n      case 'AnswerTextQuizStateMessage': g.answers[m.PlayerID] = clean(m.AnswerText); break;\n      case 'WouldYouRatherAnswerTextQuizMessage': g.options[m.AnswerId] = clean(m.AnswerText); break;\n      case 'PauseMessage':\n        if (m.type === 0) g.paused = true;\n        if (m.type === 1) g.paused = false;\n        break;\n      case 'RejoiningClientOwnProfileMessage':\n        if (m.Name && m.CardID) {\n          g.rejoined = true;\n          if (!S.profile.name) S.profile.name = String(m.Name).slice(0, 10);\n          if (!S.profile.card) S.profile.card = m.CardID;\n        }\n        break;\n      case 'ResourceRequirementsMessage':\n        for (const r of m.Requirements || []) if (r.Rqrmnt === 2) S.images.delete(r.GUID);\n        break;\n      case 'JoinLeaveMessage':\n        g.kick = { text: 'Only one player can be connected to an online game. Try again?', again: true };\n        break;\n      case 'DisconnectCommandMessage':\n        g.kick = { text: KICKED[m.Msg] || KICKED[3], again: !KICKED[m.Msg] || m.Msg === 3 };\n        break;\n      default:\n        console.log('no handler for', m.TypeString);\n    }\n    if (g.kick && !S.replaying) kicked();\n  }\n\n  // This phone's own earlier messages, from the replay.\n  function sentBefore(m) {\n    const g = S.g;\n    const kind = m.TypeString === 'ClientImageResourceContentTransferMessage' ? OUT_IMAGE[m.ImgType] : OUT[m.TypeString];\n    if (!kind) return;\n    if (kind === 'profile') g.profileSent = true;\n    if (kind === 'joker' && m.jokerConsumed) g.jokers = Math.max(0, g.jokers - 1);\n    const wants = (c) => c && !c.sent[kind] && (REPLY[c.action] === kind || (kind === 'joker' && c.action === 3));\n    const c = [g.owed && g.owed.c, g.cmd].find(wants);\n    if (!c) return;\n    c.sent[kind] = true;\n    if (kind === 'answer') c.sel = m.AnswerIndex;\n  }\n\n  function onMessage(e) {\n    const m = e.m;\n    if (!m) return;\n    S.log.push(`${e.dir === 'out' ? '>' : '<'} ${m.TypeString || '?'}${m.action != null ? ` ${m.action}` : ''}`);\n    if (S.log.length > 15) S.log.shift();\n    if (e.dir === 'out') {\n      if (S.replaying) sentBefore(m);\n      return;\n    }\n    if (m.TypeString === 'InterfaceVersionMessage') {\n      S.g = freshGame();\n      if (!S.replaying) S.recent = [];\n    } else {\n      receive(m, `${S.status.sid || ''}:${e.seq != null ? e.seq : `n${++localKey}`}`);\n    }\n    if (!S.replaying) render();\n  }\n\n  // After the relay's history has rebuilt the state, settle what is still open.\n  function endReplay() {\n    S.replaying = false;\n    S.ready = S.status.state === 'connected';\n    const g = S.g;\n    if (g.kick) {\n      kicked();\n      return;\n    }\n    if (g.cmd) g.cmd = settle(g.cmd);\n    if (g.owed) {\n      const c = g.owed.c.key === g.cmd.key ? g.cmd : settle(g.owed.c);\n      for (const kind of g.owed.kinds) reply(c, kind);\n      g.owed = null;\n    }\n    if (g.cmd && g.cmd.action === 31 && S.submitted) sendProfile(g.cmd);\n    render();\n  }\n\n  // Keeps the page's own copy of a command, with its half-made drawing or text, and\n  // repeats replies that the relay never received.\n  function settle(c) {\n    const mine = S.recent.find((r) => r.key === c.key);\n    if (!mine) {\n      restoreDraft(c);\n      remember(c);\n      return c;\n    }\n    for (const item of mine.outbox) if (!c.sent[item.kind]) transmit(item);\n    Object.assign(mine.sent, c.sent);\n    return mine;\n  }\n\n  // An unsent choice or text also survives the browser reloading the page.\n  function keepDraft(c) {\n    try {\n      sessionStorage.setItem('ty.draft', JSON.stringify({ key: c.key, sel: c.sel, joker: c.joker, text: c.text }));\n    } catch { /* private mode */ }\n  }\n\n  function restoreDraft(c) {\n    let d = null;\n    try { d = JSON.parse(sessionStorage.getItem('ty.draft')); } catch { /* none */ }\n    if (!d || d.key !== c.key) return;\n    c.text = d.text;\n    c.joker = d.joker;\n    if (!c.sent.answer) c.sel = d.sel;\n  }\n\n  // ---------------------------------------------------------------- connection\n\n  function onNet(e) {\n    switch (e.op) {\n      case 'open': {\n        S.net = 'open';\n        const device = /iPhone|iPad/.exec(navigator.userAgent);\n        Net.raw({\n          op: 'hello', page: 'thats-you', deviceUid: uid, name: S.profile.name, model: device ? device[0] : 'Web phone',\n          os: device ? 'iOS' : /Android/.test(navigator.userAgent) ? 'Android' : 'Web',\n        });\n        break;\n      }\n      case 'closed': case 'neterror': case 'norelay':\n        S.net = 'closed';\n        S.ready = false;\n        S.replaying = false;\n        clearTimeout(attachTimer);\n        break;\n      case 'welcome':\n        S.consoles = e.consoles || [];\n        S.shareUrl = e.shareUrl || null;\n        clearTimeout(attachTimer);\n        // A running game answers with its status right away; otherwise this phone is not in one.\n        attachTimer = setTimeout(() => {\n          const wasIn = ['connected', 'connecting'].includes(S.status.state);\n          S.status = { state: 'idle' };\n          S.g = freshGame();\n          if (wasIn && lastIp) join(lastIp);\n          else tryAutoJoin();\n          render();\n        }, 400);\n        break;\n      case 'consoles':\n        S.consoles = e.consoles || [];\n        S.searching = false;\n        tryAutoJoin();\n        break;\n      case 'status':\n        clearTimeout(attachTimer);\n        S.status = e;\n        if (e.consoleIp) lastIp = e.consoleIp;\n        S.ready = e.state === 'connected' && !e.replay && !S.replaying;\n        if (e.state === 'connected') { autoJoin = false; S.popup = null; }\n        if (e.replay) return; // the history follows\n        break;\n      case 'replayStart':\n        S.replaying = true;\n        S.ready = false;\n        S.g = freshGame();\n        S.log = [];\n        return;\n      case 'replayEnd':\n        endReplay();\n        return;\n      case 'image':\n        S.images.set(e.guid, e.data);\n        if (S.replaying) return;\n        Screens.image(S, e.guid);\n        break;\n      case 'msg':\n        onMessage(e);\n        return;\n      default:\n        return;\n    }\n    if (!S.replaying) render();\n  }\n\n  function tryAutoJoin() {\n    if (!autoJoin || S.status.state !== 'idle') return;\n    const awake = S.consoles.filter((c) => c.awake);\n    if (awake.length === 1) join(awake[0].ip);\n  }\n\n  function join(ip) {\n    autoJoin = false;\n    S.popup = null;\n    S.status = { state: 'connecting' };\n    if (ip) lastIp = ip;\n    Net.raw(ip ? { op: 'connect', consoleIp: ip } : { op: 'connect' });\n    render();\n  }\n\n  function leave() {\n    autoJoin = false;\n    S.confirmLeave = false;\n    S.submitted = false;\n    Net.raw({ op: 'leave' });\n    S.status = { state: 'idle' };\n    S.ready = false;\n    S.recent = [];\n    S.g = freshGame();\n    render();\n  }\n\n  function kicked() {\n    const why = S.g.kick;\n    leave();\n    S.popup = why;\n    render();\n  }\n\n  // The relay needs a moment to close the old game link before it can open a new one.\n  function rejoin() {\n    S.popup = null;\n    S.status = { state: 'connecting' };\n    render();\n    setTimeout(() => join(lastIp), 900);\n  }\n\n  // ---------------------------------------------------------------- what the screens call\n\n  const actions = {\n    join, leave, rejoin, saveProfile, keepDraft,\n    discover() { S.searching = Net.raw({ op: 'discover' }); render(); },\n    retryNet() { S.net = 'connecting'; Net.reconnect(); render(); },\n    askLeave(on) { S.confirmLeave = on; render(); },\n    closePopup() { S.popup = null; render(); },\n    toggleDebug() { S.debug = !S.debug; render(); },\n    setPhoto(b64) {\n      S.profile.photo = b64;\n      S.profile.photoGuid = b64 ? Media.guid() : null;\n      saveProfile();\n    },\n    submitProfile() {\n      // The stand-in picture follows the name, so it is a new picture every time.\n      if (!S.profile.photo || !S.profile.photoGuid) S.profile.photoGuid = Media.guid();\n      saveProfile();\n      const c = S.g.cmd;\n      if (c && c.action === 31) sendProfile(c);\n      else S.submitted = true;\n      render();\n    },\n    editAgain() { S.submitted = false; render(); },\n    reply(c, kind) { reply(c, kind); render(); },\n    canvasShot(c) {\n      c.shotGuid = Media.guid();\n      c.shotItems = [{ m: { TypeString: 'TopDrawerPhotoTakenResponseMessage', Response: 11 } }, trophy(c.shotGuid)];\n      if (S.ready && c.shotItems.every(transmit)) c.shotItems = [];\n    },\n    canvasPhoto(c, data) {\n      if (c.sent.canvas) return;\n      if (!c.shotGuid) actions.canvasShot(c);\n      deliver(c, 'canvas', [\n        ...c.shotItems, { img: { guid: c.shotGuid, type: 3, data } }, trophy(c.shotGuid),\n        { m: { TypeString: 'UsePicPressedResponseMessage', Response: 4 } },\n      ]);\n      render();\n    },\n    quickPhoto(c, data) {\n      if (c.sent.quickphoto) return;\n      const guid = Media.guid();\n      deliver(c, 'quickphoto', [{ img: { guid, type: 5, data } }, trophy(guid)]);\n      render();\n    },\n    mimicPhoto(c, data) { if (!c.sent.mimic) sendMimic(c, data); render(); },\n    drawing(c, data, colours) { if (!c.sent.draw) sendDrawing(c, data, colours); render(); },\n  };\n\n  // ---------------------------------------------------------------- lookups for the screens\n\n  function playerName(id) {\n    const g = S.g;\n    if (g.names[id]) return g.names[id];\n    if (g.me === Number(id) && S.profile.name) return S.profile.name;\n    const slot = g.slots[id];\n    return `Player ${slot != null ? slot + 1 : id}`;\n  }\n\n  function slotName(slot) {\n    const id = Object.keys(S.g.slots).find((k) => S.g.slots[k] === slot);\n    return id ? playerName(id) : `Player ${slot + 1}`;\n  }\n\n  // The cards of a question and the AnswerIndex each one stands for.\n  function choices(c) {\n    const g = S.g;\n    const known = c.m.roundID > 0 && c.m.roundID !== 512;\n    const round = known ? c.m.roundID : g.question ? g.question.round : -1;\n    const guids = c.m.ImageGUIDs || [];\n    const people = round === 2 || round === 16;\n    if (guids.length) {\n      return guids.map((guid, i) => ({ value: i + 1, guid, image: S.images.get(guid) || null, label: people ? slotName(i) : '', people }));\n    }\n    const texts = (map) => Object.keys(map).map((id) => ({ value: Number(id), text: map[id] || '…' }));\n    if (round === 32) return texts(g.answers);\n    if (round === 128) return texts(g.options);\n    if (!people && Object.keys(g.options).length) return texts(g.options);\n    if (!people && Object.keys(g.answers).length) return texts(g.answers);\n    return Object.keys(g.slots).sort((a, b) => g.slots[a] - g.slots[b])\n      .map((id) => ({ value: g.slots[id] + 1, label: playerName(id), image: null, people: true }));\n  }\n\n  return {\n    actions, choices, background, clean, fillName, REPLY,\n    start() {\n      Screens.init(document.getElementById('app'), S);\n      Net.on(onNet);\n      render();\n      Net.start();\n      // Keeps looking while no console is awake.\n      setInterval(() => {\n        if (S.net === 'open' && S.status.state === 'idle' && !document.hidden && !S.consoles.some((c) => c.awake)) Net.raw({ op: 'discover' });\n      }, 10000);\n    },\n  };\n})();\n\n// Chat apps open links in a small browser of their own, which does not share its memory with Safari\n// or Chrome. Someone who opens the game in both takes two player places. So ask first, before joining.\n// start() runs at once in normal browsers, and also if anything here fails.\nfunction outsideChatBrowser(start) {\n  const KEY = 'chat-browser-ok';\n  let box = null;\n  let started = false;\n  const go = () => {\n    if (started) return;\n    started = true;\n    if (box) box.remove();\n    start();\n  };\n  try {\n    const inChat = /FBAN|FBAV|FB_IAB|Messenger|Instagram|WhatsApp|Snapchat|\\bLine\\//i.test(navigator.userAgent);\n    let accepted = false;\n    try { accepted = !!sessionStorage.getItem(KEY); } catch { /* private mode */ }\n    if (!inChat || accepted) return go();\n\n    const url = `${location.origin}/`;\n    const browser = /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'Safari' : 'Chrome';\n    const add = (tag, text, css) => {\n      const el = document.createElement(tag);\n      el.textContent = text;\n      el.style.cssText = css;\n      box.append(el);\n      return el;\n    };\n    const button = 'display:block;width:100%;max-width:320px;padding:14px;border:0;border-radius:12px;font:inherit;';\n    box = document.createElement('div');\n    box.id = 'chat-browser';\n    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;overflow:auto;display:flex;flex-direction:column;align-items:center;'\n      + 'gap:14px;padding:28px 20px;box-sizing:border-box;background:#fff;color:#1d1d1f;font:18px/1.4 system-ui,sans-serif;text-align:center';\n    add('strong', `Open this in ${browser}`, 'font-size:24px');\n    add('div', `You opened the link inside a chat app. Copy it, then paste it into ${browser}.`, 'max-width:22em');\n    const link = add('div', url, 'font-weight:700;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all');\n    const copy = add('button', 'Copy link', `${button}background:#0a60d0;color:#fff;font-weight:700`);\n    copy.onclick = () => {\n      let done = false;\n      try {\n        const range = document.createRange();\n        range.selectNodeContents(link);\n        const selection = getSelection();\n        selection.removeAllRanges();\n        selection.addRange(range);\n        done = document.execCommand('copy');\n      } catch { /* the link stays visible to copy by hand */ }\n      copy.textContent = done ? `Copied. Now open ${browser}` : 'Hold the link above to copy it';\n    };\n    add('button', 'Play here anyway', `${button}background:#e8e8ed;color:#1d1d1f`).onclick = () => {\n      try { sessionStorage.setItem(KEY, '1'); } catch { /* asks again after a reload */ }\n      go();\n    };\n    document.body.append(box);\n  } catch {\n    go();\n  }\n}\n\noutsideChatBrowser(() => App.start());\n}());\n</script>\n</body>\n</html>\n"};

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
