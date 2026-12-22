from kit import *
H_=json.load(open('hk.json')) if __import__('os').path.exists('hk.json') else {}
STG=lambda t: '#ececec' if t['k']=='light' else '#0c0c0c'
def board(title,name,secs,t=L_,css='',w=1280):
    h=H_.get(name,3000)
    return page(title,f'<main style="width: {w}px; height: {h}px; box-sizing: border-box; padding: 64px 60px; display: flex; flex-direction: column; gap: 72px; background: {t["base"]}; color: {t["ink"]}; font-family: {FONT}; font-size: 15px; line-height: 22px"><h1 style="margin: 0; font-size: 36px; line-height: 44px; font-weight: 600; letter-spacing: -0.02em">{title}</h1>{"".join(secs)}</main>',w,h,css)
def sec(title,body,note=''): return f'<section style="display: flex; flex-direction: column; gap: 24px"><h2 style="margin: 0; font-size: 24px; line-height: 32px; font-weight: 600; letter-spacing: -0.01em">{title}</h2>{body}</section>'
def stage(cells,t=L_,cols=2,pad=40,gap='40px 40px',al='start'): return f'<div style="padding: {pad}px 20px; border-radius: 28px; background: {STG(t)}; color: {t["ink"]}; display: grid; grid-template-columns: repeat({cols}, 580px); justify-content: center; gap: {gap}; align-items: {al}">{"".join(cells)}</div>'
def cell(x,lab,t=L_,g=16): return f'<div style="display: flex; flex-direction: column; gap: {g}px; min-width: 0">{x}<span style="padding: 0 24px; font-weight: 500">{lab}</span></div>'
W=560
def cps(t,comp='MacBook Pro',folder='',model=('Opus','High'),op='',lock=False):
    o=lambda k:'off' if lock else 'open' if op==k else ''
    return [chip(comp,t,'monitor',o('c')),chip(folder or 'Choose folder',t,'folder',o('f')),chip(' '.join(x for x in model if x),t,'',o('m'))]
MEM='用中文回复，代码注释用英文。<br>改接口前先问我。'
def pm(t,name='',mem='',st='off',**k):
    ck={a:k.pop(a) for a in('comp','folder','model','op') if a in k}
    return newdlg(t,'New project manager',[('Name',name,''),('Memory',mem,'')],cps(t,lock=st=='busy',**ck),st,w=W,**k)
def under(d,pop,left,t): return f'<div style="position: relative">{d}<div style="position: absolute; left: {left}px; top: calc(100% - 12px); z-index: 2">{pop}</div></div>'
def tr(t,name='',txt='',chips=('Daily at','09:00'),st='off',**k): return newdlg(t,'New trigger',[('Name',name,''),('Task',txt,'')],[chip(x,t) for x in chips],st,w=W,**k)
def role(t,name='',sm='',txt='',st='off',**k): return newdlg(t,'New role',[('Name',name,''),('Use when',sm,''),('Memory',txt,'')],[],st,w=W,**k)
