from kit import *
h_=lambda x:'{{ '+x+' }}'
IF=lambda c,x,d='false': f'<sc-if value="{h_(c)}" hint-placeholder-val="{h_(d)}">{x}</sc-if>'
FOR=lambda l,v,x,n=3: f'<sc-for list="{h_(l)}" as="{v}" hint-placeholder-count="{n}">{x}</sc-for>'
def on(b,fn,extra=''): return b.replace('<button type="button"',f'<button type="button" onClick="{h_(fn)}"{extra}',1)
def pick_mark(v,t): return ''.join(IF(f'{v}.{k}',mark(k,t)) for k in('run','you','err'))
def left(t,w=248):
    head=IF('it.head',f'<div style="margin-top: 14px; height: 32px; display: flex; align-items: center; color: {t["soft"]}"><button type="button" class="hd" aria-expanded="{h_("it.open")}" onClick="{h_("it.toggle")}" style="{RESET} flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 10px">{slot(IF("it.pin",ic("pin"))+IF("it.mac",ic("monitor"))+IF("it.bin",ic("archive")))}<span style="min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{h_("it.name")}</span><span class="chev" style="margin-left: -6px; transform: {h_("it.turn")}; transition: transform 160ms">{ic("down")}</span><span style="margin-left: auto">{h_("it.note")}</span></button>'+IF('it.add',on(ib('plus','New project manager',t),'it.add'))+'</div>')
    pin=f'<span class="act" style="position: absolute; top: 2px; right: 2px">{on(ib("pin","Pin",t,c=t["soft"]),"it.doPin").replace("aria-label=%sPin%s"%(chr(34),chr(34)),"aria-label=%s{{ it.pinLabel }}%s"%(chr(34),chr(34)))}</span>'
    line=IF('it.row',f'<div class="pm" style="position: relative">'+on(row(h_('it.name'),t,lead=pick_mark('it',t)).replace('class="row"',f'class="row" aria-current="{h_("it.cur")}"',1).replace('gap: 10px;">',f'gap: 10px; background: {h_("it.bg")}; box-shadow: {h_("it.sh")}; font-weight: {h_("it.w")}">',1),'it.pick')+pin+'</div>','true')
    rt=on(row('Router',t,lead=ic('bell'),right=IF('need',num(h_('need'),t),'true')).replace('gap: 10px;">',f'gap: 10px; background: {h_("routerBg")}; box-shadow: {h_("routerSh")}">',1),'a.router')
    return f'<nav aria-label="Workspace" style="width: {w}px; flex: none; box-sizing: border-box; padding: 44px 8px 8px; display: flex; flex-direction: column">{rt}<div class="list" style="flex: 1; min-height: 0; overflow: hidden auto; margin: 0 -8px; padding: 0 8px">{FOR("items","it",head+line,12)}</div><div style="flex: none; padding-top: 8px; display: flex; align-items: center; gap: 2px"><div style="flex: 1; min-width: 0">{row("Account",t,lead=ic("user"))}</div><button type="button" class="row" aria-label="Usage 62%" style="{RESET} height: 36px; padding: 0 10px; border-radius: 9999px; display: flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums">{ic("glass")}{soft("62%",t)}</button>{ib("gear","Settings",t,s=36)}</div></nav>'
