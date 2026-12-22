# ==== the new look: one text size, black and white, three round dots ====
import json,math,re
import icons as IK
FONT="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Noto Sans CJK SC', system-ui, sans-serif"
MONO="'SF Mono', ui-monospace, Menlo, monospace"
L_=dict(k='light',picked='#ffffff',base='#ffffff',side='#f6f6f6',fill='#f3f3f3',hover='#f0f0f0',sel='#e8e8e8',press='#dedede',line='#ebebeb',rim='#e0e0e0',edge='#c2c2c2',dis='#8c8c8c',soft='#696969',ink='#171717',on='#ffffff',blue='#2468d4',mid='#9a9a9a',
        ring='rgb(0 0 0 / 0.06)',lift='0 1px 2px rgb(0 0 0 / 0.06), 0 2px 8px rgb(0 0 0 / 0.08)',float='0 0 0 1px rgb(0 0 0 / 0.05), 0 16px 48px rgb(0 0 0 / 0.16)',scrim='rgb(0 0 0 / 0.28)')
D_=dict(k='dark',picked='#2a2a2a',base='#1f1f1f',side='#141414',fill='#2a2a2a',hover='#2a2a2a',sel='#313131',press='#3a3a3a',line='#2e2e2e',rim='#3d3d3d',edge='#5e5e5e',dis='#848484',soft='#a8a8a8',ink='#ededed',on='#171717',blue='#7ba5f7',mid='#767676',
        ring='rgb(255 255 255 / 0.07)',lift='0 1px 2px rgb(0 0 0 / 0.3), 0 2px 8px rgb(0 0 0 / 0.24)',float='0 0 0 1px rgb(255 255 255 / 0.08), 0 16px 48px rgb(0 0 0 / 0.5)',scrim='rgb(0 0 0 / 0.5)')
