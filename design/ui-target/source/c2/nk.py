# ==== the old helpers, redrawn in the new look. Exec'd after them, so every page picks these up ====
import kit as K
from kit import L_,D_,ANIM,m_run,m_wait,m_err,m_load,m_on,m_off
def KT(t): return L_ if t['scheme']=='light' else D_
A.update(side='#f6f6f6',sunken='#f3f3f3',hover='#f0f0f0',sel='#e8e8e8',press='#dedede',edge='#c2c2c2',dis='#8c8c8c',soft='#696969',shadow=L_['lift'],line=L_['line'],picked='#ffffff',rim=L_['rim'])
B.update(base='#1f1f1f',side='#141414',sunken='#2a2a2a',hover='#2a2a2a',sel='#313131',press='#3a3a3a',edge='#5e5e5e',dis=D_['dis'],soft='#a8a8a8',ink='#ededed',shadow=D_['lift'],line=D_['line'],picked='#2a2a2a',rim=D_['rim'])
A['c']=dict(blue='#2468d4',green='#171717',red='#171717');A['t']=dict(blue='#2468d4',green='#171717',red='#171717')
B['c']=dict(blue='#7ba5f7',green='#ededed',red='#ededed');B['t']=dict(blue='#7ba5f7',green='#ededed',red='#ededed');B['on']='#171717'
TXT='font-size: 15px; line-height: 22px'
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
{ANIM}
{css}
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
FSH=lambda t: KT(t)['float']
SFC=lambda t: t['base']
OLN=lambda t: f' box-shadow: inset 0 0 0 1px {t["rim"]};'
SPIN=lambda c,s=16: m_load(c,20)
def spn(t=A,label='Loading',s=16): return f'<span role="status" aria-label="{label}" style="display: grid; place-items: center; width: 20px; height: 20px; flex: none">{m_load(t["ink"],20,label)}</span>'
def g(k,t,s=16,m=None,spin=True):
    return K.mark({'run':'run','you':'you','fail':'err','done':'on','none':'off'}[k],KT(t),s)
def bx(x,k='sec',t=A,h=32,px=None,st='',w='',lead=''):
    h={32:36,36:40,30:32}.get(h,h);px=px if px is not None else (20 if h>=40 else 16);solid=k in('pri','dan') and st!='off'
    bg={'pri':K.ACT['fill'],'dan':t['ink']}[k] if solid else 'transparent';c=t['dis'] if st=='off' else {'pri':K.ACT['text'],'dan':t['base']}.get(k,t['ink'])
    inner=f'<span aria-hidden="true" style="visibility: hidden">{x}</span><span style="position: absolute; inset: 0; display: grid; place-items: center">{m_load(c,20,x)}</span>' if st=='busy' else lead+x
    return f'<button type="button"{" disabled" if st in("off","busy") else ""} style="{BASE} position: relative; height: {h}px; padding: 0 {px}px; flex: none; border-radius: 9999px; background: {bg}; color: {c}; {TXT}; font-weight: {500 if solid else 400}; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 8px;{"" if solid or k=="txt" else OLN(t)}{" outline: 2px solid "+t["ink"]+"; outline-offset: 2px;" if st=="focus" else ""}{w}">{inner}</button>'
def icb(k,label,t=A,s=32,bg='',c='',color=''): return f'<button type="button" aria-label="{label}" style="{BASE} padding: 0; width: {s}px; height: {s}px; flex: none; border-radius: 9999px; display: grid; place-items: center;{" background: "+bg+";" if bg else ""}{" color: "+(color or t["ink"])+";"}">{IK.ui(k)}</button>'
def sw(on,label,t=A): return f'<button type="button" role="switch" aria-checked="{"true" if on else "false"}" aria-label="{label}" style="{BASE} padding: 3px; width: 44px; height: 26px; flex: none; border-radius: 9999px; background: {K.ACT["fill"] if on else t["edge"]}; display: flex; justify-content: {"flex-end" if on else "flex-start"}"><span style="width: 20px; height: 20px; border-radius: 9999px; background: #ffffff"></span></button>'
def small(x,c=None): return f'<span style="{TXT}; color: {c or A["soft"]}">{x}</span>'
def r(title,t=A,bg='',lead='',tr='',trc='',sub_='',focus=False,w=400,color='',sh=False,act='',chev='',menu=False,mask=False):
    ld=f'<span style="width: 16px; height: 16px; flex: none; display: grid; place-items: center">{lead}</span>' if lead is not None else ''
    if sh: bg=t['picked']
    tx=f'<span style="flex: 1; min-width: 0; display: flex; flex-direction: column"><span style="overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: {600 if w>400 else 400}">{title}</span>{f"""<span style="color: {t["soft"]}; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">{sub_}</span>""" if sub_ else ""}</span>'
    tl=f'<span style="flex: none; color: {trc or t["soft"]}; font-variant-numeric: tabular-nums">{tr}</span>' if tr else ''
    ch=f'<span style="flex: none; color: {t["soft"]}">{IK.ui(chev)}</span>' if chev else ''
    return f'<button type="button" style="{BASE} position: relative; width: 100%; min-height: {60 if sub_ else 36}px; padding: 0 12px; border-radius: {18 if sub_ else 9999}px; display: flex; align-items: center; gap: 10px; {TXT}; color: {color or t["ink"]};{" background: "+bg+";" if bg else ""}{" box-shadow: "+t["shadow"]+";" if sh else ""}{" outline: 2px solid "+t["ink"]+"; outline-offset: -2px;" if focus else ""}">{ld}{tx}{tl}{ch}</button>'