def me(x,t): return f'<div style="align-self: flex-end; max-width: 78%; padding: 9px 16px; border-radius: 20px; background: {t["fill"]}; overflow-wrap: anywhere">{x}</div>'
def filec(x,t): return f'<button type="button" class="card" style="{RESET} align-self: flex-start; min-width: 260px; height: 48px; padding: 0 18px 0 16px; border-radius: 16px; box-shadow: inset 0 0 0 1px {t["line"]}; display: flex; align-items: center; gap: 12px">{ic("file")}<span>{x}</span></button>'
def runline(x,s,t): return f'<div style="display: flex; align-items: center; gap: 10px; color: {t["soft"]}">{m_run(t["ink"],16)}<span>{x}</span><span style="font-variant-numeric: tabular-nums">{s}</span></div>'
def quiet_(x,t): return f'<div style="height: 26px; display: flex; align-items: center; gap: 4px; color: {t["soft"]}">{x}{ic("right")}</div>'
def composer(t,h=24):
    """the message box. What waits for you, or went wrong, sits on its top edge"""
    trig=on(f'<button type="button" class="tx" aria-haspopup="dialog" aria-label="Model" style="{RESET} height: 36px; padding: 0 8px 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 6px; white-space: nowrap; color: {t["soft"]}">{h_("sv.t")}{ic("down")}</button>','a.model')
    snd=lambda bg,c,i,lab,fn='': (on if fn else (lambda b,f:b))(f'<button type="button" aria-label="{lab}" style="{RESET} padding: 0; width: 36px; height: 36px; flex: none; border-radius: 9999px; background: {bg}; color: {c}; display: grid; place-items: center">{i}</button>',fn)
    stop=f'<span style="width: 12px; height: 12px; border-radius: 3px; background: {t["base"]}"></span>'
    s=IF('s0',snd(t['fill'],t['dis'],ic('up'),'Send'),'true')+IF('s1',snd(ACT['fill'],ACT['text'],ic('up'),'Send','a.send'))+IF('s2',snd(t['ink'],t['base'],stop,'Stop','a.stop'))
    x_=lambda b: on(b,'a.hide')
    q=askt(t,h_('c.q'),on(opt_('A',h_('c.a'),t),'a.ansA')+on(opt_('B',h_('c.b'),t),'a.ansB')).replace('<button type="button" aria-label="Not now"',f'<button type="button" onClick="{h_("a.hide")}" aria-label="Not now"',1)
    e=strip('Codex is out of quota until 15:05',t,on(bt('Use Claude Code','sec',t,32),'a.retry')).replace('<button type="button" aria-label="Dismiss"',f'<button type="button" onClick="{h_("a.hide")}" aria-label="Dismiss"',1)
    return f'<div class="comp" style="box-sizing: border-box; border-radius: 26px; overflow: hidden; background: {t["base"]}; box-shadow: 0 0 0 1px {t["rim"]}, 0 4px 20px rgb(0 0 0 / 0.05)">{IF("trayQ",q)}{IF("trayE",e)}<div style="padding: 16px 12px 12px 20px; display: flex; flex-direction: column; gap: 10px"><textarea aria-label="Message" rows="1" value="{h_("text")}" onChange="{h_("a.type")}" placeholder="{h_("ph")}" style="{RESET} cursor: text; display: block; width: 100%; height: {h}px; padding: 0; resize: none; outline: none; line-height: 24px"></textarea><div style="display: flex; align-items: center; gap: 4px; margin-left: -10px">{ib("plus","Add files",t,s=36)}<span style="flex: 1"></span>{trig}{s}</div></div></div>'
