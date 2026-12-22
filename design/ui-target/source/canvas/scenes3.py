from scenes2 import *
# ================= phone =================
PH_=844
def tabs(t,on='p',n=3):
    T=[('r','bell','Router','p-router'),('p','message','Projects','p-list'),('s','gear','Settings','p-set')]
    def one(k,i,n,to):
        o=k==on;dot=f'<span style="position: absolute; left: 11px; top: -11px">{num(n,t)}</span>' if k=='r' and not o and n else ''
        return G(f'<button type="button"{" aria-current=~page~" if o else ""} aria-label="{n}" style="{RESET} flex: {1.5 if o else 1}; height: 48px; border-radius: 9999px; display: flex; align-items: center; justify-content: center; gap: 8px; color: {t["ink"]};{" background: "+t["sel"]+";" if o else ""}"><span style="position: relative; display: block">{ic(i,"",18)}{dot}</span>{n if o else ""}</button>'.replace('~','"'),to)
    return f'<nav aria-label="Main" style="flex: none; margin: 0 16px 20px; padding: 4px; border-radius: 9999px; background: {t["base"]}; box-shadow: {t["float"]}; display: flex; gap: 4px">{"".join(one(*x) for x in T)}</nav>'
def phone(t,x,bg='base'): return f'<div style="position: relative; width: 390px; height: 100%; box-sizing: border-box; padding-top: 20px; overflow: hidden; background: {t[bg]}; color: {t["ink"]}; display: flex; flex-direction: column">{x}</div>'
def ptop(t,title,back='',acts=''): return f'<header style="height: 56px; flex: none; box-sizing: border-box; padding: 0 12px 0 {8 if back else 20}px; display: flex; align-items: center; gap: 4px">{G(ib("back","Back",t,s=44),back) if back else ""}<h2 style="margin: 0; flex: 1; min-width: 0; {"font-size: 15px; line-height: 22px; font-weight: 600" if back else TITLE}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{title}</h2>{acts}</header>'
big=lambda b: b.replace('height: 36px; flex: none; padding: 0 12px','height: 48px; flex: none; padding: 0 12px')
def pconv(t,body,c=None,title='星桥支付',pop=''):
    return phone(t,ptop(t,title,'p-list',G(ib('panel','Work',t,s=44),'p-work')+ib('more','More',t,s=44))+f'<div style="flex: 1; min-height: 0; overflow: hidden; padding: 12px 20px 0; display: flex; flex-direction: column; gap: 20px; line-height: 26px">{body}</div><div style="flex: none; position: relative; padding: 12px 12px 24px">{pop}{c if c is not None else comp(t)}</div>')
def pfix(x): # stay on the phone
    for a,b in (('c-think','p-think'),('c-done','p-chat'),('r-doc','p-chat'),('m-model','p-model'),('i-files','p-chat'),('c-steps','p-chat'),('s-codex','p-codex'),('e-quota2','p-err'),('c-askd','p-think'),('c-ask','p-ask'),('d-session','p-chat'),('c-run','p-chat')): x=x.replace(f'data-go="{a}"',f'data-go="{b}"')
    return x