ACT=dict(fill='#2468d4',hover='#1c59bb',text='#ffffff')      # Create, Save, Send, a switch that is on: one source
TITLE='font-size: 15px; line-height: 22px; font-weight: 600'      # the only bold there is: the name of a window or a panel
LINE=lambda t,c='',w=1: f' box-shadow: inset 0 0 0 {w}px {c or t["rim"]};'
CTL=lambda t: '#ececec' if t['k']=='light' else '#313131'
RESET="margin: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; box-sizing: border-box;"
ANIM='''@keyframes wk{0%{transform:translate(0,0)}13%,25%{transform:translate(7.4px,0)}38%,50%{transform:translate(7.4px,7.4px)}63%,75%{transform:translate(0,7.4px)}88%,100%{transform:translate(0,0)}}
.wk circle{animation:wk 2.4s cubic-bezier(.5,0,.2,1) infinite}
@keyframes ldh{0%{transform:translateX(0)}50%,100%{transform:translateX(11.4px)}}
@keyframes ldt{0%,50%{transform:translateX(0)}100%{transform:translateX(11.4px)}}
@keyframes ldb{0%{transform:translateX(0) scaleX(0)}50%{transform:translateX(0) scaleX(1)}100%{transform:translateX(11.4px) scaleX(0)}}
.ld *{animation:ldh .75s cubic-bezier(.6,0,.3,1) infinite alternate}
.ld .t{animation-name:ldt}
.ld .b{animation-name:ldb;transform-box:fill-box;transform-origin:left center}
@media (prefers-reduced-motion: reduce){.wk circle,.ld *{animation:none!important}*{transition:none!important}}'''
def page(title,body,w,h,css='',js='class Component extends DCLogic {\nrenderVals() { return {}; }\n}'):
    return f'''<!doctype html>
<html lang="zh-CN">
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
<script type="text/x-dc" data-dc-script data-props='{{"$preview":{{"width":{w},"height":{h}}}}}'>
{js}
</script>
</body>
</html>
'''
# ---- marks: always the same three dots ----
R=1.9
def _svg(x,s,cls='',lab=''): return f'<svg{f""" class="{cls}" """.rstrip() if cls else ""} {f"""role="img" aria-label="{lab}" """.rstrip() if lab else """aria-hidden="true" """.rstrip()} viewBox="0 0 16 16" style="width: {s}px; height: {s}px; flex: none; display: block">{x}</svg>'
_c=lambda x,y,c,st='',r=R: f'<circle cx="{x}" cy="{y}" r="{r}" fill="{c}"{f""" style="{st}" """.rstrip() if st else ""}></circle>'
def m_run(c,s=16,lab='Working'): return _svg(''.join(_c(4.3,4.3,c,f'transform: translate({p}); animation-delay: {d}s') for d,p in(('0','0, 0'),('-0.8','7.4px, 7.4px'),('-1.6','0, 7.4px'))),s,'wk',lab)
def m_wait(c,s=16,lab='Waiting'): return _svg(''.join(_c(x,8,c) for x in(2.3,8,13.7)),s,'',lab)
def m_err(c,s=16,lab='Error'): return _svg(f'<rect x="{8-R}" y="1.2" width="{2*R}" height="8.3" rx="{R}" fill="{c}"></rect>'+_c(8,13,c),s,'',lab)
def m_load(c,s=16,lab='Loading'): return _svg(f'<circle class="h" cx="2.3" cy="8" r="{R}" fill="{c}" style="transform: translateX(11.4px)"></circle><circle class="t" cx="2.3" cy="8" r="{R}" fill="{c}"></circle><rect class="b" x="2.3" y="{8-R}" width="11.4" height="{2*R}" fill="{c}"></rect>',s,'ld',lab)
def m_off(t,s=16,lab='Not done'): return _svg(f'<circle cx="8" cy="8" r="6.25" fill="none" stroke="{t["edge"]}" stroke-width="1.5"></circle>',s,'',lab)
def m_on(t,s=16,lab='Done'): return _svg(f'<circle cx="8" cy="8" r="7" fill="{t["ink"]}"></circle><path d="m5 8.300 2.100 2.100L11.100 6" fill="none" stroke="{t["base"]}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path>',s,'',lab)
def mark(k,t,s=16):
    return {'run':lambda:m_run(t['ink'],s),'you':lambda:m_wait(t['blue'],s,'Needs you'),'wait':lambda:m_wait(t['soft'],s),'err':lambda:m_err(t['ink'],s),'on':lambda:m_on(t,s),'off':lambda:m_off(t,s)}[k]() if k else ''
ic=lambda n,c='',s=16: IK.svg(IK.UI[n],c or None,s,sw=round(24/s,3))      # the line is 1.5 px at any size
# ---- parts ----
def ib(i,label,t,on=False,c='',s=32,st=''): return f'<button type="button" aria-label="{label}" class="ib" style="{RESET} padding: 0; width: {s}px; height: {s}px; flex: none; border-radius: 9999px; display: grid; place-items: center; color: {c or t["ink"]};{" background: "+t["sel"]+";" if on else ""}{st}">{ic(i)}</button>'
def bt(x,k,t,h=36,st='',w='',px=None):
    """pri the main action, blue. dan stops or deletes, ink. sec everything else, a thin line. txt only the word. st: off busy"""
    px=px if px is not None else (18 if h>=36 else 14)
    solid=k in('pri','dan') and st!='off'
    bg={'pri':ACT['fill'],'dan':t['ink']}[k] if solid else 'transparent'
    c=t['dis'] if st=='off' else {'pri':ACT['text'],'dan':t['base']}.get(k,t['ink'])
    inner=x
    if st=='busy': inner=f'<span aria-hidden="true" style="visibility: hidden">{x}</span><span style="position: absolute; inset: 0; display: grid; place-items: center">{m_load(c,20,x)}</span>'
    return f'<button type="button"{" disabled" if st in("off","busy") else ""} class="bt{"" if solid else " bq"}" style="{RESET} position: relative; height: {h}px; padding: 0 {px}px; flex: none; border-radius: 9999px; background: {bg}; color: {c}; font-weight: {500 if solid else 400}; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center;{"" if solid or k=="txt" else LINE(t)}{" cursor: default;" if st else ""}{w}">{inner}</button>'
