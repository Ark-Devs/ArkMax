// Copies shared/ (theme, config, relay, agents) and fonts into both apps, and the web libs into the Android assets.
// Run from anywhere: node sync.js
const fs = require('fs');
const path = require('path');
const root = __dirname;
const nm = path.join(root, 'desktop', 'node_modules');
const assets = path.join(root, 'android', 'app', 'src', 'main', 'assets');

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
};

for (const f of fs.readdirSync(path.join(root, 'shared'))) {
  copy(path.join(root, 'shared', f), path.join(root, 'desktop', 'shared', f));
  copy(path.join(root, 'shared', f), path.join(assets, 'shared', f));
}

const libs = {
  'xterm.js': '@xterm/xterm/lib/xterm.js',
  'xterm.css': '@xterm/xterm/css/xterm.css',
  'supabase.js': '@supabase/supabase-js/dist/umd/supabase.js',
  'jsQR.js': 'jsqr/dist/jsQR.js',
};
for (const [name, src] of Object.entries(libs)) copy(path.join(nm, src), path.join(assets, 'lib', name));

const fonts = [
  'jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2',
  'jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff2',
  'jetbrains-mono/files/jetbrains-mono-latin-800-normal.woff2',
  'archivo-black/files/archivo-black-latin-400-normal.woff2',
];
for (const dir of [path.join(root, 'desktop', 'shared', 'fonts'), path.join(assets, 'shared', 'fonts')]) {
  fs.rmSync(dir, { recursive: true, force: true }); // drop fonts from older themes
  for (const f of fonts) copy(path.join(nm, '@fontsource', f), path.join(dir, path.basename(f)));
}
console.log('synced shared/, fonts and libs');
