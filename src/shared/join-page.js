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