def slot(x): return f'<span style="width: 16px; height: 16px; flex: none; display: grid; place-items: center">{x}</span>'
def row(name,t,m='',on=False,right='',w=None,lead=None,c='',hov=False,px=12,rail=False):
    """one line of any list"""
    ld=slot(lead if lead is not None else mark(m,t))
    bg=(t['picked'] if rail else t['sel']) if on else (t['sel'] if rail else t['hover']) if hov else ''
    return f'<button type="button" class="row"{""" aria-current="true" """.rstrip() if on else ""} style="{RESET} width: 100%; height: 36px; flex: none; padding: 0 {px}px; border-radius: 9999px; display: flex; align-items: center; gap: 10px;{" background: "+bg+";" if bg else ""}{" box-shadow: "+t["lift"]+";" if on and rail else ""}{" color: "+c+";" if c else ""}">{ld}<span style="flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;{" font-weight: 600;" if (w or (600 if m=="you" else 400))==600 else ""}">{name}</span>{right}</button>'
def num(x,t): return f'<span class="num" style="display: block; min-width: 20px; height: 20px; box-sizing: border-box; padding: 0 6px; flex: none; border-radius: 9999px; background: {t["blue"]}; color: {t["on"] if t["k"]=="dark" else "#ffffff"}; font-size: 13px; font-weight: 600; line-height: 20px; text-align: center; font-variant-numeric: tabular-nums">{x}</span>'
def gh(name,t,icon=None,right='',top=14,px=12): return f'<div style="margin-top: {top}px; height: 32px; flex: none; padding: 0 {px}px; display: flex; align-items: center; gap: 10px; color: {t["soft"]}">{slot(ic(icon)) if icon else ""}<span style="flex: 1; min-width: 0">{name}</span>{right}</div>'
def soft(x,t,st=''): return f'<span style="color: {t["soft"]};{st}">{x}</span>'
def chip(x,t,icon='',st=''): return f'<button type="button" class="chip" style="{RESET} height: 36px; padding: 0 14px 0 {12 if icon else 14}px; flex: none; border-radius: 9999px; box-shadow: inset 0 0 0 1px {t["edge"] if st=="open" else t["rim"]}; display: flex; align-items: center; gap: 8px; white-space: nowrap;{" color: "+t["dis"]+"; cursor: default;" if st=="off" else ""}">{ic(icon) if icon else ""}{x}</button>'
CAR=lambda t,h=28: f'<span aria-hidden="true" style="display: inline-block; width: 2px; height: {h}px; margin: 0 1px; border-radius: 1px; background: {t["ink"]}; vertical-align: {-5 if h>24 else -4}px"></span>'
def frow(label,val,ph,t,lock=False,h=52,caret=False):
    """a line in a form: what it is on the left, what you wrote on the right, one size"""
    c=t['dis'] if lock else t['ink']
    x=val+(CAR(t,20) if caret else '') if val else (CAR(t,20) if caret else '')+(f'<span style="color: {t["soft"]}">{ph}</span>' if ph else '')
    return f'<div style="min-height: {h}px; box-sizing: border-box; padding: 14px 24px; display: flex; gap: 16px; line-height: 24px; color: {c}"><span style="width: 88px; flex: none">{label}</span><div style="flex: 1; min-width: 0; text-wrap: pretty; overflow-wrap: anywhere">{x}</div></div>'
