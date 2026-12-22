# ==== shared pieces for the detail boards, built only from kit ====
from bnew import *
from bwin import me,filec,runline,bar
T15='font-size: 15px; line-height: 22px'
def pane(x,t=L_,pad='20px',w='',bg='',st='',r=24): return f'<div style="{w or "min-width: 0;"} box-sizing: border-box; padding: {pad}; border-radius: {r}px; background: {bg or t["base"]}; color: {t["ink"]}; box-shadow: inset 0 0 0 1px {t["line"]}; {st}">{x}</div>'
def lab(x,t=L_,px=4): return f'<span style="padding: 0 {px}px; font-weight: 500; color: {t["ink"]}">{x}</span>'
def cel(x,l,t=L_,px=4,g=14): return f'<div style="min-width: 0; display: flex; flex-direction: column; gap: {g}px">{x}{lab(l,t,px) if l else ""}</div>'
def grid(cells,cols=2,gap='44px 40px',al='start'): return f'<div style="display: grid; grid-template-columns: repeat({cols}, minmax(0, 1fr)); gap: {gap}; align-items: {al}">{"".join(cells)}</div>'
def stg(cells,cols=3,t=L_,gap='40px 24px',pad='40px 20px',al='start',ji='center'): return f'<div style="padding: {pad}; border-radius: 28px; background: {STG(t)}; color: {t["ink"]}; display: grid; grid-template-columns: repeat({cols}, minmax(0, 1fr)); gap: {gap}; align-items: {al}; justify-items: {ji}">{"".join(cells)}</div>'
def darkbox(x,pad='40px'): return f'<div style="padding: {pad}; border-radius: 28px; background: {D_["base"]}; color: {D_["ink"]}">{x}</div>'
def H2(x,c='',s=20,lh=28): return f'<h4 style="margin: 0; font-size: {s}px; line-height: {lh}px; font-weight: 600; letter-spacing: -0.01em; overflow-wrap: anywhere;{" color: "+c+";" if c else ""}">{x}</h4>'
def P_(x,c='',lh=24): return f'<p style="margin: 0; line-height: {lh}px;{" color: "+c+";" if c else ""} text-wrap: pretty; overflow-wrap: anywhere">{x}</p>'
def col(*x,g=0,st=''): return f'<div style="display: flex; flex-direction: column; gap: {g}px;{st}">{"".join(x)}</div>'
def line(*x,g=10,st=''): return f'<div style="display: flex; align-items: center; gap: {g}px;{st}">{"".join(x)}</div>'
GROW='<span style="flex: 1; min-width: 0"></span>'
def hr(t,m='0'): return f'<div aria-hidden="true" style="height: 1px; margin: {m}; background: {t["line"]}"></div>'
def code(x,t,c=''): return f'<span style="font-family: {MONO}; font-size: 14px; line-height: 22px;{" color: "+c+";" if c else ""}">{x}</span>'
sw_=lambda on,t,lab_='On': swt(on,t,lab_)
def field(v,t,ph='',st='',icon='',tail='',mono=False,w='100%'):
    c={'focus':t['edge'],'err':t['ink'],'off':t['line']}.get(st,t['rim'])
    return f'<label style="width: {w}; height: 36px; box-sizing: border-box; padding: 0 14px; border-radius: 9999px; box-shadow: inset 0 0 0 {1.5 if st=="err" else 1}px {c}; display: flex; align-items: center; gap: 8px; color: {t["soft"]}">{icon}<input type="text" aria-label="{ph or "Value"}" placeholder="{ph}" value="{v}" style="{RESET} --ph: {t["soft"]}; cursor: text; flex: 1; min-width: 0; padding: 0; outline: none; color: {t["ink"]};{" font-family: "+MONO+"; font-size: 14px;" if mono else ""}">{tail}</label>'
def act(x,t,c=''): return bt(x,'txt',t,36,px=12,w=(f' color: {c};' if c else ''))
def lrow(name,t,right='',sub='',m=None,lead=None,h=56,px=0):
    """a settings line: what it is on the left, one control on the right"""
    ld=(slot(lead) if lead else slot(mark(m,t)) if m is not None else '')
    return f'<div style="min-height: {h}px; padding: 6px {px}px; box-sizing: border-box; display: flex; align-items: center; gap: 12px">{ld}<div style="flex: 1; min-width: 0"><div style="overflow-wrap: anywhere">{name}</div>{f"""<div style="color: {t["soft"]}">{sub}</div>""" if sub else ""}</div>{right}</div>'