def sh_(label,right='',t=A,icon_=''): return f'<div style="height: 40px; flex: none; box-sizing: border-box; padding: 0 12px; display: flex; align-items: center; gap: 10px; color: {t["soft"]}">{icon_}<h4 style="margin: 0; flex: 1; {TXT}; font-weight: 400">{label}</h4>{right}</div>'
def head(title,acts='',t=A,back=False): return f'<div style="height: 56px; flex: none; box-sizing: border-box; padding: 0 12px 0 {12 if back else 20}px; display: flex; align-items: center; gap: {4 if back else 8}px">{icb("back","Back",t) if back else ""}<h3 style="margin: 0; flex: 1; min-width: 0; {TXT}; font-weight: 600">{title}</h3><span style="display: flex; gap: 4px">{acts}</span></div>'
def mr(x,t=A,st='',lead='',tr='',c='',tail='',on=False,h=36,sub_=''):
    col=t['dis'] if st=='off' else c or t['ink'];bg=t['hover'] if st=='hover' else ''
    return f'<button type="button" role="menuitem"{" disabled" if st=="off" else ""} style="{BASE} width: 100%; min-height: 36px; padding: 0 16px; display: flex; align-items: center; gap: 10px; {TXT}; color: {col};{" background: "+bg+";" if bg else ""}">{lead}<span style="flex: 1; min-width: 0; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{x}</span>{f"""<span style="color: {t["soft"]}; white-space: nowrap">{tr}</span>""" if tr else ""}{tail}{IK.ui("check") if on else ""}</button>'
def mbox(x,w=208,t=A,label='Menu',pad=8): return f'<div role="menu" aria-label="{label}" style="width: {w}px; max-width: 100%; box-sizing: border-box; border-radius: 20px; overflow: hidden; padding: 8px 0; background: {t["base"]}; color: {t["ink"]}; box-shadow: {FSH(t)}; text-align: left">{x}</div>'
def inp(ph,v='',t=A,h=36,st='',lead='',tail='',mono_=False,pw=False,label=''):
    c={'focus':t['edge'],'err':t['c']['red'],'off':t['line']}.get(st,t['rim'])
    return f'<label{" class=~fd~" if st=="live" else ""} style="height: 36px; box-sizing: border-box; padding: 0 14px; border-radius: 9999px; box-shadow: inset 0 0 0 {"1.5px" if st=="err" else "1px"} {c}; display: flex; align-items: center; gap: 8px; min-width: 0; color: {t["soft"]}">{lead}<input type="{"password" if pw else "text"}" aria-label="{label or ph}" placeholder="{ph}" value="{v}"{" disabled" if st=="off" else ""} style="{BASE} --ph: {t["soft"]}; cursor: text; flex: 1; min-width: 0; padding: 0; outline: none; {TXT}; color: {t["dis"] if st=="off" else t["ink"]}">{tail}</label>'.replace('~','"')
def qb(x,t=A,last=True,c='',off=False,cls=''):
    """everything but the main action: a thin line, the same one the windows use"""
    return f'<button type="button"{" disabled" if off else ""}{f""" class="{cls}" """ if cls else ""} style="{BASE} height: 36px; padding: 0 16px;{" margin-right: 8px;" if last is False else ""} flex: none; border-radius: 9999px; background: transparent; color: {t["dis"] if off else t["ink"]}; {TXT}; white-space: nowrap;{OLN(t)}">{x}</button>'
