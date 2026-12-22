class Component extends DCLogic {
constructor(props) {
super(props);
this.state = { id: null, g: 'c', dark: false, W: 1216, H: 900 };
this.sec = {}; this.fc = {}; this.was = null;
this.rowRef = el => { this.row = el; };
this.rootRef = el => { this.el = el; };
this.areaRef = el => { this.box = el; if (this.ro) { this.ro.disconnect(); this.ro = null; } if (el && typeof ResizeObserver === 'function') { this.ro = new ResizeObserver(() => { const r = el.parentNode.getBoundingClientRect(), z = el.offsetWidth ? r.width / el.parentNode.offsetWidth : 1; const W = Math.round(r.width / z), H = Math.round(r.height / z); if (W && H && (W !== this.state.W || H !== this.state.H)) this.setState({ W, H }); }); this.ro.observe(el.parentNode); } };
this.V = __V__;
this.G = __G__;
this.K = __K__;
this.at = {}; this.V.forEach((x, i) => { this.at[x.i] = i; });
}
componentDidUpdate() {
if (this.was === this.state.id) return;
this.was = this.state.id;
if (this.box) this.box.scrollTop = this.state.id ? 0 : (this.top || 0);
if (this.row) this.row.scrollIntoView({ block: 'nearest' });
}
componentWillUnmount() { if (this.ro) this.ro.disconnect(); }
flag(k, n) { const c = k + ':' + (n || ''); if (!this.fc[c]) { const o = {}; this.K[k].forEach(x => { o[x] = x === n; }); this.fc[c] = o; } return this.fc[c]; }
view(x, one, W, H) {
const small = one && !x.P && W < 700, g = this.G.find(y => y.k === x.g), k = one && !small ? (x.P ? 'p' : 'w') : x.k;
let w, h, sc, fw, fh, tx = 0, ty = 0, parts;
if (one && !small) {
if (x.P) { h = Math.min(844, Math.max(680, H)); w = 390; sc = Math.min(1, H / h, W / w); }
else if (W >= 1080 && H >= 660) { w = Math.min(1440, W); h = Math.min(900, H); sc = 1; }
else { w = 1200; h = 760; sc = Math.min(1, W / w, H / h); }
fw = w * sc; fh = h * sc;
} else {
const n = small ? 1 : Math.max(1, Math.round((W + 20) / (g.t + 20))), cw = (W - 20 * (n - 1)) / n, base = cw / g.w, box = x.box || [g.w, g.h];
if (small) { sc = Math.min(1, W / box[0]); fh = box[1] * sc; } else { fh = g.h * base; sc = fh / box[1]; }
fw = box[0] * sc; w = box[0]; h = box[1];
if (fw > W) { fw = W; }
if (k === 'w') { w = 1280; h = 800; tx = -(x.x || 0); ty = -(x.y || 0); }
}
const all = k === 'w', has = c => !!x[c];
const o = { id: x.i, n: x.n, thumb: !one, full: one, open: () => this.go(x.i), inert: one ? undefined : '',
fw: Math.floor(fw * 100) / 100 + 'px', fh: fh + 'px', fc: one ? '' : 'fr', fr: x.P && one ? '36px' : one ? '16px' : '16px', fs: one ? '0 0 0 1px var(--ring), 0 18px 60px rgb(0 0 0 / 0.16)' : '0 0 0 1px var(--ring), 0 1px 3px rgb(0 0 0 / 0.04)',
w: w + 'px', h: h + 'px', tf: 'scale(' + sc + ') translate(' + tx + 'px, ' + ty + 'px)',
hasL: (all && !x.P) || k === 'l', hasC: !x.P && k !== 'o' && k !== 's', hasM: (all || k === 'm' || k === 'l') && !x.P, hasR: (all || k === 'r') && has('R'), hasO: (all || k === 'o') && has('O'), hasS: (all || k === 's') && has('S'), hasP: !!x.P,
l: this.flag('l', x.L), m: this.flag('m', k === 'l' && x.i !== 'l-empty' ? 'blank' : x.M), r: this.flag('r', x.R), o: this.flag('o', x.O), s: this.flag('s', x.S), p: this.flag('p', x.P),
bg: k === 'm' || k === 'r' || k === 'p' ? 'var(--base)' : 'var(--side)', cm: all || k === 'l' ? '8px 8px 8px 0' : '0', cr: all || k === 'l' ? '18px' : '0', cs: all || k === 'l' ? '0 0 0 1px var(--ring), 0 1px 3px rgb(0 0 0 / 0.04)' : 'none',
rw: k === 'r' ? '100%' : '368px', rb: k === 'r' ? '0' : '1px solid var(--line)', sb: k === 's' ? 'transparent' : 'var(--scrim)', ss: k === 's' ? 'none' : 'var(--float)',
mk: { run: x.mk === 'run', you: x.mk === 'you', err: x.mk === 'err' }, b1: x.sel === 1 ? 'var(--picked)' : 'transparent', s1: x.sel === 1 ? 'var(--lift)' : 'none', w1: x.sel !== 1 && x.mk === 'you' ? 600 : 400, b0: x.sel ? 'transparent' : 'var(--picked)', s0: x.sel ? 'none' : 'var(--lift)' };
return o;
}
go(id) { if (!this.state.id && this.box) this.top = this.box.scrollTop; this.setState({ id, g: id[0] }); if (this.el) this.el.focus({ preventScroll: true }); }
renderVals() {
const S = this.state, V = this.V, cur = S.id ? V[this.at[S.id]] : null, on = 'var(--picked)', up = 'var(--lift)';
const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const step = d => { const n = cur ? (this.at[cur.i] + d + V.length) % V.length : 0; this.go(V[n].i); };
const W = S.W - 48, H = S.H - 36;
const groups = this.G.map(g => { const L = V.filter(x => x.g === g.k), here = S.g === g.k; return { n: g.n, c: L.length, open: !!cur && here, cur: here ? 'true' : undefined, bg: here && !cur ? on : 'transparent', sh: here && !cur ? up : 'none',
pick: () => { if (cur) this.go(L[0].i); else { const el = this.sec[g.k]; this.hold = Date.now() + 700; this.setState({ g: g.k }); if (el) el.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' }); } },
items: cur && here ? L.map(x => ({ n: x.n, cur: x === cur ? 'page' : undefined, bg: x === cur ? on : 'transparent', sh: x === cur ? up : 'none', c: x === cur ? 'var(--ink)' : 'var(--soft)', pick: () => this.go(x.i), ref: x === cur ? this.rowRef : undefined })) : [] }; });
const secs = cur ? [{ n: '', head: false, mb: '0', just: 'center', ref: undefined, views: [this.view(cur, true, W, H - 60)] }]
: this.G.map(g => ({ n: g.n, head: true, mb: '28px', just: 'flex-start', ref: this.secRef(g.k), views: V.filter(x => x.g === g.k).map(x => this.view(x, false, W, H)) }));
return { root: this.rootRef, area: this.areaRef, list: undefined, theme: S.dark ? 'dk' : 'lt', groups, secs, one: !!cur, now: cur ? cur.n : '', pos: cur ? this.at[cur.i] + 1 + ' / ' + V.length : '', pad: cur ? '4px 24px 32px' : '8px 24px 28px',
back: () => this.setState({ id: null }), prev: () => step(-1), next: () => step(1),
th: { l: String(!S.dark), d: String(S.dark), pl: () => this.setState({ dark: false }), pd: () => this.setState({ dark: true }), bl: S.dark ? 'transparent' : 'var(--thb)', sl: S.dark ? 'none' : up, bd: S.dark ? 'var(--thb)' : 'transparent', sd: S.dark ? up : 'none' },
onGo: e => { if (!cur) return; const b = e.target.closest ? e.target.closest('[data-go]') : null; if (b && this.at[b.getAttribute('data-go')] !== undefined) this.go(b.getAttribute('data-go')); },
onKey: e => { if (/^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return; const k = e.key; if (k === 'Escape' && cur) { this.setState({ id: null }); } else if (k === 'ArrowDown' || k === 'ArrowRight') { if (!cur && k === 'ArrowDown') return; step(1); e.preventDefault(); } else if ((k === 'ArrowUp' || k === 'ArrowLeft') && cur) { step(-1); e.preventDefault(); } },
spy: () => { if (cur || !this.box || Date.now() < (this.hold || 0)) return; const t = this.box.getBoundingClientRect().top + 80; let g = 'c'; this.G.forEach(x => { const el = this.sec[x.k]; if (el && el.getBoundingClientRect().top <= t) g = x.k; }); if (g !== S.g) this.setState({ g }); } };
}
secRef(k) { if (!this['r_' + k]) this['r_' + k] = el => { this.sec[k] = el; }; return this['r_' + k]; }
}