def bar(x,acts,t,pl=24): return f'<header style="height: 56px; flex: none; box-sizing: border-box; padding: 0 12px 0 {pl}px; display: flex; align-items: center; gap: 4px"><h2 style="margin: 0; flex: 1; min-width: 0; font-size: 15px; line-height: 22px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{x}</h2>{acts}</header>'
CC='width: 100%; max-width: 680px; margin-left: auto; margin-right: auto; box-sizing: border-box'
def conv(t):
    p=lambda x:f'<p style="margin: 0; text-wrap: pretty">{x}</p>'
    talk=IF('c.said',me(h_('c.said'),t),'true')+IF('c.reply',p(h_('c.reply')),'true')+IF('c.file',filec(h_('c.file'),t),'true')+FOR('c.more','g',IF('g.me',f'<div style="display: flex; flex-direction: column">{me(h_("g.x"),t)}</div>')+IF('g.pm',p(h_('g.x'))),0)
    talk+=IF('c.run',runline(h_('c.doing'),h_('c.t'),t),'true')+IF('c.err',quiet_('Stopped after 4m',t))
    acts=ib('message','Side chat',t)+ib('terminal','Terminal',t)+ib('folder','Browse project files',t)+on(ib('panel','Work',t).replace('place-items: center;',f'place-items: center; background: {h_("rbg")};',1),'a.right')
    pop=f'<div style="position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 6">{IF("pop1",modellive(t))}</div>'
    fresh=IF('c.fresh',f'<div style="flex: 1; min-height: 0; padding: 0 24px 56px; display: flex; flex-direction: column; justify-content: center"><div style="{CC}; position: relative">{pop}{composer(t,48)}</div></div>')
    old=IF('c.old',f'<div style="flex: 1; min-height: 0; overflow: hidden; padding: 12px 24px 0; display: flex; flex-direction: column"><div style="{CC}; flex: 1 0 auto; display: flex; flex-direction: column; gap: 20px; line-height: 26px">{talk}</div></div><div style="flex: none; padding: 16px 24px 20px"><div style="{CC}; position: relative">{pop}{composer(t)}</div></div>','true')
    return f'<section aria-label="Conversation" style="flex: 1; min-width: 0; display: flex; flex-direction: column">{bar(h_("name"),acts,t)}{fresh}{old}</section>'
def work(t,w=336):
    r_=on(row(h_('x.n'),t,lead=pick_mark('x',t),right=soft(h_('x.r'),t,'font-variant-numeric: tabular-nums')).replace('gap: 10px;">',f'gap: 10px; font-weight: {h_("x.w")}">',1),'x.go')
    gr=IF('x.graph',f'<div style="padding: 4px 16px 8px 38px">{graph(dict(a="on",b="on",c="you",d="run",e="off"),t,250)}</div>')
    ls=FOR('work','x',IF('x.head',gh(h_('x.n'),t,top=12))+IF('x.item',r_+gr),6)
    return f'<aside aria-label="Work" style="width: {w}px; flex: none; box-sizing: border-box; border-left: 1px solid {t["line"]}; display: flex; flex-direction: column">{bar("Work",on(ib("x","Hide work",t,c=t["soft"]),"a.right"),t,20)}<div style="flex: 1; min-height: 0; overflow: hidden; margin-top: -12px; padding: 0 8px">{ls}{IF("noWork",f"""<div style="height: 600px">{empty(t,"panel","Nothing running")}</div>""")}</div></aside>'
def modellive(t,w=300):
    hd=on(f'<button type="button" class="mi" aria-label="Provider" aria-expanded="{h_("mp.provs")}" style="{RESET} width: 100%; height: 44px; padding: 4px 16px 0; display: flex; align-items: center; gap: 4px; font-weight: 600">{h_("mp.p")}<span style="color: {t["soft"]}; transform: {h_("mp.turn")}; transition: transform 160ms">{ic("down")}</span></button>','a.provs')
    it=lambda l: FOR(l,'x',on(f'<button type="button" role="menuitemradio" class="mi" aria-checked="{h_("x.on")}" style="{RESET} width: 100%; height: 36px; padding: 0 16px; display: flex; align-items: center; gap: 10px"><span style="flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{h_("x.n")}</span>{soft(h_("x.r"),t)}{IF("x.on",ic("check"))}</button>','x.pick'),4)
    dot=on(f'<button type="button" class="ef" aria-label="{h_("x.n")}" style="{RESET} padding: 0; width: 20px; height: 32px; display: grid; place-items: center"><span style="width: {h_("x.s")}; height: {h_("x.s")}; border-radius: 9999px; background: {h_("x.c")}; transition: background 120ms"></span></button>','x.pick')
    ef=f'<div style="height: 44px; padding: 0 16px; display: flex; align-items: center; gap: 10px"><span style="flex: 1">Effort</span><span style="display: flex; align-items: center">{FOR("mp.ef","x",dot,5)}</span><span style="min-width: 56px; text-align: right; color: {t["soft"]}">{h_("mp.e")}</span></div>'
    ln=f'<div aria-hidden="true" style="height: 1px; margin: 8px 16px; background: {t["line"]}"></div>'
    nt=IF('mp.note',f'<div style="min-height: 44px; padding: 0 16px; display: flex; align-items: center; gap: 10px"><span style="flex: 1">{h_("mp.note")}</span>{on(bt("Sign in","sec",t),"a.sign")}</div>')
    g1=lambda x:x.replace('flex: none;','flex: none; width: 100%;',1)
    ft=f'<div style="margin: 8px 16px 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px">{g1(on(bt("Cancel","sec",t,36,px=0),"a.mcancel"))}<span style="display: flex">{IF("mp.can",g1(on(bt("Save","pri",t,36,px=0),"a.msave")))}{IF("mp.no",g1(bt("Save","pri",t,36,"off",px=0)),"true")}</span></div>'
    return f'<div role="dialog" aria-label="Change model" style="width: {w}px; box-sizing: border-box; padding: 6px 0 16px; border-radius: 24px; background: {t["base"]}; box-shadow: {t["float"]}; line-height: 22px">{hd}{IF("mp.provs",it("mp.pl"))}{IF("mp.models",it("mp.ml")+ln+ef,"true")}{nt}{ft}</div>'