def qs(v,label,t=A,last=True,off=False,st=''): return f'<button type="button" aria-label="{label}" aria-haspopup="listbox"{" disabled" if off else ""} style="{BASE} height: 36px; padding: 0 8px 0 12px;{" margin-right: -12px;" if last else ""} flex: none; border-radius: 9999px; background: {t["hover"] if st else "transparent"}; color: {t["dis"] if off else t["ink"]}; display: flex; align-items: center; gap: 4px; {TXT}; white-space: nowrap">{v}<span style="color: {t["dis"] if off else t["soft"]}">{IK.ui("down")}</span></button>'
def qmeta(x,t=A): return f'<span style="margin-left: 10px; color: {t["soft"]}; font-variant-numeric: tabular-nums">{x}</span>' if x else ''
def qrow(title,ctl='',meta='',desc='',t=A,lead='',gap=0):
    tx=f'<span style="color: {t["soft"]}; text-wrap: pretty">{desc}</span>' if desc else ''
    return f'<div style="min-height: {76 if desc else 56}px; box-sizing: border-box; padding: {14 if desc else 8}px 12px; display: flex; align-items: center; gap: 16px"><div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px"><span style="display: flex; align-items: center">{f"""<span style="margin-right: 10px; display: grid; place-items: center">{lead}</span>""" if lead else ""}<span style="min-width: 0; overflow-wrap: anywhere">{title}{qmeta(meta,t)}</span></span>{tx}</div>{f"""<div style="display: flex; align-items: center; gap: {gap}px; flex: none">{ctl}</div>""" if ctl else ""}</div>'
blue_n=lambda k,t=A: f'<span style="min-width: 20px; height: 20px; box-sizing: border-box; padding: 0 6px; border-radius: 9999px; background: {t["c"]["blue"]}; color: {t["on"]}; font-size: 13px; font-weight: 600; line-height: 20px; text-align: center">{k}</span>'
def dlg(title,paras,acts,t=A,w=400,extra='',err='',split=True,x_=False):
    ps=''.join(f'<p style="margin: 0; {TXT.replace("22","24")}; color: {t["soft"]}; text-wrap: pretty; overflow-wrap: anywhere">{p_}</p>' for p_ in paras)
    er=f'<p role="alert" style="margin: 0; {TXT}; color: {t["t"]["red"]}">{err}</p>' if err else ''
    ft=f'<div style="display: grid; grid-template-columns: repeat({len(acts)}, minmax(0, 1fr)); gap: 8px">{"".join(acts)}</div>' if acts else ''
    return f'<div role="alertdialog" aria-label="{title}" style="width: {w}px; max-width: 100%; box-sizing: border-box; padding: 24px; border-radius: 28px; background: {t["base"]}; color: {t["ink"]}; box-shadow: {FSH(t)}; display: flex; flex-direction: column; gap: 24px; text-align: left"><div style="display: flex; flex-direction: column; gap: 8px"><h4 style="margin: 0; font-size: 20px; font-weight: 600; line-height: 28px; letter-spacing: -0.01em; overflow-wrap: anywhere">{title}</h4>{ps}{extra}{er}</div>{ft}</div>'
# ---- settings frame ----
SW,SH=920,660
def W_(k,on,label,t):
    if not LIVE: return sw(ST.get('s_'+k,on),label,t)
    UA.add('tg_'+k); s_='A' if t is A else 'B';kn="#ffffff"
    return f'<button type="button" role="switch" aria-checked="{hole("s."+k)}" aria-label="{label}" onClick="{hole("a.tg_"+k)}" style="{BASE} padding: 3px; width: 44px; height: 26px; flex: none; border-radius: 9999px; background: {hole("sb"+s_+"."+k)}; display: flex; justify-content: {hole("sj."+k)}"><span style="width: 20px; height: 20px; border-radius: 9999px; background: {kn}"></span></button>'
