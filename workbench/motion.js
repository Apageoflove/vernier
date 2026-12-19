/* Small decorative SVG motifs. Motion lives in motion.css so reduced-motion and CSP rules apply in one place. */
(() => {
  const H = window.H;
  const NS = 'http://www.w3.org/2000/svg';
  function node(tag, attrs, ...kids) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
    el.append(...kids);
    return el;
  }
  function frame(cls, viewBox, ...kids) {
    return node('svg', { class: 'motif ' + cls, viewBox, 'aria-hidden': 'true', focusable: 'false' }, ...kids);
  }
  /** The 衡 balance: a beam that settles back and forth over a fixed post, with graduation ticks. */
  function scale() {
    const ticks = node('g', { class: 'm-ticks' });
    for (let x = 14; x <= 146; x += 8) ticks.append(node('line', { x1: x, y1: 92, x2: x, y2: x % 32 === 14 ? 86 : 89 }));
    const pan = side => node('g', { class: 'm-pan m-pan-' + side },
      node('path', { class: 'm-string', d: side === 'l' ? 'M34 30 L24 52 M34 30 L44 52' : 'M126 30 L116 52 M126 30 L136 52' }),
      node('path', { class: 'm-dish', d: side === 'l' ? 'M20 52 h28 a14 6 0 0 1 -28 0z' : 'M112 52 h28 a14 6 0 0 1 -28 0z' }));
    return frame('motif-scale', '0 0 160 100',
      node('path', { class: 'm-post', d: 'M80 26 V80 M66 80 h28' }),
      node('g', { class: 'm-beam' }, node('line', { class: 'm-bar', x1: 30, y1: 30, x2: 130, y2: 30 }), node('circle', { class: 'm-pivot', cx: 80, cy: 30, r: 3.2 }), pan('l'), pan('r')),
      ticks);
  }
  /** Three weights rising in turn; used while a turn is running. */
  function working() {
    return frame('motif-working', '0 0 18 12', ...[0, 1, 2].map(i => node('rect', { class: 'm-weight', x: 1 + i * 6, y: 2, width: 4, height: 8, rx: 1.5 })));
  }
  /** A slow orbit around a dot; the assistant's empty state. */
  function orbit() {
    return frame('motif-orbit', '0 0 100 100',
      node('circle', { class: 'm-ring', cx: 50, cy: 50, r: 34 }),
      node('circle', { class: 'm-ring m-ring-2', cx: 50, cy: 50, r: 22 }),
      node('circle', { class: 'm-core', cx: 50, cy: 50, r: 7 }),
      node('g', { class: 'm-orbiter' }, node('circle', { class: 'm-sat', cx: 50, cy: 16, r: 4 })),
      node('g', { class: 'm-orbiter m-orbiter-2' }, node('circle', { class: 'm-sat m-sat-2', cx: 50, cy: 28, r: 2.6 })));
  }
  H.motif = { scale, working, orbit };
})();
