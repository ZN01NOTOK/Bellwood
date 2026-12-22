# ---- the app behind the window ----
def alink(b,href):
    """the same control, as a link to another artboard"""
    b=b.replace('<button type="button"',f'<a href="{href}"',1).replace(' aria-haspopup="dialog"','',1)
    i=b.index('style="'); b=b[:i]+'style="text-decoration: none; box-sizing: border-box; '+b[i+7:]
    return b[:-len('</button>')]+'</a>'
def appbg(t,chat_='',gear_=''):
    col=lambda x: f'<div style="display: flex; flex-direction: column; gap: 4px">{x}</div>'
    pl=lambda: icb('plus','New project manager',t,24)
    gear=gear_ or act('open',icb('gear','Settings',t))
    use_=usebtn(62,t)
    rail=f'<div style="width: 244px; flex: none; box-sizing: border-box; padding: 44px 8px 8px; background: {t["side"]}; display: flex; flex-direction: column; gap: 16px">'+col(r('Router',t,lead=IK.ui('bell')).replace('</button>',blue_n(2,t)+'</button>'))+col(rh_('Pinned','',t,IK.ui('pin'))+r('星桥支付',t,t['sel'],lead=g('run',t),sh=True)+r('个人博客',t))+col(rh_('MacBook Pro',pl(),t,IK.ui('monitor'))+r('论文排版模板',t)+r('家庭影音库',t,lead=g('you',t),w=500)+r('播客剪辑工具',t,lead=g('run',t)))+col(rh_('Studio Mac',pl(),t,IK.ui('monitor'))+r('开源压测工具',t,lead=g('you',t),w=500)+r('行情抓取',t))+f'<div style="margin-top: auto; display: flex; align-items: center; gap: 4px"><div style="flex: 1; min-width: 0">{r("Account",t,lead=IK.ui("user"))}</div>{use_}{gear}</div></div>'
    chat=f'<div style="flex: 1; min-width: 0; display: flex; flex-direction: column">{head("星桥支付",icb("message","Side chat",t)+icb("terminal","Terminal",t)+icb("folder","Browse project files",t)+icb("panel","Hide work panel",t,bg=t["hover"]),t)}<div style="flex: 1; padding: 24px 32px 0; display: flex; flex-direction: column; gap: 24px">{ub("先把限流和重复扣款修掉",t)}<div style="display: flex; flex-direction: column; gap: 12px">{CT(t,"已建好 3 张互不冲突的任务图，正在并行推进。限流方案写好了，可以先看。")}<div style="margin: 0 -12px">{r("限流方案.md",t,lead=IK.ui("file"),chev="right")}</div>{prg("Running command","12s",t)}</div></div><div style="padding: 16px 32px">{cmpr("Message 星桥支付…",t,right=alink(trg(t=t),"TryModel.dc.html"))}</div></div>'
    if chat_: chat=chat_
    pan=f'<div style="width: 336px; flex: none; box-sizing: border-box; box-shadow: inset 1px 0 0 {t["sel"]}; display: flex; flex-direction: column">{head("Work",icb("x","Close work panel",t),t)}<div style="padding: 0 8px; display: flex; flex-direction: column; gap: 16px">'+col(sh_('Needs you','<span>1</span>',t)+r('上游失败缓存设多久',t,lead=g('you',t),w=500,chev='right'))+col(sh_('In progress','<span>2</span>',t)+r('按厂商拆分额度窗口',t,lead=g('run',t),sub_='实现厂商级限流',tr='2/5',chev='down')+f'<div style="padding: 4px 12px">{tg5(t)}</div>'+r('修复回调重复扣款',t,lead=g('run',t),chev='right'))+col(sh_('Recent','',t)+r('Webhook 验签加固',t,lead=g('done',t),tr='14:20')+r('排查探活超时',t,lead=g('fail',t),tr='11:05'))+'</div></div>'
    return f'<div style="position: absolute; inset: 0; display: flex; background: {t["base"]}; color: {t["ink"]}">{rail}{chat}{pan}</div>'
SCR=lambda t: 'rgb(0 0 0 / 0.36)' if t is A else 'rgb(0 0 0 / 0.56)'
def hovcls(x,t,p):
    """give every button a hover class picked from its own fill"""
    H_={GRY(t):t['press'],'transparent':t['hover'],F['blue']:T['blue'],F['red']:T['red'],t['sunken']:t['sel']}
    names={k:f'{p}{i}' for i,k in enumerate(H_)}
    skip=(' disabled','class="nav"','class="mi"','class="tb"','role="switch"','class="shut"','class="rw"','class="tl"')
    def f_(m):
        tag=m.group(0)
        if any(k in tag for k in skip): return tag
        st=re.findall(r'background: (#[0-9a-f]{6}|transparent)',tag); c=names.get(st[-1]) if st else None
        if not c: return tag
        return tag.replace('class="',f'class="{c} ',1) if 'class="' in tag else tag.replace('<button ',f'<button class="{c}" ',1)
    hv=t["hover"] if t is A else t["sel"]
    css=''.join(f'.{names[k]}:hover{{background:{v} !important}}\n' for k,v in H_.items())
    css+=f'.{p}w a:hover,.{p}w .nav:not([aria-current="page"]):hover,.{p}w .mi:hover,.{p}w .rw:hover,.{p}w .tb:not([aria-selected="true"]):hover{{background:{hv} !important}}\n.{p}w .tl:hover{{text-decoration:underline}}\n.{p}w button:focus-visible,.{p}w a:focus-visible{{outline:2px solid {t["ink"]};outline-offset:-2px}}\n.{p}w .sc::-webkit-scrollbar{{display:none}}\n'
    css+=f'.{p}w .fd:focus-within{{box-shadow:inset 0 0 0 1px {t["edge"]} !important}}\n'
    css+=f'.{p}w input::placeholder,.{p}w textarea::placeholder{{color:var(--ph,{t["soft"]})}}\n'
    css+=GCSS(t).replace('.gr>',f'.{p}w .gr>')+'\n'
    return re.sub(r'<button [^>]*>',f_,x),css
