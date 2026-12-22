class Component extends DCLogic {
constructor(props) {
super(props);
this.tm = {};
this.state = {
open: true, dark: __DARK__, page: '__PAGE__', menu: '', dlg: '', q: '', find: '', key: '', code: '', draft: '', edit: '',
v: __CUR__, s: __SW__, cu: { c3: true }, ex: {},
who: 'C', acc: { C: 2, X: 1, A: 2, U: 2, K: 0, D: 0, O: 0, P: 0 }, ver: { C: 1 },
sw: false, wait: false, copied: false, chk: 0, rf: false,
ch: 0, rs: 0, sync: 1, base: null,
bin: { r1: 0, r2: 0 }, cl: 0, qr: false, left: 272,
join: 0, gh: 0, relay: false, gone: {}, nm: { mb: 'MacBook Pro', st: 'Studio Mac', im: 'Office iMac', ty: 'Tokyo Mini' }, all: false
};
}
after(k, ms, f) { clearTimeout(this.tm[k]); this.tm[k] = setTimeout(f, ms); }
stop(k) { clearTimeout(this.tm[k]); }
componentWillUnmount() { for (const k in this.tm) clearTimeout(this.tm[k]); }
componentDidUpdate() {
if (!this.used || document.activeElement !== document.body) return;
const el = [this.back, this.box].find(x => x && x.isConnected);
if (el) el.focus({ preventScroll: true });
}
renderVals() {
const S = this.state, set = x => this.setState(x), go = f => this.setState(f);
const O = __OPTS__, L = __LIGHT__, D = __DARKC__, PD = __PD__, CAPS = __CAPS__;
const v = {}, c = {}, m = {}, a = {}, w = {}, s = {};
// drop-downs
for (const k in O) {
v[k] = O[k][S.v[k]]; m[k] = S.menu === k;
a['open_' + k] = ev => { this.back = ev.currentTarget; set({ menu: S.menu === k ? '' : k }); };
O[k].forEach((x, i) => { c[k + i] = S.v[k] === i; a['pick_' + k + i] = () => { if (/^meth/.test(k)) this.stop('wait'); set({ menu: '', v: { ...S.v, [k]: i }, ...(k === 'theme' ? { dark: i === 2 } : {}), ...(/^meth/.test(k) ? { wait: false } : {}) }); }; });
}
w.menu = S.menu !== ''; a.shut = () => set({ menu: '' });
// switches; a project keeps its own changes on top of the defaults
const own = S.v.scope === 2, sbA = {}, sbB = {}, sj = {}, kn = {}, gn = {};
for (const k in S.s) {
const flip = own && S.cu[k], on = flip ? !S.s[k] : S.s[k];
s[k] = on; sbA[k] = on ? '#2468d4' : L.edge; sbB[k] = on ? '#2468d4' : D.edge; sj[k] = on ? 'flex-end' : 'flex-start';
a['tg_' + k] = () => own && /^c\d$/.test(k) ? set({ cu: { ...S.cu, [k]: !S.cu[k] } }) : set({ s: { ...S.s, [k]: !S.s[k] } });
}
// navigation
const nbA = {}, nbB = {}, nsA = {}, nsB = {}, nc = {};
const cat = { claude: 'providers', codex: 'providers', sync: 'capabilities' }[S.page] || S.page;
for (const k of ['general', 'providers', 'channels', 'capabilities', 'resources', 'computers', 'security', 'claude', 'codex', 'sync']) {
const on = cat === k; nc[k] = on ? 'page' : undefined;
nbA[k] = on ? L.sel : 'transparent'; nbB[k] = on ? D.sel : 'transparent'; nsA[k] = on ? L.shadow : 'none'; nsB[k] = on ? D.shadow : 'none';
a['go_' + k] = () => { this.stop('wait'); set({ page: k, menu: '', q: '', edit: '', wait: false, sw: false, find: '', key: '', all: false }); }; w['pg_' + k] = S.page === k;
}
a.close = () => set({ open: false, menu: '', q: '', dlg: '' }); a.open = () => set({ open: true }); w.win = S.open;
a.rf = () => { set({ rf: true }); this.after('rf', 900, () => go({ rf: false })); }; w.rf0 = !S.rf; w.rf1 = S.rf;
// general
a.check = () => { set({ chk: 1 }); this.after('chk', 1200, () => { go({ chk: 2 }); this.after('chk', 2500, () => go({ chk: 0 })); }); }; w.chk0 = S.chk === 0; w.chk1 = S.chk === 1; w.chk2 = S.chk === 2;
// providers
const setAcc = (k, x) => go(z => ({ acc: { ...z.acc, [k]: x } }));
const P = PD.map(([l, n, ver]) => ({ l, n, v: l === 'C' && S.ver.C === 0 ? '2.4.3' : ver, st: S.acc[l] }));
const pv = {
on: P.filter(x => x.st === 1 || x.st === 2).map(x => ({ ...x, ok: x.st === 2, nk: x.st === 1, go: () => set({ who: x.l, page: x.st === 2 ? 'claude' : 'codex', v: { ...S.v, methx: 0, metho: 0 }, wait: false, key: '', q: '' }) })),
off: P.filter(x => x.st === 0 || x.st === 3).map(x => ({ ...x, idle: x.st === 0, ing: x.st === 3, go: () => { setAcc(x.l, 3); this.after('in' + x.l, 2200, () => setAcc(x.l, 1)); }, no: () => { this.stop('in' + x.l); setAcc(x.l, 0); } }))
};
w.off = pv.off.length > 0;
const ready = String(P.filter(x => x.st === 2).length), me = P.find(x => x.l === S.who), up = S.ver[S.who] || 0;
const pr = { n: me.n, v: me.v, nx: '2.4.3' };
w.up0 = up === 0; w.up1 = up === 1; w.up2 = up === 2;
a.update = () => { set({ ver: { ...S.ver, [S.who]: 2 } }); this.after('up', 1600, () => go(z => ({ ver: { ...z.ver, C: 0 } }))); };
a.switch = () => { set({ sw: true }); this.after('wait', 3000, () => go({ sw: false })); }; a.noswitch = () => { this.stop('wait'); set({ sw: false }); }; w.sw0 = !S.sw; w.sw1 = S.sw;
const signedIn = () => go(z => ({ acc: { ...z.acc, [z.who]: 2 }, wait: false, key: '', code: '', page: 'providers' }));
const codex = S.who === 'X', meth = codex ? S.v.methx : S.v.metho, sg = {};
w.isx = codex; w.nox = !codex; w.m0 = meth === 0; w.m1 = meth === 1; w.m2 = meth === 2; w.wait0 = !S.wait; w.wait1 = S.wait;
a.wait = () => { set({ wait: true }); this.after('wait', 6000, signedIn); }; a.nowait = () => { this.stop('wait'); set({ wait: false }); };
a.wait2 = () => this.after('wait', 2500, signedIn); a.copy = () => { set({ copied: true }); this.after('cp', 1500, () => go({ copied: false })); }; w.cp0 = !S.copied; w.cp1 = S.copied;
a.code = ev => set({ code: ev.target.value }); w.cd0 = !S.code.trim(); w.cd1 = !w.cd0;
a.key = ev => set({ key: ev.target.value }); w.key0 = !S.key.trim(); w.key1 = !w.key0; a.inok = signedIn;
// ask in place
const yes = {
acc: () => ({ acc: { ...S.acc, [S.who]: 1 }, page: 'providers' }), feishu: () => ({ ch: 1 }), gh: () => ({ gh: 1, relay: false }), me: () => ({}),
st: () => ({ gone: { ...S.gone, st: true } }), ty: () => ({ gone: { ...S.gone, ty: true } }), im: () => ({ gone: { ...S.gone, im: true } })
};
for (const k in yes) { w['q_' + k] = S.q === k; w['n_' + k] = S.q !== k; a['ask_' + k] = () => set({ menu: '', q: k, edit: '' }); a['yes_' + k] = () => set({ q: '', ...yes[k]() }); }
a.no = () => set({ q: '', dlg: '' });
// channels
w.ch0 = S.ch === 0; w.ch1 = S.ch === 1; w.ch2 = S.ch === 2;
a.connect = () => { set({ ch: 2 }); this.after('ch', 4000, () => go({ ch: 0 })); }; a.noconnect = () => { this.stop('ch'); set({ ch: 1 }); };
w.rs0 = S.rs === 0; w.rs1 = S.rs === 1; w.rs2 = S.rs === 2;
a.resync = () => { set({ rs: 1 }); this.after('rs', 1200, () => { go({ rs: 2 }); this.after('rs', 1800, () => go({ rs: 0 })); }); };
// capabilities
w.proj = own; w.nort = S.v.scope !== 0; const cun = Object.values(S.cu).filter(Boolean).length; w.cus1 = own && cun > 0; w.cus0 = own && cun === 0; a.reset = () => set({ cu: {} });
const f = S.find.trim().toLowerCase(); let any = false;
for (const [g, rows] of CAPS) {
const id = g.split(' ')[0]; let seen = false, on = 0;
for (const [k, n, kids] of rows) {
const hit = !f || n.toLowerCase().includes(f) || kids.some(x => x.toLowerCase().includes(f)); w['sh_' + (k || 'pdf')] = hit; if (hit) seen = true;
if (!k) continue;
if (s[k]) on++;
w['cu_' + k] = own && !!S.cu[k]; a['un_' + k] = () => set({ cu: { ...S.cu, [k]: false } });
if (!kids.length) continue;
kn[k] = String(kids.filter((x, i) => s[k + '_' + i]).length);
const openKids = !!S.ex[k] || (f !== '' && !n.toLowerCase().includes(f)); w['x0_' + k] = !openKids; w['x1_' + k] = openKids; a['ex_' + k] = () => set({ ex: { ...S.ex, [k]: !S.ex[k] } });
a['tg_' + k] = () => { const to = !S.s[k], z = { ...S.s, [k]: to }; kids.forEach((x, i) => { z[k + '_' + i] = to; }); set({ s: z }); };
kids.forEach((x, i) => { a['tg_' + k + '_' + i] = () => { const z = { ...S.s, [k + '_' + i]: !S.s[k + '_' + i] }; z[k] = kids.some((y, j) => z[k + '_' + j]); set({ s: z }); }; });
}
gn[id] = String(on); w['gs_' + id] = seen; if (seen) any = true;
}
w.nomatch = !any; a.find = ev => set({ find: ev.target.value });
// config sync
const SY = { m1: ['Add to Codex, Cursor', true], m2: ['', true], m3: ['', false], k1: ['Add to Codex', true], k2: ['', true] };
const b0 = S.base || { m1: null, m2: true, m3: true, k1: null, k2: true }, sd = {}; let n = 0, cut = 0;
for (const k in SY) {
const on = S.s[k], was = b0[k]; w['sy_' + k] = was !== 'gone'; sd[k] = was === true ? '' : SY[k][0]; w['so_' + k] = on; w['sf_' + k] = !on;
if (was !== 'gone' && was !== on) { n++; if (!on) cut++; }
}
const syn = n === 1 ? '1 change' : n + ' changes', syd = n === 0 ? 'Synced' : syn;
w.f0 = S.sync === 1 && n === 0; w.f1 = S.sync === 1 && n > 0; w.f2 = S.sync === 2; w.f3 = S.sync === 3;
const run = () => { set({ sync: 3 }); this.after('sy', 1200, () => go(z => { const b = {}; for (const k in SY) b[k] = b0[k] === 'gone' ? 'gone' : z.s[k] ? true : 'gone'; return { sync: 1, base: b }; })); };
a.sync = () => cut > 0 ? set({ sync: 2 }) : run(); a.nosync = () => set({ sync: 1 }); a.dosync = run;
// resources
const r = S.bin, put = (k, x) => set({ bin: { ...r, [k]: x }, dlg: '' });
for (const k of ['r1', 'r2']) { w[k] = r[k] === 0; w['kp_' + k] = r[k] === 1; a['keep_' + k] = () => put(k, 1); a['unkeep_' + k] = () => put(k, 0); a['del_' + k] = () => set({ dlg: k }); a['yes_' + k] = () => put(k, 2); w['dl_' + k] = S.dlg === k; }
const due = (w.r1 ? 1 : 0) + (w.r2 ? 1 : 0); w.due = due > 0; w.kept = w.kp_r1 || w.kp_r2;
const fr = (S.cl === 2 ? 1.8 : 0) + (r.r1 === 2 ? 1.2 : 0), nw = 18 - (S.cl === 2 ? 12 : 0);
const st = { w: (3.1 - fr).toFixed(1) + ' GB', t: (4.5 - fr).toFixed(1) + ' GB', n: String(nw), p: r.r2 === 2 ? '2' : '3' };
a.clean = () => { set({ cl: 1 }); this.after('cl', 1300, () => go({ cl: 2 })); }; w.cl0 = S.cl === 0; w.cl1 = S.cl === 1; w.cl2 = S.cl === 2;
// computers
w.join = S.join < 2 && S.gh === 0; w.join0 = S.join === 0; w.join1 = S.join === 1; a.verify = () => set({ join: 1 }); a.nojoin = () => set({ join: 3 }); a.dojoin = () => set({ join: 2, gone: { ...S.gone, im: false } });
w.gh0 = S.gh === 0; w.gh1 = S.gh === 1; w.gh2 = S.gh === 2; w.rl0 = !S.relay; w.rl1 = S.relay && S.gh === 1; a.relay = () => set({ relay: true }); a.norelay = () => set({ relay: false });
a.login = () => { set({ gh: 2, relay: false }); this.after('gh', 3500, () => go({ gh: 0 })); }; a.nologin = () => { this.stop('gh'); set({ gh: 1 }); };
const inn = S.gh === 0; w.pc_mb = true; w.pc_st = inn && !S.gone.st; w.pc_im = inn && S.join === 2 && !S.gone.im; w.pc_ty = inn && !S.gone.ty;
for (const k of ['mb', 'st', 'im', 'ty', 'feishu', 'gh', 'me', 'sf', 'ed']) { m['mo_' + k] = S.menu === 'mo_' + k; a['mo_' + k] = ev => { this.back = ev.currentTarget; set({ menu: S.menu === 'mo_' + k ? '' : 'mo_' + k }); }; }
for (const k of ['mb', 'st', 'im']) { w['ed1_' + k] = S.edit === k; w['ed0_' + k] = S.edit !== k; a['ren_' + k] = () => set({ menu: '', edit: k, draft: S.nm[k], q: '' }); }
a.draft = ev => set({ draft: ev.target.value }); a.noname = () => set({ edit: '' }); a.name = () => set({ edit: '', nm: { ...S.nm, [S.edit]: S.draft.trim() || S.nm[S.edit] } });
// security
const tick = () => this.after('left', 1000, () => { go(z => z.qr ? { left: Math.max(0, z.left - 1) } : {}); if (this.state.qr) tick(); });
a.qr = () => { if (!S.qr) tick(); set({ qr: !S.qr, left: 300 }); }; w.qr0 = !S.qr; w.qr1 = S.qr; const left = Math.floor(S.left / 60) + ':' + String(S.left % 60).padStart(2, '0');
w.b_sf = !S.gone.sf; w.b_ed = !S.gone.ed; w.others = w.b_sf || w.b_ed; a.out_sf = () => set({ menu: '', gone: { ...S.gone, sf: true } }); a.out_ed = () => set({ menu: '', gone: { ...S.gone, ed: true } });
w.all0 = !S.all; w.all1 = S.all; a.all = () => { set({ all: true }); this.after('all', 4000, () => go({ all: false })); }; a.doall = () => { this.stop('all'); set({ all: false, gone: { ...S.gone, sf: true, ed: true } }); };
const key = ev => { if (ev.key !== 'Escape') return; if (S.menu) set({ menu: '' }); else if (S.dlg || S.q || S.edit) set({ dlg: '', q: '', edit: '' }); else if (S.sync === 2) set({ sync: 1 }); else if (cat !== S.page) a['go_' + cat](); else if (S.open) set({ open: false }); };
return { onKey: key, touch: () => { this.used = true; }, box: el => { this.box = el; }, light: !S.dark, dark: S.dark, v, c, m, a, w, s, sbA, sbB, sj, kn, gn, nbA, nbB, nsA, nsB, nc, due, st, pv, pr, sg, ready, sd, syn, syd, left, find: S.find, kval: S.key, cval: S.code, cutq: cut === 1 && !S.s.m3 ? 'Remove old-search from 3 providers?' : cut === 1 ? 'Remove 1 item from your providers?' : 'Remove ' + cut + ' items from your providers?', draft: S.draft, nm: S.nm, cusn: String(cun) };
}
}
