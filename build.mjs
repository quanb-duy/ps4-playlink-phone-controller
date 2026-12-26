// node build.mjs: writes one self-contained relay per game to dist/, phone page included.
// Only needed after editing src/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const MARKER = '/*@@EMBEDDED@@*/ null';

for (const game of ['knowledge-is-power', 'thats-you']) {
  const read = (rel) => fs.readFileSync(path.join(root, 'src', rel.startsWith('shared/') ? '' : game, rel), 'utf8');
  const include = (text) => text.replace(/\/\*@@include ([^@]+)@@\*\//g, (_, rel) => read(rel.trim()));
  const iconFile = path.join(root, 'src', game, 'web/generated/icon.png');
  const icon = fs.existsSync(iconFile) ? fs.readFileSync(iconFile).toString('base64') : undefined;
  const html = include(read('web/index.html')).replaceAll('@@ICON@@', () => icon);
  const relay = include(read('relay.mjs'));
  if (!relay.includes(MARKER)) throw new Error(`src/${game}/relay.mjs has no ${MARKER}`);
  const out = path.join(root, 'dist', `${game}.mjs`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, relay.replace(MARKER, () => JSON.stringify({ html, icon })));
  console.log(`dist/${game}.mjs  ${Math.round(fs.statSync(out).size / 1024)} KB`);
}
