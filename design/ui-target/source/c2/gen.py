import json, datetime
FONT="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Noto Sans CJK SC', system-ui, sans-serif"
P={
 'bell':'<path d="M10.268 21a2 2 0 0 0 3.464 0"></path><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"></path>',
 'search':'<path d="m21 21-4.34-4.34"></path><circle cx="11" cy="11" r="8"></circle>',
 'pin':'<path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path>',
 'monitor':'<rect width="20" height="14" x="2" y="3" rx="2"></rect><path d="M8 21h8M12 17v4"></path>',
 'down':'<path d="m6 9 6 6 6-6"></path>','right':'<path d="m9 18 6-6-6-6"></path>',
 'plus':'<path d="M5 12h14"></path><path d="M12 5v14"></path>',
 'user':'<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>',
 'archive':'<rect width="20" height="5" x="2" y="3" rx="1"></rect><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"></path>',
 'x':'<path d="M18 6 6 18M6 6l12 12"></path>',
 'gear':'<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"></path><circle cx="12" cy="12" r="3"></circle>',
}
def ic(n,s,color=None,extra=''):
    c=f'color: {color}; ' if color else ''
    return f'<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="{c}width: {s}px; height: {s}px; flex: none; display: block{extra}">{P[n]}</svg>'
def glass(sand):
    return f'<svg aria-hidden="true" viewBox="0 0 24 24" style="width: 16px; height: 16px; flex: none; display: block"><path d="M9.6 8.4 12 11.3l2.4-2.9z" fill="{sand}"></path><path d="M8 20c.2-1.300.8-2.300 1.600-3.200h4.800c.8.9 1.400 1.900 1.600 3.200z" fill="{sand}"></path><path d="M5 3h14M5 21h14M7 3c0 3.600 2.200 6 5 9-2.800 3-5 5.400-5 9M17 3c0 3.600-2.200 6-5 9 2.800 3 5 5.400 5 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>'
def ring(track):
    return f'<svg class="spin" aria-hidden="true" viewBox="0 0 24 24" fill="none" style="width: 16px; height: 16px; flex: none; display: block"><circle cx="12" cy="12" r="9" stroke="{track}" stroke-width="2"></circle><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="16 41"></circle></svg>'
LIGHT=dict(warn='#996000',bg='#f9f9f9',ink='#171717',soft='#626262',field='#eeeeee',sel='#ededed',hover='#f2f2f2',att='#2868a6',attink='#ffffff',track='#d4d4d4',sand='#797979',focus='#171717',strong='#e0e0e0',shadow='0 1px 2px rgb(0 0 0 / 0.06), 0 2px 8px rgb(0 0 0 / 0.08)',scheme='light')
DARK=dict(warn='#e2a336',bg='#181818',ink='#ececec',soft='#b4b4b4',field='#262626',sel='#2a2a2a',hover='#222222',att='#70afff',attink='#181818',track='#444444',sand='#a6a6a6',focus='#ececec',strong='#474747',shadow='0 1px 2px rgb(0 0 0 / 0.28), 0 2px 8px rgb(0 0 0 / 0.24)',scheme='dark')
BASE="margin: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; box-sizing: border-box;"
def page(title,css,body,script):
    return f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>{title}</title>
<script src="./support.js"></script>
</head>
<body>
<x-dc>
<helmet>
<style>
body{{margin:0}}
{css}
@keyframes spin{{to{{transform:rotate(360deg)}}}}
.spin{{animation:spin 1s linear infinite}}
@media (prefers-reduced-motion: reduce){{.spin{{animation:none}}}}
</style>
</helmet>
{body}
</x-dc>
<script type="text/x-dc" data-dc-script data-props='{{"$preview":{{"width":260,"height":900}}}}'>
{script}
</script>
</body>
</html>
'''
# ---------- current, measured from the real render ----------
def current():
    c=LIGHT; soft2='#505050'
    def head(icon,name,right='',chev=None,after=None,mt=12):
        return f'''<div style="margin-top: {mt}px; height: 32px; display: flex; align-items: center; gap: 8px; padding: 0 4px 0 12px; font-size: 12px; font-weight: 500; line-height: 16px; color: {soft2}">
