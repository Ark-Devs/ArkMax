// Small UI helpers shared by both apps: DOM builder, square-stroke icons, terminal palette.
window.UI = {
  el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  },

  icons: {
    plus: 'M12 4v16M4 12h16',
    x: 'M5 5l14 14M19 5L5 19',
    splitRight: 'M3 4h18v16H3zM12 4v16',
    splitDown: 'M3 4h18v16H3zM3 12h18',
    zoom: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
    chev: 'M9 6l6 6-6 6',
    edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
    pin: 'M9 3h6l-1 6 4 4H6l4-4zM12 13v8',
    search: 'M10 3a7 7 0 100 14 7 7 0 000-14zM21 21l-6-6',
    side: 'M3 4h18v16H3zM9 4v16',
    gear: 'M10 2h4l.7 2.6 1.8.8 2.4-1.4 2.8 2.8-1.4 2.4.8 1.8L22 10v4l-2.6.7-.8 1.8 1.4 2.4-2.8 2.8-2.4-1.4-1.8.8L14 22h-4l-.7-2.6-1.8-.8-2.4 1.4-2.8-2.8 1.4-2.4-.8-1.8L2 14v-4l2.6-.7.8-1.8L4 5.1 6.8 2.3l2.4 1.4 1.8-.8zM12 9a3 3 0 100 6 3 3 0 000-6z',
    theme: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 3v18M12 7h6M12 11h8.6M12 15h8M12 19h4',
    folder: 'M3 6h7l2 2h9v11H3z',
    group: 'M3 4h8v7H3zM13 4h8v7h-8zM3 13h8v7H3zM13 13h8v7h-8z',
    back: 'M15 4l-8 8 8 8',
    send: 'M4 12h15M13 6l6 6-6 6',
    refresh: 'M20 12a8 8 0 11-2.4-5.7M20 4v5h-5',
    qr: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM18 18h3v3h-3zM18 14h3M14 18v3',
    phone: 'M7 2h10v20H7zM11 18h2',
    branch: 'M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9c0 6-12 3-12 9',
  },
  icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'i');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', this.icons[name]);
    s.appendChild(p);
    return s;
  },

  // status -> [css class, label]
  status(s) {
    return {
      running: ['running', 'Running'],
      input: ['input', 'Needs input'],
      done: ['done', 'Done'],
    }[s] || ['idle', 'Idle'];
  },

  shortPath(p, home) {
    if (!p) return '';
    if (home && p.toLowerCase().startsWith(home.toLowerCase())) p = '~' + p.slice(home.length);
    return p.length > 34 ? '…' + p.slice(-33) : p;
  },

  termTheme() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue('--t-' + n).trim();
    const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    const t = { background: v('bg'), foreground: v('fg'), cursor: v('cursor'), cursorAccent: v('bg'), selectionBackground: v('selection') };
    for (const n of names) {
      t[n] = v(n);
      t['bright' + n[0].toUpperCase() + n.slice(1)] = v('bright-' + n);
    }
    return t;
  },
};
