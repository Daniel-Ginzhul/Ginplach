// Copies SQL migrations into dist and self-hosted font files into public/fonts.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');

function copyDir(src, dst, filter = () => true) {
  fs.mkdirSync(dst, { recursive: true });
  for (const f of fs.readdirSync(src)) {
    if (filter(f)) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  }
}

copyDir(path.join(root, 'src/db/migrations'), path.join(root, 'dist/db/migrations'), (f) => f.endsWith('.sql'));

const fonts = [
  ['@fontsource-variable/fraunces/files', /^fraunces-latin(-ext)?-wght-normal\.woff2$/],
  ['@fontsource/ibm-plex-sans/files', /^ibm-plex-sans-latin(-ext)?-(400|500|600)-normal\.woff2$/],
  ['@fontsource/ibm-plex-mono/files', /^ibm-plex-mono-latin(-ext)?-(400|500)-normal\.woff2$/],
];
const out = path.join(root, 'public/fonts');
for (const [dir, re] of fonts) copyDir(path.join(root, 'node_modules', dir), out, (f) => re.test(f));
console.log('assets copied');