<button type="button" style="{BASE} padding: 0; flex: 1; min-width: 0; display: flex; align-items: center; gap: {8 if name=='Pinned' else 4}px">{ic(icon,12,c['soft']) if icon else ''}{ic(chev,12) if chev else ''}<span style="color: {c['soft']}">{name}</span>{ic(after,12) if after else ''}</button>{right}
</div>'''
    plus=f'<button type="button" aria-label="New project manager" style="{BASE} padding: 0; width: 32px; height: 32px; display: grid; place-items: center">{ic("plus",16)}</button>'
    dot=f'<span aria-hidden="true" style="width: 8px; height: 8px; margin: 0 4px; flex: none; border-radius: 9999px; background: {c["att"]}"></span>'
    def row(name,right='',sel=False):
        s=f' background: {c["sel"]}; box-shadow: {c["shadow"]};' if sel else ''
        return f'<button type="button" style="{BASE} width: 100%; height: 36px; padding: 0 12px 0 20px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{s}"><span style="flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">{name}</span>{right}</button>'
    r=ring(c['track'])
    body=f'''<nav aria-label="Workspace" style="width: 260px; height: 900px; box-sizing: border-box; padding: 52px 8px 0; display: flex; flex-direction: column; background: {c['bg']}; color: {c['ink']}; font-family: {FONT}; font-size: 13.5px; line-height: 21.6px">
<h1 style="position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%)">Workspace, current</h1>
<button type="button" style="{BASE} height: 36px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px">{ic('bell',16)}<span>Router</span><span aria-hidden="true" style="margin-left: auto; width: 8px; height: 8px; border-radius: 9999px; background: {c['att']}"></span><span style="min-width: 16px; text-align: center">2</span></button>
<label style="margin-top: 8px; height: 36px; box-sizing: border-box; padding: 0 4px 0 12px; border-radius: 9999px; background: {c['field']}; display: flex; align-items: center; gap: 8px">{ic('search',12,c['soft'])}<input type="text" aria-label="Search conversations" placeholder="Search" style="{BASE} cursor: text; flex: 1; min-width: 0; padding: 0; outline: none"></label>
<div style="flex: 1; min-height: 0; overflow: hidden">
{head('pin','Pinned')}
{row('星桥支付',r,True)}
{row('个人博客')}
{head('monitor','MacBook Pro',plus,'down')}
{row('论文排版模板')}
{row('家庭影音库',dot)}
{row('播客剪辑工具',r)}
{row('checkout-backend-migration-and-review')}
{head('monitor','Studio Mac',plus,'down')}
{row('开源压测工具',dot)}
{row('家庭影音库')}
{head('monitor','Tokyo Mini','<span>Offline</span>','right')}
{head(None,'Archived','',None,'right')}
</div>
<div style="height: 48px; flex: none; display: flex; align-items: center; gap: 4px"><button type="button" style="{BASE} flex: 1; height: 32px; padding: 0 0 0 12px; display: flex; align-items: center; gap: 8px">{ic('user',16)}<span>Account</span></button><button type="button" aria-label="Usage" style="{BASE} padding: 0; width: 32px; height: 32px; display: grid; place-items: center">{glass(c['sand'])}</button><button type="button" aria-label="Settings" style="{BASE} padding: 0; width: 32px; height: 32px; display: grid; place-items: center">{ic('gear',16)}</button></div>
</nav>'''
    return page('Sidebar, current','input::placeholder{color:#626262;opacity:1}',body,'class Component extends DCLogic {\nrenderVals() { return {}; }\n}')
# ---------- redesign ----------
def redesign(c,title,collapsed):
    css=f'''input::placeholder{{color:{c['soft']};opacity:1}}