def hl_(t,m='0'): return f'<div aria-hidden="true" style="height: 1px; flex: none; margin: {m}; background: {t["line"]}"></div>'
def whead(title,t,acts='',px=24): return f'<header style="height: 56px; flex: none; box-sizing: border-box; padding: 0 12px 0 {px}px; display: flex; align-items: center; gap: 4px"><h3 style="margin: 0; flex: 1; min-width: 0; {TITLE}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{title}</h3>{acts}</header>'
def newbody(t,title,rows,chips,st='off',err='',go='Create',caret=0,full=False):
    lock=st=='busy';n=len(rows)
    body=hl_(t,'0 24px').join(frow(a,b,c,t,lock,104 if i==n-1 else 52,caret==i and not lock) for i,(a,b,c) in enumerate(rows))
    b=f'<span style="flex: 1 0 100%; margin-top: 8px; display: grid">{bt(go,"pri",t,44,st)}</span>' if full else f'<span style="margin-left: auto">{bt(go,"pri",t,36,st)}</span>'
    return f'{whead(title,t,ib("x","Close",t,c=t["soft"]))}{strip(err,t,close=False,px=24,h=48).replace("padding: 10px 10px 10px 24px","padding: 0 24px 8px") if err else ""}{body}<div style="padding: 16px 24px 24px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px">{"".join(chips)}{b}</div>'
def newdlg(t,title,rows,chips,st='off',err='',w=560,go='Create',caret=0):
    """every New window: its name, a line for each thing, a row of choices, one button. rows: (label, text, placeholder). caret: which line you are on"""
    return f'<div role="dialog" aria-label="{title}" class="dlg" style="position: relative; width: {w}px; max-width: 100%; box-sizing: border-box; border-radius: 24px; overflow: hidden; background: {t["base"]}; color: {t["ink"]}; box-shadow: {t["float"]}; font-size: 15px; line-height: 22px; text-align: left">{newbody(t,title,rows,chips,st,err,go,caret)}</div>'
def confirm(t,x,no,ok,k='dan',extra='',st='',w=400):
    """a small question: one sentence or two, all of it the same size, two buttons. When it fails the sentence says so and the button tries again"""
    return f'<div role="alertdialog" aria-label="{ok}" class="dlg" style="width: {w}px; max-width: 100%; box-sizing: border-box; padding: 24px; border-radius: 24px; background: {t["base"]}; color: {t["ink"]}; box-shadow: {t["float"]}; font-size: 15px; line-height: 22px; text-align: left; display: flex; flex-direction: column; gap: 24px"><p style="margin: 0; line-height: 24px; text-wrap: pretty; overflow-wrap: anywhere">{x}</p>{extra}<div style="display: flex; justify-content: flex-end; gap: 8px">{bt(no,"sec",t,36,"off" if st=="busy" else "")}{bt(ok,k,t,36,st)}</div></div>'
# ---- when something goes wrong: one sentence, one thing to do, and a cross that sends it away.
# It sits on the top edge of what it is about (the message box, a window), floats when it is about nothing in particular,
# takes the place of the message box when there is nothing to write, or fills a page that could not be read.
def strip(x,t,act='',close=True,nar=False,px=20,h=56):
    cx=ib('x','Dismiss',t,c=t['soft']) if close else ''
    tx=f'<span style="flex: 1; min-width: 0; line-height: 24px; text-wrap: pretty; overflow-wrap: anywhere">{x}</span>'
    if nar and act: return f'<div role="alert"><div style="padding: 10px 10px 14px {px}px"><div style="min-height: 32px; display: flex; align-items: center; gap: 8px">{tx}{cx}</div><div style="margin-top: 6px; display: flex; gap: 8px">{act}</div></div>{hl_(t)}</div>'
    return f'<div role="alert"><div style="min-height: {h}px; box-sizing: border-box; padding: 10px {12 if close else 10}px 10px {px}px; display: flex; align-items: center; gap: 8px">{tx}{act}{cx}</div>{hl_(t)}</div>'