def snav(on,t):
    o='';s_='A' if t is A else 'B'
    for k,x,i in NAV:
        b=r(x,t,'',lead=IK.ui(i),sh=k==on and not LIVE)
        if k=='resources': b=b.replace('</button>',when('due',blue_n(hole('due') if LIVE else 2,t))+'</button>')
        if k=='computers': b=b.replace('</button>',when('join',blue_n(1,t))+'</button>')
        if LIVE: b=re.sub(r'style="([^"]*?);?"',lambda m: f'class="nav" aria-current="{hole("nc."+k)}" style="{m.group(1)}; background: {hole("nb"+s_+"."+k)}; box-shadow: {hole("ns"+s_+"."+k)}"',act('go_'+k,b),count=1)
        elif k==on: b=b.replace('<button type="button"','<button type="button" aria-current="page"',1)
        o+=b
    return f'<div style="width: 224px; flex: none; box-sizing: border-box; padding: 10px 12px; background: {t["side"]}"><nav aria-label="Settings categories" style="display: flex; flex-direction: column">{o}</nav></div>'
def shead(title,t,acts='',meta='',back=''):
    """the same bar the conversation and the right column have"""
    return f'<div style="height: 56px; flex: none; box-sizing: border-box; padding: 0 16px 0 {16 if back else 28}px; display: flex; align-items: center; gap: 4px">{act("go_"+back,icb("back","Back to "+back.capitalize(),t,32)) if back else ""}<h2 style="margin: 0; {TXT}; font-weight: 600">{title}</h2><span style="flex: 1"></span><span style="display: flex; align-items: center; gap: 4px">{acts}{act("close",icb("x","Close settings",t,color=t["soft"]))}</span></div>'
def rfr(k,t,label='Refresh'):
    b=icb('refresh',label,t,color=t['soft'])
    if not LIVE: return b
    return when('rf0',act('rf',b))+when('rf1',f'<span role="status" aria-label="Refreshing" style="width: 32px; height: 32px; display: grid; place-items: center">{m_load(t["ink"],20)}</span>',False)
WSH=lambda t: '0 0 0 1px rgb(0 0 0 / 0.05), 0 24px 64px rgb(0 0 0 / 0.22)' if t is A else '0 0 0 1px rgb(255 255 255 / 0.08), 0 24px 64px rgb(0 0 0 / 0.5)'
def swin(on,sect,t=A,h=SH,sh=False): return f'<div role="dialog" aria-label="Settings" style="position: relative; width: {SW}px; height: {h}px; border-radius: 28px; overflow: hidden; background: {t["base"]}; color: {t["ink"]};{" box-shadow: "+WSH(t)+";" if sh else ""} display: flex; {TXT}; text-align: left">{snav(on,t)}{sect}</div>'
def sect_(pg,h=FLOW):
    hd,body,ft=(list(pg)+[''])[:3]
    return f'<section style="flex: 1; min-width: 0; display: flex; flex-direction: column">{hd}<div class="sc" style="{h} padding: 0 16px {8 if ft else 24}px; display: flex; flex-direction: column; gap: 20px">{body}</div>{ft}</section>'
GCSS=lambda t: f'.gr>*{{position:relative}}.gr>*+*::before{{content:"";position:absolute;left:12px;right:12px;top:0;height:1px;background:{t["line"]}}}.gr>.rw:hover::before,.gr>.rw:hover+*::before{{background:transparent}}'
def fline(label,f_,b,t,w=300): return f'<div style="min-height: 56px; box-sizing: border-box; padding: 8px 12px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">{label}</span><div style="width: {w}px">{f_}</div>{b}</div>'
tlink=lambda x,t,c='': qb(x,t) if not c else bx(x,'dan',t)
_tl0=lambda x,t,c='': f'<button type="button" class="tl" style="{BASE} padding: 0; {TXT}; font-weight: 500; color: {c or t["ink"]}">{x}</button>'
kv=lambda a,b,c,t: f'<div style="height: 36px; padding: 0 12px; display: flex; align-items: center; gap: 16px"><span style="flex: 1">{a}</span><span style="color: {t["soft"]}; font-variant-numeric: tabular-nums">{b}</span><span style="width: 84px; text-align: right; font-variant-numeric: tabular-nums">{c}</span></div>'
def sphone(on,pg,t=A,h=844,back=False):
    hd,body,ft=(list(pg)+[''])[:3]
    ri=hd[hd.index('<span style="flex: 1"></span>')+len('<span style="flex: 1"></span>'):hd.rindex('</div>')]
    ttl=re.search(r'<h2[^>]*>(.*?)</h2>',hd).group(1)
    top_=f'<div style="height: 60px; flex: none; box-sizing: border-box; padding: 0 12px 0 {12 if back else 20}px; display: flex; align-items: center; gap: {4 if back else 8}px">{icb("back","Back",t,36) if back else ""}<h2 style="margin: 0; flex: 1; min-width: 0; {K.TITLE}">{ttl}</h2>{ri}</div>'
    pl=''.join(f'<button type="button"{" aria-current=page" if k==on else ""} style="{BASE} height: 36px; padding: 0 14px; flex: none; border-radius: 9999px; display: flex; align-items: center; gap: 6px; white-space: nowrap; color: {t["ink"] if k==on else t["soft"]}; background: {t["sel"] if k==on else "transparent"}">{x}{blue_n(2,t) if k=="resources" else blue_n(1,t) if k=="computers" else ""}</button>' for k,x,_i in NAV)
    i=[k for k,_x,_i in NAV].index(on)
    strip='' if back else f'<nav aria-label="Settings categories" style="height: 44px; flex: none; padding: 0 20px; overflow: hidden"><div style="display: flex; gap: 6px; margin-left: -{[0,0,180,0,400,0,0][i]}px">{pl}</div></nav>'
    return f'<div role="dialog" aria-label="Settings" style="width: 390px; height: {h}px; box-sizing: border-box; padding-top: 12px; overflow: hidden; background: {t["base"]}; color: {t["ink"]}; display: flex; flex-direction: column; {TXT}; text-align: left">{top_}{strip}<div style="flex: 1; min-height: 0; overflow: hidden; padding: 8px 8px 20px; display: flex; flex-direction: column; gap: 20px">{body}</div>{ft}</div>'