def dialog(t,w=560):
    fr=lambda lab_,x,h: f'<label style="min-height: {h}px; box-sizing: border-box; padding: 14px 24px; display: flex; gap: 16px; line-height: 24px"><span style="width: 88px; flex: none">{lab_}</span>{x}</label>'
    nm=f'<input aria-label="Name" value="{h_("d.name")}" onChange="{h_("a.name")}" ref="{h_("nameBox")}" disabled="{h_("d.busy")}" autocomplete="off" style="{RESET} cursor: text; flex: 1; min-width: 0; height: 24px; padding: 0; outline: none; line-height: 24px">'
    mem=f'<textarea aria-label="Memory" value="{h_("d.mem")}" onChange="{h_("a.mem")}" disabled="{h_("d.busy")}" style="{RESET} cursor: text; display: block; flex: 1; min-width: 0; height: 76px; padding: 0; resize: none; outline: none; line-height: 24px"></textarea>'
    cm=f'<div style="position: absolute; left: 0; bottom: calc(100% + 8px); z-index: 3">{menu([on(mrow("MacBook Pro",t),"a.mac0").replace("</button>",IF("d.m0",ic("check"),"true")+"</button>"),on(mrow("Studio Mac",t),"a.mac1").replace("</button>",IF("d.m1",ic("check"))+"</button>"),mrow("Tokyo Mini",t,right="Offline",off=True)],t,240)}</div>'
    c1=f'<span style="position: relative">{on(chip(h_("d.mac"),t,"monitor"),"a.macs")}{IF("d.menu",cm)}</span>'
    c2=on(chip(h_("d.folder"),t,'folder'),'a.folder')
    c3=f'<span style="position: relative">{on(chip(h_("dm.t"),t),"a.dmodel")}<span style="position: absolute; left: 0; bottom: calc(100% + 8px); z-index: 3">{IF("pop2",modellive(t))}</span></span>'
    go=IF('d.g0',bt('Create','pri',t,36,'off'),'true')+IF('d.g1',on(bt('Create','pri',t),'a.create'))+IF('d.g2',bt('Create','pri',t,36,'busy'))
    er=IF('d.err',strip(h_('d.err'),t,close=False,px=24,h=48).replace('padding: 10px 10px 10px 24px','padding: 0 24px 8px'))
    return f'<div style="position: absolute; inset: 0; z-index: 5; display: grid; place-items: center"><button type="button" class="scrim" aria-label="Close" onClick="{h_("a.close")}" style="{RESET} position: absolute; inset: 0; background: {t["scrim"]}; cursor: default"></button><div role="dialog" aria-label="New project manager" class="dlg" style="position: relative; width: {w}px; box-sizing: border-box; border-radius: 24px; background: {t["base"]}; box-shadow: {t["float"]}">{whead("New project manager",t,on(ib("x","Close",t,c=t["soft"]),"a.close"))}{er}{fr("Name",nm,52)}{hl_(t,"0 24px")}{fr("Memory",mem,104)}<div style="padding: 16px 24px 24px; display: flex; align-items: center; gap: 8px">{c1}{c2}{c3}<span style="margin-left: auto; display: flex">{go}</span></div></div></div>'