def arow(name,t,m='',right='',w=400): return f'<div style="height: 36px; padding: 0 12px; display: flex; align-items: center; gap: 10px">{slot(mark(m,t))}<span style="flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: {600 if m=="you" else w}">{name}</span>{right}</div>'
def rows_(L,t): return hr(t).join(L)
# ---- the message box ----
def model_btn(t,m='Opus',e='High'): return f'<button type="button" aria-label="Model" style="{RESET} height: 36px; padding: 0 8px 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 6px; white-space: nowrap; color: {t["soft"]}">{m}{" "+e if e else ""}{ic("down")}</button>'
def round_(i,t,on=True,label='Send'): return f'<button type="button" aria-label="{label}" style="{RESET} padding: 0; width: 36px; height: 36px; flex: none; border-radius: 9999px; background: {ACT["fill"] if on==True else t["ink"] if on else t["fill"]}; color: {ACT["text"] if on==True else t["base"] if on else t["dis"]}; display: grid; place-items: center">{i}</button>'
def composer_(t,v='',ph='Message 星桥支付',send='',top='',model=True,edge=False,caret=False,m=('Opus','High'),tray='',h=24):
    """tray: what sits on its top edge, an error or a question. top: files on the way in"""
    s={'':round_(ic('up'),t,False),'on':round_(ic('up'),t),'stop':round_(f'<span style="width: 12px; height: 12px; border-radius: 3px; background: {t["base"]}"></span>',t,'stop','Stop'),'busy':round_(m_load(t['ink'],20),t,False,'Sending')}[send]
    tx=f'<div style="min-height: {h}px; line-height: 24px; color: {t["soft"] if not v else t["ink"]}; overflow-wrap: anywhere">{v+(CAR(t,20) if caret else "") if v else (CAR(t,20) if caret else "")+ph}</div>'
    return f'<div style="box-sizing: border-box; border-radius: 26px; overflow: hidden; background: {t["base"]}; color: {t["ink"]}; box-shadow: 0 0 0 1px {t["edge"] if edge else t["rim"]}, 0 4px 20px rgb(0 0 0 / 0.05)">{tray}<div style="padding: {12 if top else 16}px 12px 12px 20px; display: flex; flex-direction: column; gap: 10px">{f"""<div style="margin-left: -8px; display: flex; flex-wrap: wrap; gap: 8px">{top}</div>""" if top else ""}{tx}<div style="display: flex; align-items: center; gap: 4px; margin-left: -10px">{ib("plus","Add files",t,s=36)}{GROW}{model_btn(t,*m) if model else ""}{s}</div></div></div>'
def att(name,t,state=''): # one attached file
    x=m_load(t['ink'],16) if state=='busy' else ic('file')
    return f'<span style="height: 36px; box-sizing: border-box; padding: 0 6px 0 12px; border-radius: 12px; box-shadow: inset 0 0 0 1px {t["rim"]}; display: inline-flex; align-items: center; gap: 8px;">{x}{name}{ib("x","Remove "+name,t,c=t["soft"],s=24)}</span>'
def pic(t,w=56,h=56,k=0,r=12,tail=''):
    """a stand-in picture: a light and two hills"""
    a,b=(t['sel'],t['edge']) if t['k']=='light' else (t['press'],t['edge']);m='#d4d4d4' if t['k']=='light' else '#4c4c4c';f=(k%3)*.12
    return f'<span style="position: relative; width: {w}px; height: {h}px; flex: none; border-radius: {r}px; overflow: hidden; background: {a}; display: block"><svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" style="width: 100%; height: 100%; display: block"><path d="M0 {78-f*60:.0f}Q{28+f*80:.0f} {38+f*50:.0f} 58 72T100 {60+f*40:.0f}V100H0Z" fill="{m}"></path><path d="M0 92Q{52-f*60:.0f} {66+f*30:.0f} 100 88V100H0Z" fill="{b}"></path></svg><span style="position: absolute; left: {58-f*200:.0f}%; top: 18%; width: {max(6,h*.16):.0f}px; height: {max(6,h*.16):.0f}px; border-radius: 9999px; background: {t["base"]}"></span>{tail}</span>'
# ---- panels ----
def panel(title,body,t=L_,w=380,h=0,acts=None,back=False,foot=''): 
    a=ib('x','Close',t,c=t['soft']) if acts is None else acts
    hd=f'<header style="height: 56px; flex: none; box-sizing: border-box; padding: 0 12px 0 {12 if back else 20}px; display: flex; align-items: center; gap: 4px">{ib("back","Back",t) if back else ""}<h3 style="margin: 0; flex: 1; min-width: 0; {T15}; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{title}</h3>{a}</header>'
    return f'<div style="width: 100%; {f"height: {h}px;" if h else ""} box-sizing: border-box; border-radius: 20px; overflow: hidden; background: {t["base"]}; color: {t["ink"]}; box-shadow: 0 0 0 1px {t["line"]}; display: flex; flex-direction: column">{hd}<div style="flex: 1; min-height: 0; padding: 0 8px 16px">{body}</div>{foot}</div>'
def write(name,html): open(f'project/{name}.dc.html','w').write(html)