# ---- the app behind it ----
def s_left(t,sel='星桥支付',gear=''):
    k=KT(t);R_=lambda n_,m='',**a: K.row(n_,k,m,on=n_==sel,rail=True,**a);pl=K.ib('plus','New project manager',k)
    return f'<nav aria-label="Workspace" style="width: 248px; flex: none; box-sizing: border-box; padding: 44px 8px 8px; display: flex; flex-direction: column">{K.row("Router",k,lead=K.ic("bell"),right=K.num(2,k),on=sel=="Router",rail=True)}{K.gh("Pinned",k,"pin")}{R_("星桥支付","run")}{R_("个人博客")}{K.gh("MacBook Pro",k,"monitor",pl.replace("height: 32px;","height: 32px; margin-right: -12px;"))}{R_("论文排版模板")}{R_("家庭影音库","you")}{R_("播客剪辑工具","run")}{R_("行情抓取","err")}{K.gh("Studio Mac",k,"monitor",pl.replace("height: 32px;","height: 32px; margin-right: -12px;"))}{R_("开源压测工具","you")}{R_("数据标注")}<div style="margin-top: auto; display: flex; align-items: center; gap: 2px"><div style="flex: 1; min-width: 0">{K.row("Account",k,lead=K.ic("user"))}</div><button type="button" aria-label="Usage 62%" style="{BASE} height: 36px; padding: 0 10px; border-radius: 9999px; display: flex; align-items: center; gap: 6px">{K.ic("glass")}{K.soft("62%",k)}</button>{gear or K.ib("gear","Settings",k,s=36)}</div></nav>'