def toast(x,t,act='',close=True): return f'<div role="status" style="min-height: 44px; box-sizing: border-box; padding: 6px {8 if act or close else 20}px 6px 20px; border-radius: 22px; background: {t["base"]}; box-shadow: {t["float"]}; color: {t["ink"]}; display: inline-flex; align-items: center; gap: 8px; white-space: nowrap"><span style="margin-right: {8 if act or close else 0}px">{x}</span>{act}{ib("x","Dismiss",t,c=t["soft"]) if close else ""}</div>'
def endb(t,x,act='',nar=False):
    """in the place of the message box"""
    b=f'<div style="padding: 14px 12px 14px 20px"><div style="line-height: 24px; text-wrap: pretty">{x}</div><div style="margin-top: 10px; display: flex; gap: 8px">{act}</div></div>' if nar and act else f'<div style="min-height: 56px; box-sizing: border-box; padding: 10px {10 if act else 20}px 10px 20px; display: flex; align-items: center; gap: 8px"><span style="flex: 1; min-width: 0; line-height: 24px">{x}</span>{act}</div>'
    return f'<div role="status" style="border-radius: 26px; background: {t["base"]}; color: {t["ink"]}; box-shadow: 0 0 0 1px {t["rim"]}, 0 4px 20px rgb(0 0 0 / 0.05); overflow: hidden">{b}</div>'
def empty(t,icon,x,act='',c='soft'):
    """nothing here, or it could not be read: one small mark, a few words, at most one button"""
    return f'<div style="height: 100%; box-sizing: border-box; padding: 0 24px 40px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; text-align: center; color: {t[c]}">{icon if icon.startswith("<") else ic(icon,"",20) if icon else ""}<span style="line-height: 24px; text-wrap: balance">{x}</span>{f"""<div style="margin-top: 4px; color: {t["ink"]}">{act}</div>""" if act else ""}</div>'
def fmsg(x,t): return f'<div role="alert" style="padding: 8px 14px 0; line-height: 24px; color: {t["ink"]}">{x}</div>'
# ---- a question that waits for you: it sits on the message box, and you can always just write instead
def opt_(k,x,t,tail='',dim=False,to=''): return f'<button type="button" class="opt" style="{RESET} width: 100%; min-height: 44px; padding: 10px 12px; border-radius: 14px; display: flex; align-items: center; gap: 14px; line-height: 24px;{" color: "+t["dis"]+";" if dim else ""}"><span style="width: 12px; flex: none; color: {t["dis"] if dim else t["soft"]}">{k}</span><span style="flex: 1; min-width: 0; text-wrap: pretty">{x}</span>{tail}</button>'
def askt(t,q,opts,close=True,line=True): return f'<div role="group" aria-label="Question"><div style="padding: 12px 8px 8px"><div style="min-height: 36px; padding: 0 4px 4px 12px; display: flex; align-items: flex-start; gap: 8px"><span style="flex: 1; min-width: 0; padding: 4px 0; line-height: 24px; text-wrap: pretty">{q}</span>{ib("x","Not now",t,c=t["soft"]) if close else ""}</div>{opts}</div>{hl_(t) if line else ""}</div>'
def card(t,x,r=22): return f'<div style="border-radius: {r}px; background: {t["base"]}; color: {t["ink"]}; box-shadow: inset 0 0 0 1px {t["rim"]}">{x}</div>'
def swt(on,t,label='On'):
    """a switch"""
    return f'<button type="button" role="switch" aria-checked="{"true" if on else "false"}" aria-label="{label}" style="{RESET} padding: 3px; width: 44px; height: 26px; flex: none; border-radius: 9999px; background: {ACT["fill"] if on else t["edge"]}; display: flex; justify-content: {"flex-end" if on else "flex-start"}"><span style="width: 20px; height: 20px; border-radius: 9999px; background: #ffffff"></span></button>'