P={}
P['list']=lambda t: pfix(phone(t,ptop(t,'Projects',acts=G(ib('glass','Usage 62%',t,s=44),'p-use')+G(ib('plus','New project manager',t,s=44),'p-new'))+f'<div style="flex: 1; min-height: 0; overflow: hidden; padding: 0 8px">{gh("Pinned",t,"pin",top=0)}{big(G(row("星桥支付",t,"run"),"p-chat"))}{big(G(row("个人博客",t),"p-chat"))}{gh("MacBook Pro",t,"monitor")}{big(row("论文排版模板",t))}{big(G(row("家庭影音库",t,"you"),"p-ask"))}{big(G(row("播客剪辑工具",t,"run"),"p-think"))}{big(G(row("行情抓取",t,"err"),"p-err"))}{gh("Studio Mac",t,"monitor")}{big(G(row("开源压测工具",t,"you"),"p-ask"))}{big(row("数据标注",t))}</div>{tabs(t)}',bg='base'))
P['chat']=lambda t: pfix(pconv(t,say(ME1,t)+P1(RE1)+fchip('限流方案.md',t)+rl('Running tests','12s',t),comp(t,send='stop')))
P['think']=lambda t: pfix(pconv(t,say(ME1,t)+rl('Thinking','',t),comp(t,send='stop')))
P['ask']=lambda t: pfix(pconv(t,say(ME1,t)+P1(WHY),comp(t,ph=OR,tray=askt(t,Q,opts(t)))))
P['err']=lambda t: pfix(pconv(t,half(t),comp(t,m=CX,tray=strip('Codex is out of quota until 15:05',t,act_(t,*UC),nar=True))))
P['unsent']=lambda t: pfix(pconv(t,bub('顺便把测试也补上',t),comp(t,tray=strip('Not sent, MacBook Pro didn’t answer',t,act_(t,'Try again'),nar=True))))
P['offline']=lambda t: pfix(pconv(t,say('压到每秒 5000 次看看',t)+P1('压到 3200 就开始超时，瓶颈在数据库。')+quiet('Worked for 26m',t),endb(t,'Studio Mac is offline, last seen 2h ago'),title='开源压测工具'))
P['router']=lambda t: pfix(phone(t,ptop(t,'Router')+f'<div style="flex: 1; min-height: 0; overflow: hidden; padding: 4px 12px 0; display: flex; flex-direction: column; gap: 20px">{rlist(t)}</div>{tabs(t,"r")}'))
P['clear']=lambda t: pfix(phone(t,ptop(t,'Router')+f'<div style="flex: 1; min-height: 0">{empty(t,"check","All clear")}</div>{tabs(t,"r")}'))
P['none']=lambda t: pfix(phone(t,ptop(t,'Projects',acts=G(ib('plus','New project manager',t,s=44),'p-new'))+f'<div style="flex: 1; min-height: 0; padding: 0 12px; display: flex; flex-direction: column; justify-content: center">{comp(t,ph="What do you want done?",h=48)}<div style="margin-top: 8px; padding: 0 6px; display: flex; flex-wrap: wrap; gap: 4px">{qpick("monitor","MacBook Pro",t)}{qpick("folder","Choose folder",t)}</div></div>{tabs(t,n=0)}'))
P['load']=lambda t: pfix(phone(t,ptop(t,'Projects')+f'<div style="flex: 1; min-height: 0; display: grid; place-items: center">{m_load(t["ink"],28)}</div>{tabs(t,n=0)}'))
P['fail']=lambda t: pfix(phone(t,ptop(t,'Projects')+f'<div style="flex: 1; min-height: 0">{empty(t,"","Can’t load your projects",G(bt("Try again","sec",t),"p-list"),"ink")}</div>{tabs(t,n=0)}'))
P['nologin']=lambda t: phone(t,f'<div style="flex: 1; min-height: 0">{empty(t,"qr","Open Bellwood on your computer and scan the code in Security",c="ink")}</div>')
def sheet(t,x,pad='0'): return f'<div style="position: absolute; inset: 0; background: {t["scrim"]}; display: flex; flex-direction: column; justify-content: flex-end"><div style="padding: {pad}; border-radius: 28px 28px 0 0; overflow: hidden; background: {t["base"]}">{x}</div></div>'
plist=lambda t: gh("Pinned",t,"pin",top=0)+big(row("星桥支付",t,"run"))+big(row("个人博客",t))+gh("MacBook Pro",t,"monitor")+big(row("论文排版模板",t))+big(row("家庭影音库",t,"you"))
P['new']=lambda t: pfix(phone(t,ptop(t,'Projects')+f'<div style="flex: 1; padding: 0 8px">{plist(t)}</div>{sheet(t,glab(ck(newbody(t,"New project manager",[("Name","星桥支付",""),("Memory",MEM,"")],cps(t,folder="pay-gateway"),"on",caret=1,full=True),"Close","p-list"),"Create","p-chat"))}'))
P['use']=lambda t: pfix(phone(t,ptop(t,'Projects')+f'<div style="flex: 1; padding: 0 8px">{plist(t)}</div>{sheet(t,whead("Usage",t,G(ib("x","Close",t,c=t["soft"],s=44),"p-list"))+f"""<div style="padding: 0 24px 32px; display: flex; flex-direction: column; gap: 20px">{ubody(t)}</div>""")}'))
def pmodel(t):
    m=modelpop(t,st='off',w=350).replace('border-radius: 24px;','border-radius: 0;').replace('box-shadow: '+t['float']+';','').replace('width: 350px;','width: 100%;')
    m=glab(glab(m,'Cancel','p-chat'),'Save','p-chat')
    return pfix(pconv(t,last(t)).replace('</div></div>'*0,'')[:-6]+sheet(t,m,'12px 4px 20px')+'</div>')
P['model']=pmodel

psub=lambda t,title,body: phone(t,ptop(t,title,'p-set')+f'<div style="flex: 1; min-height: 0; overflow: hidden; padding: 0 20px">{body}</div>')
P['notify']=lambda t: psub(t,'Notifications',rows_([lrow('Notify me when it’s my turn',t,swt(True,t,'Notify me when it’s my turn'),h=56),lrow('When a Worker finishes',t,swt(False,t,'When a Worker finishes'),h=56)],t))
P['notifyx']=lambda t: psub(t,'Notifications',f'<div style="height: 100%">{empty(t,"bell","Notifications are off in iOS Settings",bt("Open Settings","sec",t))}</div>')
P['scale']=lambda t: psub(t,'Interface scale',rows_([lrow(a,t,ic('check') if a=='Default' else '',h=56) for a in('Compact','Default','Large','XL')],t))
P['computers']=lambda t: psub(t,'Computers',gh('Your computers',t,top=0,px=0)+rows_([lrow(a,t,line(soft(b,t),ib('more','More for '+a,t,c=t['soft'],st=' margin-right: -8px;'),g=6),h=56) for a,b in(('MacBook Pro',''),('Studio Mac',''),('Tokyo Mini','Offline'))],t))
P['work']=lambda t: pfix(phone(t,ptop(t,'Work','p-chat')+f'<div style="flex: 1; min-height: 0; overflow: hidden; padding: 0 8px">{gh("Needs you",t,top=0)}{big(row("上游失败缓存设多久",t,"you"))}{gh("In progress",t)}{big(row("按厂商拆分额度窗口",t,"run",right=soft("2/5",t)))}{big(row("修复回调重复扣款",t,"run"))}{big(row("排查探活超时",t,"err"))}{gh("Done",t)}{big(row("Webhook 验签加固",t))}{big(row("重试风暴复盘",t))}</div>'))
