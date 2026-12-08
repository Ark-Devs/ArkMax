// Builds app/ui (what the Tauri window loads) from the shared UI in desktop/ + shared/, plus bridge.js.
// Run from anywhere: node app/build-ui.js
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const ui = path.join(__dirname, 'ui');
const desktop = path.join(root, 'desktop');

require(path.join(root, 'sync.js')); // shared/ and fonts into desktop/shared

const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };
const copyDir = (from, to) => {
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyDir(path.join(from, e.name), path.join(to, e.name));
    else copy(path.join(from, e.name), path.join(to, e.name));
  }
};

fs.rmSync(ui, { recursive: true, force: true });
copyDir(path.join(desktop, 'shared'), path.join(ui, 'shared'));
copy(path.join(desktop, 'renderer.js'), path.join(ui, 'renderer.js'));
copy(path.join(desktop, 'chat.js'), path.join(ui, 'chat.js'));
copy(path.join(__dirname, 'bridge.js'), path.join(ui, 'bridge.js'));

// the web libraries the page loads, moved from node_modules/... to lib/... (Tauri won't package a node_modules folder)
const html = fs.readFileSync(path.join(desktop, 'index.html'), 'utf8');
for (const [, ref] of html.matchAll(/(?:src|href)="node_modules\/([^"]+)"/g)) copy(path.join(desktop, 'node_modules', ref), path.join(ui, 'lib', ref));

// bridge.js must define window.pty before any page script runs
const out = html.replace(/(src|href)="node_modules\//g, '$1="lib/')
  .replace('<script src="lib/', '<script src="bridge.js"></script>\n<script src="lib/');
if (!out.includes('bridge.js')) throw new Error('could not place bridge.js in index.html');

// build inputs that aren't in git: the CLI and the bundled ConPTY
const res = path.join(__dirname, 'src-tauri');
const conpty = path.join(desktop, 'node_modules', '@lydell', 'node-pty-win32-x64', 'prebuilds', 'win32-x64', 'conpty');
copy(path.join(conpty, 'conpty.dll'), path.join(res, 'resources', 'conpty.dll'));
copy(path.join(conpty, 'OpenConsole.exe'), path.join(res, 'resources', 'OpenConsole.exe'));
copy(path.join(desktop, 'cli', 'arkmax-agent.md'), path.join(res, 'resources', 'arkmax-agent.md'));
const cliExe = path.join(process.env.CARGO_TARGET_DIR || path.join(__dirname, 'cli', 'target'), 'release', 'arkmax.exe');
if (fs.existsSync(cliExe)) copy(cliExe, path.join(res, 'bin', 'arkmax.exe'));
else if (!fs.existsSync(path.join(res, 'bin', 'arkmax.exe'))) throw new Error('build the CLI first: cargo build --release in app/cli');
fs.writeFileSync(path.join(ui, 'index.html'), out);
console.log('built app/ui');