def mrow(x,t,on=False,right='',hov=False,off=False,lead=''): return f'<button type="button" role="menuitem" class="mi" style="{RESET} width: 100%; height: 36px; padding: 0 16px; display: flex; align-items: center; gap: 10px;{" background: "+t["hover"]+";" if hov else ""}{" color: "+t["dis"]+"; cursor: default;" if off else ""}">{lead}<span style="flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{x}</span>{soft(right,t) if right else ""}{ic("check") if on else ""}</button>'
def menu(rows,t,w=220): return f'<div role="menu" style="width: {w}px; box-sizing: border-box; padding: 8px 0; border-radius: 18px; background: {t["base"]}; color: {t["ink"]}; box-shadow: {t["float"]}; font-size: 15px; line-height: 22px; text-align: left">{"".join(rows)}</div>'
def effort(n,k,t,lab):
    """how hard it thinks: dots that grow"""
    s=[5,7,9,11,13,15][:n]
    return f'<div style="height: 44px; padding: 0 16px; display: flex; align-items: center; gap: 12px"><span style="flex: 1">Effort</span><span role="slider" aria-label="Effort" aria-valuetext="{lab}" style="display: flex; align-items: center; gap: 7px">'+''.join(f'<span style="width: {x}px; height: {x}px; border-radius: 9999px; background: {t["ink"] if i<k else t["rim"]}"></span>' for i,x in enumerate(s))+f'</span><span style="min-width: 56px; text-align: right; color: {t["soft"]}">{lab}</span></div>'
def modelpop(t,prov='Claude Code',models=(('Opus',1),('Sonnet',0),('Haiku',0),('Custom…',0)),n=5,k=3,lab='High',st='pri',note='',w=300):
    hd=f'<button type="button" class="mi" aria-haspopup="menu" style="{RESET} width: 100%; height: 44px; padding: 4px 16px 0; display: flex; align-items: center; gap: 4px; font-weight: 600">{prov}<span style="color: {t["soft"]}">{ic("down")}</span></button>'
    ln=f'<div aria-hidden="true" style="height: 1px; margin: 8px 16px; background: {t["line"]}"></div>'
    return f'<div role="dialog" aria-label="Change model" style="width: {w}px; box-sizing: border-box; padding: 6px 0 16px; border-radius: 24px; background: {t["base"]}; color: {t["ink"]}; box-shadow: {t["float"]}; font-size: 15px; line-height: 22px; text-align: left">{hd}{"".join(mrow(m,t,on=bool(o)) for m,o in models)}{ln}{effort(n,k,t,lab)}{note}<div style="margin: 8px 16px 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px">{bt("Cancel","sec",t,36,"","",0)}{bt("Save","pri",t,36,"" if st=="pri" else st,"",0)}</div></div>'
# ---- task graph: dots on lines ----
G5=({'a':(0,1),'b':(1,1),'c':(2,0),'d':(2,2),'e':(3,1)},['ab','bc','bd','ce','de'])
def gfill(k,t): return {'on':t['ink'],'run':t['mid'],'you':t['blue'],'err':t['ink'],'off':t['rim']}[k]
def graph(st,t,w=288,G=G5,dy=20,r=6.5,pad=8):
    N,Ed=G;mx=max(v[0] for v in N.values());my=max(v[1] for v in N.values());gx=(w-2*pad-2*r)/mx;h=my*dy+2*r+8
    P={k:(pad+r+x*gx,r+4+y*dy) for k,(x,y) in N.items()}
    d=''
    for e in Ed:
        (x1,y1),(x2,y2)=P[e[0]],P[e[1]];c=(x1+x2)/2
        d+=f'M{x1:.1f} {y1:.1f}H{x2:.1f}' if y1==y2 else f'M{x1:.1f} {y1:.1f}C{c:.1f} {y1:.1f} {c:.1f} {y2:.1f} {x2:.1f} {y2:.1f}'
    return f'<svg role="img" aria-label="Task graph" viewBox="0 0 {w} {h:.0f}" style="width: {w}px; height: {h:.0f}px; display: block"><path d="{d}" fill="none" stroke="{t["rim"]}" stroke-width="1.5"></path>'+''.join(f'<circle cx="{P[k][0]:.1f}" cy="{P[k][1]:.1f}" r="{r}" fill="{gfill(st[k],t)}"></circle>'+(f'<path d="M{P[k][0]:.1f} {P[k][1]-3.2:.1f}v3.4M{P[k][0]:.1f} {P[k][1]+3.1:.1f}v.01" stroke="{t["base"]}" stroke-width="1.7" stroke-linecap="round"></path>' if st[k]=='err' else '') for k in N)+'</svg>'