button:focus-visible{{outline:2px solid {c['focus']};outline-offset:-2px}}
.fill:hover{{background:{c['hover']}}}
.fill:active{{background:{c['sel']}}}
.find:focus-within{{background:{c['field']};box-shadow:inset 0 0 0 2px {c['focus']}}}
.row:not(.on):hover{{background:{c['hover']}}}
.row:not(.on):active{{background:{c['sel']}}}
.row.on{{background:{c['sel']};box-shadow:{c['shadow']}}}
@media (prefers-reduced-motion: no-preference){{.row{{transition:box-shadow 150ms}}}}
.row .act{{opacity:0}}
.row:hover .act,.row .act:focus-visible{{opacity:1}}
.row .act:hover{{background:{c['strong']}}}
.row:hover .name,.row:focus-within .name{{-webkit-mask-image:linear-gradient(to left,transparent 20px,#000 36px);mask-image:linear-gradient(to left,transparent 20px,#000 36px)}}
.list{{scrollbar-width:none}}'''
    slot='width: 16px; height: 16px; flex: none; display: grid; place-items: center'
    badge=f'min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 5px; flex: none; border-radius: 9999px; background: {c["att"]}; color: {c["attink"]}; font-size: 12px; font-weight: 600; line-height: 18px; text-align: center; font-variant-numeric: tabular-nums'
    H='hint-placeholder-val="{{ false }}"'
    def when(k,inner,h=H): return f'<sc-if value="{{{{ {k} }}}}" {h}>{inner}</sc-if>'
    body=f'''<nav aria-label="Workspace" style="width: 260px; height: 900px; box-sizing: border-box; padding: 52px 8px 0; display: flex; flex-direction: column; background: {c['bg']}; color: {c['ink']}; color-scheme: {c['scheme']}; font-family: {FONT}; font-size: 13.5px; line-height: 20px">
<h1 style="position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%)">Workspace</h1>
<button type="button" class="row {{{{routerCls}}}}" onClick="{{{{ openRouter }}}}" style="{BASE} height: 36px; flex: none; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px">{ic('bell',16)}<span style="flex: 1">Router</span><span aria-label="2 waiting" style="{badge}">2</span></button>
<label class="fill find" style="height: 36px; flex: none; box-sizing: border-box; padding: 0 6px 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px; cursor: text">{ic('search',16,c['soft'])}<input type="text" aria-label="Search conversations" placeholder="Search" value="{{{{ query }}}}" onChange="{{{{ search }}}}" style="{BASE} cursor: text; flex: 1; min-width: 0; padding: 0; outline: none">{when('hasQuery',f'<button type="button" class="fill" aria-label="Clear search" onClick="{{{{ clear }}}}" style="{BASE} padding: 0; width: 24px; height: 24px; flex: none; border-radius: 9999px; display: grid; place-items: center">{ic("x",14)}</button>')}</label>
<div class="list" style="flex: 1; min-height: 0; margin: 0 -8px; padding: 0 8px 12px; overflow-x: hidden; overflow-y: auto">
<sc-for list="{{{{ items }}}}" as="it" hint-placeholder-count="12">
{when('it.head',f"""<div style="margin-top: 12px; height: 32px; display: flex; align-items: center; color: {c['soft']}; font-size: 12px; font-weight: 500; line-height: 16px">
<button type="button" class="fill" aria-expanded="{{{{ it.open }}}}" onClick="{{{{ it.toggle }}}}" style="{BASE} flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px"><span style="{slot}">{when('it.isPin',ic('pin',14))}{when('it.isMac',ic('monitor',14))}{when('it.isBin',ic('archive',14))}</span><span style="min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">{{{{ it.name }}}}</span>{when('it.open',ic('down',12,None,'; margin-left: -4px'))}{when('it.shut',ic('right',12,None,'; margin-left: -4px'))}{when('it.offline','<span style="margin-left: auto; font-weight: 400">Offline</span>')}{when('it.alert',f'<span aria-label="{{{{ it.alertLabel }}}}" style="{badge}; margin-left: auto">{{{{ it.alert }}}}</span>')}</button>
{when('it.canAdd',f'<button type="button" class="fill" aria-label="New project manager" onClick="{{{{ it.add }}}}" style="{BASE} padding: 0; width: 32px; height: 32px; flex: none; border-radius: 9999px; display: grid; place-items: center">{ic("plus",16)}</button>')}
</div>""")}
{when('it.row',f"""<div class="row {{{{it.cls}}}}" style="position: relative; height: 36px; border-radius: 9999px">
<button type="button" aria-current="{{{{ it.current }}}}" onClick="{{{{ it.pick }}}}" style="{BASE} width: 100%; height: 36px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px"><span style="{slot}">{when('it.working',ring(c['track']))}{when('it.asking',f'<span role="img" aria-label="Needs you" style="width: 8px; height: 8px; border-radius: 9999px; background: {c["att"]}"></span>')}{when('it.waiting',f'<span role="img" aria-label="Your turn" style="width: 8px; height: 8px; box-sizing: border-box; border-radius: 9999px; border: 2px solid {c["att"]}"></span>')}</span><span class="name" style="flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: {{{{it.weight}}}}">{{{{ it.name }}}}</span>{when('it.meta',f'<span style="flex: none; color: {c["soft"]}; font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums">{{{{ it.meta }}}}</span>')}</button>
{when('it.canPin',f'<button type="button" class="act" aria-label="{{{{ it.pinLabel }}}}" onClick="{{{{ it.pin }}}}" style="{BASE} position: absolute; top: 6px; right: 4px; padding: 0; width: 24px; height: 24px; border-radius: 9999px; display: grid; place-items: center; color: {c["soft"]}">{when("it.pinned",ic("pin",14,None,"; fill: currentColor"))}{when("it.unpinned",ic("pin",14))}</button>')}
</div>""")}
</sc-for>
{when('empty',f'<p style="margin: 0; padding: 12px 12px 12px 36px; color: {c["soft"]}">No matching conversations</p>')}
</div>
<div style="height: 48px; flex: none; display: flex; align-items: center; gap: 4px"><button type="button" class="fill" style="{BASE} flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px">{ic('user',16)}<span>Account</span></button><button type="button" class="fill" aria-label="Claude 5h usage 62%" style="{BASE} height: 32px; padding: 0 8px; border-radius: 9999px; display: flex; align-items: center; gap: 4px; font-size: 12px; font-variant-numeric: tabular-nums">{glass(c['sand'])}<span style="color: {c['soft']}">62%</span></button><button type="button" class="fill" aria-label="Settings" style="{BASE} padding: 0; width: 32px; height: 32px; border-radius: 9999px; display: grid; place-items: center">{ic('gear',16)}</button></div>
</nav>'''
    script='''class Component extends DCLogic {
constructor(props) {
super(props);
this.state = { q: '', sel: 1, shut: SHUT, pinned: [1, 2] };
}
renderVals() {
const s = this.state;
const macs = [{ id: 'mbp', name: 'MacBook Pro' }, { id: 'studio', name: 'Studio Mac' }, { id: 'tokyo', name: 'Tokyo Mini', offline: true }];
const all = [
{ id: 1, mac: 'mbp', name: '星桥支付', st: 'working' },
{ id: 3, mac: 'mbp', name: '论文排版模板' },
{ id: 4, mac: 'mbp', name: '家庭影音库', st: 'asking' },
{ id: 5, mac: 'mbp', name: '播客剪辑工具', st: 'working' },
{ id: 6, mac: 'mbp', name: 'checkout-backend-migration-and-review' },
{ id: 2, mac: 'studio', name: '个人博客' },
{ id: 7, mac: 'studio', name: '开源压测工具', st: 'waiting' },
{ id: 8, mac: 'studio', name: '家庭影音库' },
{ id: 9, mac: 'tokyo', name: '数据标注平台' },
{ id: 10, mac: 'tokyo', name: '行情抓取' }];
const bin = [{ id: 11, name: '旧博客', meta: 'Deletes in 6d' }, { id: 12, name: '旧官网 2024 改版', meta: 'Deletes in 2d' }];
const needle = s.q.trim().toLowerCase();
const hit = p => p.name.toLowerCase().includes(needle);
const row = p => {
const pinned = s.pinned.includes(p.id), on = s.sel === p.id;
return { row: true, name: p.name, meta: p.meta, cls: on ? 'on' : '', current: on ? 'page' : undefined,
working: p.st === 'working', asking: p.st === 'asking', waiting: p.st === 'waiting', weight: p.st === 'asking' ? 500 : 400,
pick: () => this.setState({ sel: p.id }), canPin: !p.meta && p.mac !== 'tokyo', pinned, unpinned: !pinned,
pinLabel: (pinned ? 'Unpin ' : 'Pin ') + p.name,
pin: () => this.setState({ pinned: pinned ? s.pinned.filter(x => x !== p.id) : [...s.pinned, p.id] }) };
};
const items = [];
const section = (id, name, rows, extra) => {
const found = rows.filter(hit);
if (needle && !found.length) return;
const open = !!needle || !s.shut[id];
const alert = open ? 0 : rows.filter(r => r.st === 'asking' || r.st === 'waiting').length;
items.push({ head: true, name, open, shut: !open, alert, alertLabel: alert + ' waiting on you', add: () => {},
toggle: () => this.setState({ shut: { ...s.shut, [id]: !s.shut[id] } }), ...extra });
if (open) items.push(...found.map(row));
};
const pinned = s.pinned.map(id => all.find(p => p.id === id));
if (pinned.length) section('pin', 'Pinned', pinned, { isPin: true });
for (const m of macs) section(m.id, m.name, all.filter(p => p.mac === m.id && !s.pinned.includes(p.id)), { isMac: true, offline: m.offline, canAdd: !m.offline });
section('bin', 'Archived', bin, { isBin: true });
return { items, query: s.q, hasQuery: s.q !== '', empty: items.length === 0,
search: e => this.setState({ q: e.target.value }), clear: () => this.setState({ q: '' }),
routerCls: s.sel === 'router' ? 'on' : '', openRouter: () => this.setState({ sel: 'router' }) };
}
}'''.replace('SHUT',collapsed)
    return page(title,css,body,script)

# ---------- state sheet ----------
def sheet(c,theme,w=1280,h=1400):
    slot='width: 16px; height: 16px; flex: none; display: grid; place-items: center'
    badge=f'min-width: 18px; height: 18px; box-sizing: border-box; padding: 0 5px; flex: none; border-radius: 9999px; background: {c["att"]}; color: {c["attink"]}; font-size: 12px; font-weight: 600; line-height: 18px; text-align: center; font-variant-numeric: tabular-nums'
    ell='min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis'
    fill={'rest':'','hover':f' background: {c["hover"]};','press':f' background: {c["sel"]};','on':f' background: {c["sel"]}; box-shadow: {c["shadow"]};'}
    ringcss=f' outline: 2px solid {c["focus"]}; outline-offset: -2px;'
    spin=ring(c['track'])
    ask=f'<span role="img" aria-label="Needs you" style="width: 8px; height: 8px; border-radius: 9999px; background: {c["att"]}"></span>'
    wait=f'<span role="img" aria-label="Your turn" style="width: 8px; height: 8px; box-sizing: border-box; border-radius: 9999px; border: 2px solid {c["att"]}"></span>'
    def cell(label,body): return f'<div style="display: flex; flex-direction: column; gap: 8px; width: 244px"><p style="margin: 0; font-size: 12px; line-height: 16px; color: {c["soft"]}">{label}</p>{body}</div>'
    def pinbtn(filled,hot=False):
        return f'<button type="button" aria-label="{"Unpin" if filled else "Pin"}" style="{BASE} position: absolute; top: 6px; right: 4px; padding: 0; width: 24px; height: 24px; border-radius: 9999px; display: grid; place-items: center; color: {c["ink"] if hot else c["soft"]};{" background: "+c["strong"]+";" if hot else ""}">{ic("pin",14,None,"; fill: currentColor" if filled else "")}</button>'
    def row(name,state='rest',lead='',focus=False,pin=None,hot=False,meta='',weight=400):
        mask=' -webkit-mask-image: linear-gradient(to left, transparent 20px, #000 36px); mask-image: linear-gradient(to left, transparent 20px, #000 36px);' if pin is not None else ''
        return f'<div style="position: relative; height: 36px; border-radius: 9999px;{fill[state]}"><button type="button" style="{BASE} width: 100%; height: 36px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{ringcss if focus else ""}"><span style="{slot}">{lead}</span><span style="flex: 1; {ell}; font-weight: {weight};{mask}">{name}</span>{f"""<span style="flex: none; color: {c["soft"]}; font-size: 12px; line-height: 16px">{meta}</span>""" if meta else ""}</button>{pinbtn(pin,hot) if pin is not None else ""}</div>'
    def head(name,icon='monitor',open_=True,state='rest',focus=False,alert='',offline=False,add=True,addhot=False):
        return f'<div style="height: 32px; display: flex; align-items: center; color: {c["soft"]}; font-size: 12px; font-weight: 500; line-height: 16px"><button type="button" aria-expanded="{"true" if open_ else "false"}" style="{BASE} flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{fill[state]}{ringcss if focus else ""}"><span style="{slot}">{ic(icon,14)}</span><span style="{ell}">{name}</span>{ic("down" if open_ else "right",12,None,"; margin-left: -4px")}{"""<span style="margin-left: auto; font-weight: 400">Offline</span>""" if offline else ""}{f"""<span aria-label="{alert} waiting on you" style="{badge}; margin-left: auto">{alert}</span>""" if alert else ""}</button>'+(f'<button type="button" aria-label="New project manager" style="{BASE} padding: 0; width: 32px; height: 32px; flex: none; border-radius: 9999px; display: grid; place-items: center;{fill["hover"] if addhot else ""}">{ic("plus",16)}</button>' if add else '')+'</div>'
    def router(state='rest',focus=False):
        return f'<button type="button" style="{BASE} width: 100%; height: 36px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{fill[state]}{ringcss if focus else ""}">{ic("bell",16)}<span style="flex: 1">Router</span><span aria-label="2 waiting" style="{badge}">2</span></button>'
    def find(state='rest',focus=False,val=''):
        bg=f' background: {c["field"]}; box-shadow: inset 0 0 0 2px {c["focus"]};' if focus else fill[state]
        x=f'<button type="button" aria-label="Clear search" style="{BASE} padding: 0; width: 24px; height: 24px; flex: none; border-radius: 9999px; display: grid; place-items: center">{ic("x",14)}</button>' if val else ''
        return f'<label style="height: 36px; box-sizing: border-box; padding: 0 6px 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{bg}">{ic("search",16,c["soft"])}<input type="text" aria-label="Search conversations" placeholder="Search" value="{val}" style="{BASE} cursor: text; flex: 1; min-width: 0; padding: 0; outline: none">{x}</label>'
    def foot(acc='rest',pct='62%',warn=False,gear='rest',dot=False):
        col=c['warn'] if warn else c['soft']
        return f'<div style="height: 36px; display: flex; align-items: center; gap: 4px"><button type="button" style="{BASE} flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{fill[acc]}">{ic("user",16)}<span>Account</span></button><button type="button" aria-label="Claude 5h usage {pct}" style="{BASE} height: 32px; padding: 0 8px; border-radius: 9999px; display: flex; align-items: center; gap: 4px; font-size: 12px; font-variant-numeric: tabular-nums">{glass(c["warn"] if warn else c["sand"])}<span style="color: {col}">{pct}</span></button><button type="button" aria-label="Settings" style="{BASE} position: relative; padding: 0; width: 32px; height: 32px; border-radius: 9999px; display: grid; place-items: center;{fill[gear]}">{ic("gear",16)}{f"""<span aria-hidden="true" style="position: absolute; top: 4px; right: 4px; width: 8px; height: 8px; border-radius: 9999px; background: {c["att"]}"></span>""" if dot else ""}</button></div>'
    def sec(title,cells,cols=4):
        return f'<section style="display: flex; flex-direction: column; gap: 16px"><h2 style="margin: 0; font-size: 16px; font-weight: 600; line-height: 24px">{title}</h2><div style="display: grid; grid-template-columns: repeat({cols}, minmax(0, 1fr)); gap: 24px 40px">{"".join(cells)}</div></section>'
    big=lambda inner: f'height: 72px; box-sizing: border-box; border-radius: 9999px; background: {c["sel"]}; box-shadow: {c["shadow2"]}; display: flex; align-items: center; font-size: 27px; line-height: 40px; {inner}'
    bigring=spin.replace('width: 16px; height: 16px','width: 32px; height: 32px')
    cap=lambda t: f'<p style="margin: 0; font-size: 12px; line-height: 16px; color: {c["soft"]}">{t}</p>'
    compare=[f'<div style="width: 488px; display: flex; flex-direction: column; gap: 16px">{cap("现状：左右两侧的阴影被列表边缘裁掉")}<div style="clip-path: inset(-32px 0)"><div style="{big("padding: 0 24px 0 40px")}"><span style="flex: 1">星桥支付</span>{bigring}</div></div></div>',
     f'<div style="width: 488px; display: flex; flex-direction: column; gap: 16px">{cap("改版：四周阴影完整")}<div style="{big("padding: 0 24px; gap: 16px")}">{bigring}<span style="flex: 1">星桥支付</span></div></div>']
    long='checkout-backend-migration-and-review'
    rows=[cell('默认',row('论文排版模板')),cell('悬停',row('论文排版模板','hover',pin=False)),cell('按下',row('论文排版模板','press',pin=False)),cell('选中',row('论文排版模板','on')),
     cell('选中并悬停',row('论文排版模板','on',pin=False)),cell('选中并悬停在图钉上',row('论文排版模板','on',pin=False,hot=True)),cell('键盘焦点',row('论文排版模板',focus=True)),cell('选中并有键盘焦点',row('论文排版模板','on',focus=True)),
     cell('运行中',row('播客剪辑工具',lead=spin)),cell('Needs you',row('家庭影音库',lead=ask,weight=500)),cell('Your turn',row('开源压测工具',lead=wait)),cell('选中且运行中',row('星桥支付','on',lead=spin)),
     cell('Needs you 悬停，圆点不移动',row('家庭影音库','hover',lead=ask,weight=500,pin=False)),cell('已置顶悬停',row('个人博客','hover',pin=True)),cell('长名字悬停',row(long,'hover',pin=False)),cell('已归档',row('旧博客',meta='Deletes in 6d'))]
    heads=[cell('展开',head('MacBook Pro')),cell('悬停，整行可点',head('MacBook Pro',state='hover')),cell('键盘焦点',head('MacBook Pro',focus=True)),cell('悬停在新建按钮上',head('MacBook Pro',addhot=True)),
     cell('折叠',head('Studio Mac',open_=False)),cell('折叠且有待处理',head('MacBook Pro',open_=False,alert='1')),cell('离线',head('Tokyo Mini',open_=False,offline=True,add=False)),cell('归档',head('Archived','archive',False,add=False))]
    top=[cell('Router 默认',router()),cell('Router 悬停',router('hover')),cell('Router 选中',router('on')),cell('Router 键盘焦点',router(focus=True)),
     cell('搜索 默认',find()),cell('搜索 悬停',find('hover')),cell('搜索 焦点',find(focus=True)),cell('搜索 已输入',find(focus=True,val='家庭'))]
    feet=[cell('默认',foot()),cell('Account 悬停',foot('hover')),cell('用量达到 80%',foot(pct='84%',warn=True)),cell('设置有待处理',foot(dot=True))]
    body=f"""<main style="width: {w}px; height: {h}px; box-sizing: border-box; padding: 60px; display: flex; flex-direction: column; gap: 48px; background: {c['bg']}; color: {c['ink']}; color-scheme: {c['scheme']}; font-family: {FONT}; font-size: 13.5px; line-height: 20px">
<h1 style="margin: 0; font-size: 22px; font-weight: 700; line-height: 28px">左栏状态，{theme}</h1>
{sec('选中态阴影，放大 2 倍',compare,2)}
{sec('项目行',rows)}
{sec('电脑分组标题',heads)}
{sec('Router 与搜索',top)}
{sec('底部',feet)}
</main>"""
    return page('左栏状态，'+theme,f"input::placeholder{{color:{c['soft']};opacity:1}}",body,'class Component extends DCLogic {\nrenderVals() { return {}; }\n}').replace('<html lang="en">','<html lang="zh-CN">').replace('"width":260,"height":900',f'"width":{w},"height":{h}')
LIGHT['shadow2']='0 2px 4px rgb(0 0 0 / 0.06), 0 4px 16px rgb(0 0 0 / 0.08)'
DARK['shadow2']='0 2px 4px rgb(0 0 0 / 0.28), 0 4px 16px rgb(0 0 0 / 0.24)'
H_SHEET=int(open('h.txt').read()) if __import__('os').path.exists('h.txt') else 1400

S="{ tokyo: true, bin: true }"
files={'Main.dc.html':redesign(LIGHT,'Sidebar, redesign',S),'Collapsed.dc.html':redesign(LIGHT,'Sidebar, redesign, collapsed',"{ mbp: true, studio: true, tokyo: true, bin: true }"),'Dark.dc.html':redesign(DARK,'Sidebar, redesign, dark',S),
 'States.dc.html':sheet(LIGHT,'浅色',h=H_SHEET),'StatesDark.dc.html':sheet(DARK,'深色',h=H_SHEET)}
for k,v in files.items(): open('project/'+k,'w').write(v)
idx=json.load(open('project/canvas.json'))
for k,x,t in (('States.dc.html',0,'左栏 状态（浅色）'),('StatesDark.dc.html',1360,'左栏 状态（深色）')):
    idx['boards'][k]={'x':x,'y':1020,'w':1280,'h':H_SHEET,'title':t}
    if k not in idx['order']: idx['order'].append(k)
json.dump(idx,open('project/canvas.json','w'),ensure_ascii=False,indent=1)
