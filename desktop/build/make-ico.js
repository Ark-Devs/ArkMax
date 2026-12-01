// Packs PNGs into a Windows .ico (PNG-compressed entries, Vista+). usage: node make-ico.js out.ico a16.png a32.png ...
const fs = require('fs');
const [out, ...pngs] = process.argv.slice(2);
const imgs = pngs.map((f) => fs.readFileSync(f));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(imgs.length, 4);
let offset = 6 + 16 * imgs.length;
const dir = imgs.map((png) => {
  const w = png.readUInt32BE(16); // PNG IHDR width
  const h = png.readUInt32BE(20);
  const e = Buffer.alloc(16);
  e.writeUInt8(w >= 256 ? 0 : w, 0);
  e.writeUInt8(h >= 256 ? 0 : h, 1);
  e.writeUInt16LE(1, 4);  // color planes
  e.writeUInt16LE(32, 6); // bits per pixel
  e.writeUInt32LE(png.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += png.length;
  return e;
});
fs.writeFileSync(out, Buffer.concat([header, ...dir, ...imgs]));
console.log('wrote', out, imgs.length, 'sizes');