JS=r'''class Component extends DCLogic {
constructor(props) {
super(props);
this.tm = [];
const o = (id, n, mac, st) => ({ id, n, mac, st });
this.state = { sel: 'xq', shut: { bin: true, tokyo: true }, pins: ['xq', 'bk'], right: true, text: '', dlg: false, d: null, menu: false, pop: 0, sv: { p: 0, m: 'Opus', e: 3 }, dr: { p: 0, m: 'Opus', e: 3 }, provs: false, inn: [true, true, true, false], said: {}, hid: {},
pm: [o('xq', '星桥支付', 'mbp', 'run'), o('bk', '个人博客', 'mbp', ''), o('lw', '论文排版模板', 'mbp', ''), o('yy', '家庭影音库', 'mbp', 'you'), o('jj', '播客剪辑工具', 'mbp', 'run'), o('hq', '行情抓取', 'mbp', 'err'), o('yc', '开源压测工具', 'studio', 'you'), o('sj', '数据标注', 'studio', '')] };
}
componentWillUnmount() { this.tm.forEach(clearTimeout); }
later(f, ms) { this.tm.push(setTimeout(f, ms)); }
renderVals() {
const S = this.state, set = x => this.setState(x), g = __G__;
const MAC = [['mbp', 'MacBook Pro'], ['studio', 'Studio Mac'], ['tokyo', 'Tokyo Mini']];
const cur = S.pm.find(x => x.id === S.sel), st = cur ? cur.st : '';
const put = (id, ch) => this.setState(z => ({ pm: z.pm.map(x => x.id === id ? { ...x, ...ch } : x) }));
const say = (id, x) => this.setState(z => ({ said: { ...z.said, [id]: [...(z.said[id] || []), x].slice(-4) } }));
// ---- left column
const open = mac => set({ dlg: true, pop: 0, menu: false, provs: false, d: { name: '', mem: '', mac, folder: '', busy: false, m: { p: 0, m: 'Opus', e: 3 } } });
const line = x => ({ row: true, name: x.n, run: x.st === 'run', you: x.st === 'you', err: x.st === 'err', w: x.st === 'you' ? 600 : 400, bg: S.sel === x.id ? g.picked : 'transparent', sh: S.sel === x.id ? g.lift : 'none', cur: S.sel === x.id ? 'page' : undefined, pick: () => set({ sel: x.id, pop: 0, text: '' }), pinLabel: (S.pins.includes(x.id) ? 'Unpin ' : 'Pin ') + x.n, doPin: () => set({ pins: S.pins.includes(x.id) ? S.pins.filter(y => y !== x.id) : [...S.pins, x.id] }) });
const group = (id, name, icon, rows, more) => [{ head: true, name, [icon]: true, open: !S.shut[id], turn: S.shut[id] ? 'rotate(-90deg)' : 'none', note: '', toggle: () => set({ shut: { ...S.shut, [id]: !S.shut[id] } }), ...more }, ...(S.shut[id] ? [] : rows.map(line))];
let items = [];
const pinned = S.pins.map(i => S.pm.find(x => x.id === i)).filter(Boolean);
if (pinned.length) items = group('pin', 'Pinned', 'pin', pinned, {});
for (const [id, n] of MAC) items.push(...group(id, n, 'mac', S.pm.filter(x => x.mac === id && !S.pins.includes(x.id)), id === 'tokyo' ? { note: 'Offline' } : { add: () => open(id) }));
items.push(...group('bin', 'Archived', 'bin', [], {}));
// ---- conversation
const T = {
xq: { said: '先把限流和重复扣款修掉', reply: '已建好 3 张互不冲突的任务图，正在并行推进。限流方案写好了，可以先看。', file: '限流方案.md', doing: 'Running tests', t: '12s' },
bk: { said: '把首页的字号再调大一点', reply: '改好了，正文从 15 调到 17，手机上也看过。' },
lw: { said: '参考文献按学校的格式排', reply: '排好了，一共 42 条，有 3 条缺年份，我标在文末。' },
yy: { said: '把去年的照片按地点分好', reply: '分好了 1,204 张。还有 86 张没有定位，大部分是微信里存下来的。', q: '没有定位的照片放哪里？', why: '大部分是微信里存下来的。', a: '单独放一个文件夹', b: '按拍摄日期放' },
jj: { said: '把第 12 期的口头禅剪掉', reply: '找到 63 处，正在一处一处剪。', doing: 'Editing audio', t: '4m' },
hq: { said: '每小时抓一次行情', reply: '昨天的都抓到了，今天早上停了。', why: '' },
yc: { said: '压到每秒 5000 次看看', reply: '压到 3200 就开始超时，瓶颈在数据库。加一层缓存大概能到 6000，代价是数据会晚 1 秒。', q: '要不要加一层缓存？', why: '加了大概能到 6000，代价是数据会晚 1 秒。', a: '加上，晚 1 秒可以接受', b: '不加，先优化查询' },
sj: { said: '导出上周标好的数据', reply: '导出了 3,180 条，已经去重。' }
}[S.sel] || {};
const c = { old: st !== 'fresh', fresh: st === 'fresh', run: st === 'run', err: st === 'err', ask: st === 'you' && !!T.q, doing: 'Thinking', t: '', ...T, more: S.said[S.sel] || [] };
const go = (id, x) => { put(id, { st: 'run' }); this.later(() => { if ((this.state.pm.find(y => y.id === id) || {}).st !== 'run') return; put(id, { st: '' }); say(id, { pm: true, x }); }, 9000); };
// ---- right column
const it = (n, k, r, more) => ({ item: true, n, r: r || '', run: k === 'run', you: k === 'you', err: k === 'err', w: k === 'you' ? 600 : 400, go: () => {}, ...more }), hd = n => ({ head: true, n });
const first = T.said || ((S.said[S.sel] || []).find(x => x.me) || {}).x || '';
const work = S.sel === 'xq' && st === 'run' ? [hd('Needs you'), it('上游失败缓存设多久', 'you'), hd('In progress'), it('按厂商拆分额度窗口', 'run', '2/5', { graph: true }), it('修复回调重复扣款', 'run'), it('排查探活超时', 'err'), hd('Done'), it('Webhook 验签加固', ''), it('重试风暴复盘', '')]
: st === 'you' ? [hd('Needs you'), it(T.q, 'you')] : st === 'run' ? [hd('In progress'), it(first, 'run')] : st === 'err' ? [hd('In progress'), it('每小时抓取', 'err')] : st === 'fresh' ? [] : [hd('Done'), it(first, '')];
// ---- model
const E5 = ['Default', 'Low', 'Medium', 'High', 'Extra', 'Max'], E6 = ['Default', 'Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra'], E3 = ['Default', 'Low', 'Medium', 'High'];
const P = [{ n: 'Claude Code', m: ['Fable', 'Opus', 'Sonnet', 'Haiku'], e: E5 }, { n: 'Codex', m: ['GPT-6.1-Sol', 'GPT-6-Astra', 'GPT-6.1 Terra', 'GPT-6-Luna'], e: E6 }, { n: 'Antigravity', m: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen'], e: E3 }, { n: 'Kimi Code', m: ['Kimi K3'], e: E3 }];
const dr = S.dr, q = P[dr.p], base = S.dlg && S.d ? S.d.m : S.sv, inn = S.inn[dr.p], edit = x => set({ dr: { ...dr, ...x } });
const shown = m => ({ t: m.m + (m.e ? ' ' + P[m.p].e[m.e] : '') });
const mp = { p: q.n, provs: S.provs, models: !S.provs, turn: S.provs ? 'rotate(180deg)' : 'none', e: dr.e ? q.e[dr.e] : 'Default', note: inn || S.provs ? '' : 'Not signed in',
pl: P.map((x, i) => ({ n: x.n, r: S.inn[i] ? '' : 'Not signed in', on: i === dr.p, pick: () => set({ provs: false, dr: i === dr.p ? dr : { p: i, m: x.m[0], e: 0 } }) })),
ml: q.m.map(x => ({ n: x, r: '', on: x === dr.m, pick: () => edit({ m: x }) })),
ef: q.e.slice(1).map((n, i) => ({ n, s: 5 + i * 2 + 'px', c: i < dr.e ? g.ink : g.rim, pick: () => edit({ e: dr.e === i + 1 ? 0 : i + 1 }) })),
can: inn && !S.provs && (dr.p !== base.p || dr.m !== base.m || dr.e !== base.e) };
mp.no = !mp.can;
const pop = (k, m) => () => set({ pop: S.pop === k ? 0 : k, dr: { ...m }, provs: false, menu: false });
// ---- new project manager
const D = S.d || { name: '', mem: '', mac: 'mbp', folder: '', busy: false, m: S.sv }, nameOk = D.name.trim() !== '', long = [...D.name.trim()].length > 40, dset = x => set({ d: { ...D, ...x } });
const close = () => { if (!D.busy) set({ dlg: false, pop: 0, menu: false }); };
const d = { name: D.name, mem: D.mem, busy: D.busy, mac: D.mac === 'mbp' ? 'MacBook Pro' : 'Studio Mac', m0: D.mac === 'mbp', m1: D.mac === 'studio', menu: S.menu, folder: D.folder || 'Choose folder', fc: D.folder ? 'inherit' : g.soft, err: long ? 'Keep the name under 40 characters' : '', g0: !D.busy && (!nameOk || long), g1: !D.busy && nameOk && !long, g2: D.busy };
const F = ['', 'pay-gateway', 'media', 'blog'];
const a = {
router: () => set({ sel: 'router', pop: 0 }), right: () => set({ right: !S.right }), type: e => set({ text: e.target.value }),
send: () => { const x = S.text.trim(); if (!x) return; set({ text: '' }); say(S.sel, { me: true, x }); go(S.sel, '好了，你看一下。'); }, stop: () => put(S.sel, { st: '' }),
retry: () => go(S.sel, '换到 Claude Code 接着抓了，早上漏的也补上了。'), ansA: () => { say(S.sel, { me: true, x: T.a }); go(S.sel, '好，按这个改完了。'); }, ansB: () => { say(S.sel, { me: true, x: T.b }); go(S.sel, '好，那就先这样。'); }, hide: () => set({ hid: { ...S.hid, [S.sel]: true } }),
model: pop(1, S.sv), dmodel: pop(2, D.m), provs: () => set({ provs: !S.provs }), mcancel: () => set({ pop: 0, provs: false }), msave: () => S.dlg ? set({ pop: 0, d: { ...D, m: { ...dr } } }) : set({ pop: 0, sv: { ...dr } }), sign: () => set({ inn: S.inn.map((x, i) => i === dr.p || x) }),
close, name: e => dset({ name: e.target.value }), mem: e => dset({ mem: e.target.value }), macs: () => set({ menu: !S.menu, pop: 0 }), mac0: () => set({ menu: false, d: { ...D, mac: 'mbp' } }), mac1: () => set({ menu: false, d: { ...D, mac: 'studio' } }), folder: () => set({ menu: false, pop: 0, d: { ...D, folder: F[(F.indexOf(D.folder) + 1) % F.length] } }),
create: () => { set({ pop: 0, menu: false, d: { ...D, busy: true } }); this.later(() => { const id = 'n' + S.pm.length; this.setState(z => ({ dlg: false, d: null, sel: id, shut: { ...z.shut, [D.mac]: false }, pm: [...z.pm, { id, n: D.name.trim(), mac: D.mac, st: 'fresh' }] })); }, 1100); },
key: e => { if (e.key !== 'Escape') return; if (S.menu) set({ menu: false }); else if (S.pop) set({ pop: 0 }); else if (S.dlg) close(); }
};
const need = S.pm.filter(x => x.st === 'you').length;
return { a, items, need: need || '', routerBg: S.sel === 'router' ? g.picked : 'transparent', routerSh: S.sel === 'router' ? g.lift : 'none', name: cur ? cur.n : 'Router', trayQ: c.ask && !S.hid[S.sel], trayE: c.err && !S.hid[S.sel], ph: !cur ? 'Tell Router' : c.fresh ? 'What should ' + cur.n + ' work on first?' : c.ask && !S.hid[S.sel] ? 'Or type an answer' : 'Message ' + cur.n, c, work, noWork: !work.length, right: S.right, rbg: 'transparent', text: S.text, s0: st !== 'run' && !S.text.trim(), s1: st !== 'run' && !!S.text.trim(), s2: st === 'run',
sv: st === 'err' ? { t: 'GPT-6.1-Sol High' } : shown(S.sv), dm: shown(D.m), mp, pop1: S.pop === 1 && !S.dlg, pop2: S.pop === 2 && S.dlg, dlg: S.dlg, d, nameBox: el => { if (el && el !== this.nb) { this.nb = el; el.focus({ preventScroll: true }); } if (!el) this.nb = null; } };
}
}'''
def window(t,w=1280,h=800):
    js=JS.replace('__G__',json.dumps({k:t[k] for k in('sel','soft','ink','rim','picked','lift')}))
    css=f'''input::placeholder,textarea::placeholder{{color:{t["soft"]};opacity:1}}
button:focus-visible{{outline:2px solid {t["ink"]};outline-offset:2px}}
.scrim:focus-visible{{outline:none}}
.row:not([aria-current=page]):hover{{background:{t["sel"] if t["k"]=="dark" else "#ececec"}!important}}
.hd:hover,.tx:hover,.ib:hover{{background:{t["sel"] if t["k"]=="dark" else "#ececec"}!important}}
.mi:hover{{background:{t["hover"]}!important}}
.chip:hover{{background:{t["hover"]}!important}}
.opt:hover,.card:hover{{background:{t["hover"]}!important}}
.pm .act{{opacity:0}}
.pm:hover .act,.pm .act:focus-within{{opacity:1}}
.chev{{opacity:0}}
.hd:hover .chev,.hd[aria-expanded=false] .chev{{opacity:1}}
.ef:hover span{{transform:scale(1.2)}}
.list{{scrollbar-width:none}}
@keyframes up{{from{{opacity:0;transform:translateY(12px) scale(.98)}}}}
@media (prefers-reduced-motion: no-preference){{.dlg{{animation:up 220ms cubic-bezier(.2,.9,.3,1)}}}}'''
    card=f'<div style="flex: 1; min-width: 0; margin: 8px 8px 8px 0; border-radius: 18px; background: {t["base"]}; box-shadow: 0 0 0 1px {t["ring"]}, 0 1px 3px rgb(0 0 0 / 0.04); display: flex; overflow: hidden">{conv(t)}{IF("right",work(t),"true")}</div>'
    body=f'<main tabindex="-1" onKeyDown="{h_("a.key")}" style="outline: none; position: relative; width: {w}px; height: {h}px; overflow: hidden; background: {t["side"]}; color: {t["ink"]}; color-scheme: {t["k"]}; font-family: {FONT}; font-size: 15px; line-height: 22px; display: flex">{left(t)}{card}{IF("dlg",dialog(t))}</main>'
    return page('整个窗口' if t is L_ else '整个窗口，深色',body,w,h,css,js)
if __name__=='__main__':
    open('project/Window.dc.html','w').write(window(L_));open('project/WindowDark.dc.html','w').write(window(D_))