def appbg(t,chat_='',gear_=''):
    k=KT(t);gear=gear_ or act('open',icb('gear','Settings',t,36))
    from bwin import bar,me,filec,runline
    comp_=f'<div style="box-sizing: border-box; padding: 16px 12px 12px 20px; border-radius: 26px; background: {k["base"]}; box-shadow: 0 0 0 1px {k["rim"]}, 0 4px 20px rgb(0 0 0 / 0.05); display: flex; flex-direction: column; gap: 10px"><span style="line-height: 24px; color: {k["soft"]}">Message 星桥支付</span><div style="display: flex; align-items: center; gap: 4px; margin-left: -10px">{K.ib("plus","Add files",k,s=36)}<span style="flex: 1"></span><span style="padding: 0 8px 0 12px; display: flex; align-items: center; gap: 6px; color: {k["soft"]}">Opus High{K.ic("down")}</span><span style="width: 36px; height: 36px; border-radius: 9999px; background: {k["ink"]}; display: grid; place-items: center"><span style="width: 12px; height: 12px; border-radius: 3px; background: {k["base"]}"></span></span></div></div>'
    chat=f'<div style="flex: 1; min-width: 0; display: flex; flex-direction: column">{bar("星桥支付",K.ib("message","Side chat",k)+K.ib("terminal","Terminal",k)+K.ib("folder","Files",k)+K.ib("panel","Work",k),k)}<div style="flex: 1; padding: 16px 32px 0; display: flex; flex-direction: column; gap: 20px; line-height: 26px">{me("先把限流和重复扣款修掉",k)}<span>已建好 3 张互不冲突的任务图，正在并行推进。限流方案写好了，可以先看。</span>{filec("限流方案.md",k)}{runline("Running tests","12s",k)}</div><div style="padding: 20px 24px">{comp_}</div></div>'
    pan=f'<div style="width: 336px; flex: none; box-sizing: border-box; border-left: 1px solid {k["line"]}; display: flex; flex-direction: column">{bar("Work",K.ib("x","Close",k,c=k["soft"]),k,20)}<div style="margin-top: -12px; padding: 0 8px">{K.gh("Needs you",k,top=12)}{K.row("上游失败缓存设多久",k,"you")}{K.gh("In progress",k,top=12)}{K.row("按厂商拆分额度窗口",k,"run",right=K.soft("2/5",k))}<div style="padding: 4px 16px 8px 38px">{K.graph(dict(a="on",b="on",c="you",d="run",e="off"),k,250)}</div>{K.row("修复回调重复扣款",k,"run")}{K.row("排查探活超时",k,"err")}{K.gh("Done",k,top=12)}{K.row("Webhook 验签加固",k)}</div></div>'
    return f'<div style="position: absolute; inset: 0; display: flex; background: {k["side"]}; color: {k["ink"]}; {TXT}">{s_left(t,gear=gear)}<div style="flex: 1; min-width: 0; margin: 8px 8px 8px 0; border-radius: 18px; background: {k["base"]}; box-shadow: 0 0 0 1px {k["ring"]}, 0 1px 3px rgb(0 0 0 / 0.04); display: flex; overflow: hidden">{chat}{pan}</div></div>'
SCR=lambda t: KT(t)['scrim']
def hovcls(x,t,p):
    H_={'transparent':t['hover'],K.ACT['fill']:K.ACT['hover'],t['ink']:'#383838' if t is A else '#d4d4d4'}
    names={k:f'{p}{i}' for i,k in enumerate(H_)}
    skip=(' disabled','class="nav"','class="mi"','class="tb"','role="switch"','class="shut"','class="rw"','class="tl"')
    def f_(m):
        tag=m.group(0)
        if any(k in tag for k in skip): return tag
        st=re.findall(r'background: (#[0-9a-f]{6}|transparent)',tag); c=names.get(st[-1]) if st else None
        if not c: return tag
        return tag.replace('class="',f'class="{c} ',1) if 'class="' in tag else tag.replace('<button ',f'<button class="{c}" ',1)
    hv="#ececec" if t is A else t["sel"]
    css=''.join(f'.{names[k]}:hover{{background:{v} !important}}\n' for k,v in H_.items())
    css+=f'.{p}w a:hover,.{p}w .nav:not([aria-current="page"]):hover{{background:{hv} !important}}\n.{p}w .mi:hover,.{p}w .rw:hover,.{p}w .tb:not([aria-selected="true"]):hover{{background:{t["hover"]} !important}}\n.{p}w .tl:hover{{text-decoration:underline}}\n.{p}w button:focus-visible,.{p}w a:focus-visible{{outline:2px solid {t["ink"]};outline-offset:-2px}}\n.{p}w .sc::-webkit-scrollbar{{display:none}}\n'
    css+=f'.{p}w .fd:focus-within{{box-shadow:inset 0 0 0 1px {t["edge"]} !important}}\n.{p}w input::placeholder,.{p}w textarea::placeholder{{color:var(--ph,{t["soft"]})}}\n'+GCSS(t).replace('.gr>',f'.{p}w .gr>')+'\n'
    return re.sub(r'<button [^>]*>',f_,x),css
PHC='input::placeholder,textarea::placeholder{color:var(--ph,#696969);opacity:1}'
def post(s):
    s=s.replace('padding: 0 20px; border-top: 1px solid '+A['sel'],'padding: 0 28px; border-top: 1px solid '+A['line']).replace('padding: 0 20px; border-top: 1px solid '+B['sel'],'padding: 0 28px; border-top: 1px solid '+B['line'])
    for a,b in (('font-size: 14px; line-height: 20px',TXT),('font-size: 14px; line-height: 22px','font-size: 15px; line-height: 24px'),('font-size: 12px; line-height: 16px',TXT),('font-size: 12px; line-height: 20px',TXT),('font-size: 12px','font-size: 15px'),('font-size: 14px','font-size: 15px')): s=s.replace(a,b)
    return s