def live_theme(t,p):
    secs=''.join(when('pg_'+k,sect_(f_(t)),k=='general') for k,_n,f_,_t in PAGES)
    veil=f'<sc-if value="{hole("w.menu")}" hint-placeholder-val="{hole("false")}"><button type="button" class="shut" aria-label="Close menu" onClick="{hole("a.shut")}" style="{BASE} position: absolute; inset: 0; z-index: 2; padding: 0; background: transparent; cursor: default"></button></sc-if>'
    UA.add('shut');UW.add('menu')
    win=swin('general',veil+secs,t,sh=True)
    dl=dlg('Delete fix/retry-cache? 4 of its commits were never merged.',[act('keep_r1',qb('Keep',t)),act('yes_r1',bx('Delete','dan',t))],t)
    ds=dlg('Stop node server.js? Its Worker ended a while ago.',[act('keep_r2',qb('Keep',t)),act('yes_r2',bx('Stop','dan',t))],t)
    cov=lambda k,x: when(k,f'<div style="position: absolute; inset: 0; z-index: 5; display: grid; place-items: center; background: {SCR(t)}">{x}</div>',False)
    body=f'<div class="{p}w" style="position: absolute; inset: 0; font-size: 14px; line-height: 20px">{appbg(t)}'+when('win',f'<div style="position: absolute; inset: 0; display: grid; place-items: center; background: {SCR(t)}">{win}</div>')+cov('dl_r1',dl)+cov('dl_r2',ds)+'</div>'
    return hovcls(body,t,p)
PHC='input::placeholder,textarea::placeholder{color:var(--ph,#626262);opacity:1}'
def set_live(dark=False,pg='general'):
    global LIVE
    LIVE=True
    la,ca=live_theme(A,'la');lb,cb=live_theme(B,'lb')
    LIVE=False
    pal=lambda t: json.dumps(dict(sel=t['picked'],edge=t['edge'],soft=t['soft'],ink=t['ink'],shadow=t['shadow']))
    cur=dict(CUR); cur['theme']=2 if dark else 1
    sws={'notify':True,'dissolve':False}
    for g_,rows in CAPS:
        for k,nm,c,on,kids in rows:
            if k: sws[k]=on
            for i,_ in enumerate(kids): sws[f'{k}_{i}']=True
    for k,nm,x,y,on in SYN: sws[k]=on
    caps=[[g_,[[k,nm,list(kids)] for k,nm,c,on,kids in rows]] for g_,rows in CAPS]
    js=open('set.js').read().strip()
    dj=lambda x: json.dumps(x,ensure_ascii=False)
    for k,v in {'__DARK__':'true' if dark else 'false','__PAGE__':pg,'__CUR__':dj(cur),'__SW__':dj(sws),'__OPTS__':dj(OPTS),'__LIGHT__':pal(A),'__DARKC__':pal(B),'__PD__':dj([list(x[:3]) for x in PD]),'__CAPS__':dj(caps)}.items(): js=js.replace(k,v)
    css=TCSS(A)+'\n'+PHC+'\n'+ca+cb
    ph=lambda x: hole('true' if x else 'false')
    body=f'<main ref="{hole("box")}" tabindex="-1" onKeyDown="{hole("onKey")}" onClick="{hole("touch")}" style="outline: none; position: relative; width: 1280px; height: 800px; overflow: hidden; background: {(B if dark else A)["base"]}; font-family: {FONT}; font-size: 14px; line-height: 20px"><sc-if value="{hole("light")}" hint-placeholder-val="{ph(not dark)}">{la}</sc-if><sc-if value="{hole("dark")}" hint-placeholder-val="{ph(dark)}">{lb}</sc-if></main>'
    return page('Settings',css,body,js).replace('"width":260,"height":900','"width":1280,"height":800')
STATIC='class Component extends DCLogic {\nrenderVals() { return {}; }\n}'
def set_page(k,name,t=A,st=None):
    global ST
    _k,nav_,f_,tt=next(x for x in PAGES if x[0]==k)
    ST=dict(st or {}); pg=f_(t); hh_=H.get(name,SH)
    w_=swin(nav_,sect_(pg,'flex: 1 0 auto;'),t,'HHH').replace('height: HHHpx',f'height: {hh_}px'); ST={}
    body=f'<main style="width: {SW}px; height: {hh_}px; box-sizing: border-box; background: {t["base"]}; font-family: {FONT}">{w_}</main>'
    return page('Settings, '+tt,TCSS(t)+'\n'+PHC+'\n'+GCSS(t),body,STATIC).replace('"width":260,"height":900',f'"width":{SW},"height":{hh_}')
def set_phone(k,t=A):
    global NARROW
    NARROW=True
    _k,nav_,f_,tt=next(x for x in PAGES if x[0]==k)
    pg=f_(t); NARROW=False
    body=f'<main style="width: 390px; height: 844px; box-sizing: border-box; background: {t["base"]}; font-family: {FONT}">{sphone(nav_,pg,t,back=k in("claude","codex","sync"))}</main>'
    return page('Settings on a phone, '+tt,TCSS(t)+'\n'+PHC+'\n'+GCSS(t),body,STATIC).replace('"width":260,"height":900','"width":390,"height":844')
