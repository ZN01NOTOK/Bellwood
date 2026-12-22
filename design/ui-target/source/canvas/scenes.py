# ==== every situation, built once from kit parts. f(t) -> html ====
from parts2 import *
from bwin import h_,IF,FOR
G=lambda b,to: b.replace('<button type="button"',f'<button type="button" data-go="{to}"',1)
CC='width: 100%; max-width: 680px; flex: none; margin-left: auto; margin-right: auto; box-sizing: border-box'
rt=lambda x: f'<div style="display: flex; justify-content: flex-end">{x}</div>'
def say(x,t): return f'<div style="display: flex; flex-direction: column">{me(x,t)}</div>'
def P1(x): return f'<p style="margin: 0; line-height: 26px; text-wrap: pretty">{x}</p>'
def quiet(x,t,to='',k='right'): 
    b=f'<button type="button" class="qt" style="{RESET} align-self: flex-start; height: 32px; margin: -3px 0 -3px -10px; padding: 0 8px 0 10px; border-radius: 9999px; display: flex; align-items: center; gap: 4px; color: {t["soft"]}">{x}{ic(k)}</button>'
    return G(b,to) if to else b
def rl(x,s,t): return f'<div style="display: flex; align-items: center; gap: 10px; color: {t["soft"]}">{m_run(t["ink"],16)}<span>{x}</span>{f"""<span style="font-variant-numeric: tabular-nums">{s}</span>""" if s else ""}</div>'
def fchip(x,t,to='r-doc'): return G(filec(x,t),to)
def comp(t,**k):
    c=composer_(t,**k)
    c=c.replace('<button type="button" aria-label="Model"','<button type="button" data-go="m-model" aria-label="Model"').replace('<button type="button" aria-label="Stop"','<button type="button" data-go="c-done" aria-label="Stop"').replace('<button type="button" aria-label="Send"','<button type="button" data-go="c-think" aria-label="Send"')
    return c.replace('<button type="button" aria-label="Add files"','<button type="button" data-go="i-files" aria-label="Add files"')
def head_(t,title='星桥支付',acts=True,on='',lead=''):
    A=[('message','Side chat','c-side'),('terminal','Terminal','r-term'),('folder','Files','r-files'),('panel','Work','r-work')]
    a=''.join(G(ib(i,n,t),to) for i,n,to in A) if acts else ''
    return bar(lead+title,a,t).replace('font-weight: 600; white-space',('display: flex; align-items: center; gap: 10px; ' if lead else '')+'font-weight: 600; white-space')
def chat(t,body,c=None,title='星桥支付',pre=True,pop='',acts=True,mid=False,lead='',over=''):
    p=IF('v.full',say('把失败结果的缓存改成 60 秒',t)+P1('改好了，顺手补了一个测试。')+quiet('Worked for 3m',t)) if pre else ''
    inner=f'<div style="{CC}; display: flex; flex-direction: column; gap: 20px; line-height: 26px;{" flex: 1 0 auto; justify-content: center;" if mid else " margin-bottom: auto;"}">{p}{body}</div>'
    ft=f'<div style="flex: none; padding: 16px 24px 20px"><div style="{CC}; position: relative">{pop}{c if c is not None else comp(t)}</div></div>' if c!='' else ''
    return f'<section aria-label="Conversation" style="position: relative; flex: 1; min-width: 0; height: 100%; display: flex; flex-direction: column">{head_(t,title,acts,lead=lead)}{over}<div style="flex: 1; min-height: 0; overflow: hidden; padding: 12px 24px 0; display: flex; flex-direction: column-reverse">{inner}</div>{ft}</section>'
ME1='先把限流和重复扣款修掉';RE1='已建好 3 张互不冲突的任务图，正在并行推进。限流方案写好了，可以先看。'
half=lambda t,x='Stopped after 12m': say('修一下重复扣款',t)+P1('已经加好幂等键，正在补测试。')+quiet(x,t,'c-steps')
CX=('GPT-6.1-Sol','High')                                   # the model while Codex is the one that stopped
Q='上游失败结果缓存多久？';WHY='失败结果现在缓存 10 分钟，抖动以后会长时间挡住重试。'
def opts(t,to='c-askd'): return G(opt_('A','缩短到 60 秒',t),to)+G(opt_('B','保持 10 分钟',t),to)
OR='Or type an answer'
def bub(x,t): return f'<div style="display: flex; flex-direction: column"><div style="align-self: flex-end; max-width: 78%; padding: 9px 16px; border-radius: 20px; box-shadow: inset 0 0 0 1px {t["rim"]}; color: {t["soft"]}; overflow-wrap: anywhere">{x}</div></div>'   # not there yet
TODO=[('复现重复扣款',1),('加上幂等键',1),('补 3 个测试',0),('跑一遍支付模块的全部测试',0)]
def todo(t,L=TODO): return '<div style="display: flex; flex-direction: column">'+''.join(f'<div style="min-height: 28px; display: flex; align-items: center; gap: 10px; line-height: 24px; color: {t["soft"] if d else t["ink"]}">{m_on(t) if d else m_off(t)}<span>{x}</span></div>' for x,d in L)+'</div>'
def steps(L,t): return f'<div style="margin-top: -10px; padding-left: 7px"><div style="padding-left: 18px; border-left: 1.5px solid {t["line"]}; display: flex; flex-direction: column; gap: 4px; color: {t["soft"]}">{"".join(f"<span>{x}</span>" for x in L)}</div></div>'
def cb(t): return f'<div style="border-radius: 18px; box-shadow: inset 0 0 0 1px {t["line"]}; overflow: hidden"><div style="height: 44px; padding: 0 8px 0 18px; display: flex; align-items: center">{soft("retry.ts",t)}{GROW}{ib("copy","Copy",t,c=t["soft"])}</div><div style="padding: 0 18px 16px; font-family: {MONO}; font-size: 14px; line-height: 24px; white-space: pre-wrap">const key = refund.id\nif (await seen(key)) return\nawait settle(refund)</div></div>'
def tbl(t): return '<table style="width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums">'+''.join('<tr>'+''.join(f'<{"th" if i==0 else "td"} style="padding: 9px 0; text-align: {"left" if j==0 else "right"}; font-weight: 400; color: {t["soft"] if i==0 else t["ink"]}; border-bottom: {1 if i<2 else 0}px solid {t["line"]}">{c}</{"th" if i==0 else "td"}>' for j,c in enumerate(r))+'</tr>' for i,r in enumerate([('场景','改前','改后'),('同一笔回调两次','扣 2 次','扣 1 次'),('网关超时后重试','扣 2 次','扣 1 次')]))+'</table>'
def ev(m,n,r,t,to='r-run'): return G(row(n,t,m,right=soft(r,t,'font-variant-numeric: tabular-nums'),w=400),to)
sysl=lambda i,a,b,t: f'<div style="display: flex; align-items: center; gap: 10px">{ic(i,t["soft"])}<span>{a}</span>{soft(b,t)}</div>'
cmd=lambda t,x='codex login': f'<div style="height: 48px; padding: 0 8px 0 18px; border-radius: 16px; box-shadow: inset 0 0 0 1px {t["line"]}; display: flex; align-items: center">{code(x,t)}{GROW}{ib("copy","Copy",t,c=t["soft"])}</div>'
def pair(t,a,b,ta='c-think',tb='c-think',k='pri'): return G(bt(a,'sec',t,32),ta)+G(bt(b,k,t,32),tb)
def mid_(c,under=''): return f'<div style="flex: 1; min-width: 0; height: 100%; box-sizing: border-box; padding: 0 24px 56px; display: flex; flex-direction: column; justify-content: center"><div style="{CC}">{c}{under}</div></div>'
qpick=lambda i,x,t,to='': (lambda b: G(b,to) if to else b)(f'<button type="button" class="qt" style="{RESET} height: 36px; padding: 0 8px 0 10px; border-radius: 9999px; display: flex; align-items: center; gap: 8px; white-space: nowrap; color: {t["soft"]}">{ic(i)}{x}{ic("down")}</button>')
gone=lambda t,x='14:02': soft(x,t,'font-variant-numeric: tabular-nums')
M={}
M['fresh']=lambda t: f'<section aria-label="Conversation" style="flex: 1; min-width: 0; height: 100%; display: flex; flex-direction: column">{head_(t)}<div style="flex: 1; min-height: 0">{mid_(comp(t,ph="What should 星桥支付 work on first?",caret=True,edge=True,h=48))}</div></section>'
M['nopm']=lambda t: mid_(comp(t,ph='What do you want done?',caret=True,edge=True,h=48),f'<div style="margin-top: 8px; padding: 0 10px; display: flex; flex-wrap: wrap; gap: 4px">{qpick("monitor","MacBook Pro",t)}{qpick("folder","Choose folder",t)}</div>')
M['think']=lambda t: chat(t,say(ME1,t)+rl('Thinking','',t),comp(t,send='stop'))
M['run']=lambda t: chat(t,say(ME1,t)+P1(RE1)+fchip('限流方案.md',t)+G(rl('Running tests','12s',t).replace('<div ','<button type="button" class="qt" ',1).replace('style="display',f'style="{RESET} align-self: flex-start; height: 32px; margin: -3px 0 -3px -10px; padding: 0 12px 0 10px; border-radius: 9999px; display',1)[:-6]+'</button>','c-steps'),comp(t,send='stop'))
M['steps']=lambda t: chat(t,say(ME1,t)+quiet(f'<span style="margin-right: 6px; display: flex; align-items: center; gap: 10px">{m_run(t["ink"],16)}Running tests<span>12s</span></span>',t,'c-run','up_')+steps(['Read retry.ts','Edited retry.ts','Ran 3 tests',code('pnpm test:related',t,t['soft'])],t),comp(t,send='stop'))
M['todo']=lambda t: chat(t,say('修一下重复扣款',t)+todo(t)+rl('Running tests','12s',t),comp(t,send='stop'))
M['done']=lambda t: chat(t,say('修一下重复扣款',t)+P1('重复扣款修好了，补了 3 个测试，全部通过。')+fchip('限流方案.md',t)+quiet('Worked for 12m',t,'c-steps'))
M['ask']=lambda t: chat(t,say(ME1,t)+P1(WHY),comp(t,ph=OR,tray=askt(t,Q,opts(t))))
M['ask2']=lambda t: chat(t,say(ME1,t)+P1('有两处要你定一下。'),comp(t,ph=OR,tray=askt(t,Q,opts(t)).replace('<button type="button" aria-label="Not now"',f'<span style="display: flex; align-items: center; color: {t["soft"]}; font-variant-numeric: tabular-nums">{ib("left","Previous question",t,c=t["dis"])}1 / 2{ib("right","Next question",t,c=t["soft"])}</span><button type="button" aria-label="Not now"',1)))
M['askr']=lambda t: chat(t,say(ME1,t)+P1(WHY),comp(t,v='先按 60 秒上线，观察一周再说。',send='on',edge=True,caret=True,tray=askt(t,Q,opts(t))))
M['askd']=lambda t: chat(t,say(ME1,t)+P1(WHY)+say('缩短到 60 秒',t)+rl('Thinking','',t),comp(t,send='stop'))
M['askp']=lambda t: chat(t,P1('新的退款页做好了，改动都在这三张图里。')+f'<div style="display: flex; gap: 8px">{pic(t,150,96,1,14)}{pic(t,150,96,3,14)}{pic(t,150,96,5,14)}</div>',comp(t,ph=OR,tray=askt(t,'可以上线吗？',G(opt_('A','上线',t),'c-think')+G(opt_('B','先不上',t),'c-think'))))
M['perm']=lambda t: chat(t,say('点一遍退款流程，看看有没有问题',t)+P1('好，我打开 Safari 走一遍。'),comp(t,tray=strip('Let it control Safari for this run?',t,pair(t,'Deny','Allow'),close=False)))
M['sbox']=lambda t: chat(t,say('把打包脚本跑一遍',t)+P1('打包要写到项目外面的文件夹：')+cmd(t,'pnpm build --out ~/Desktop/dist'),comp(t,tray=strip('Run this without the sandbox?',t,pair(t,'Deny','Allow'),close=False)))
M['step']=lambda t: chat(t,say('修一下重复扣款',t)+P1('先在 Studio Mac 上登录 Codex：')+cmd(t),comp(t,tray=strip('Tell me when you’re signed in',t,G(bt('Done','sec',t,32),'c-think'),close=False)))
M['rich']=lambda t: chat(t,say('改了什么，写清楚一点',t)+P1('同一个退款单号只入账一次：')+cb(t)+tbl(t)+f'<div style="display: flex; gap: 10px">{G(filec("限流方案.md",t).replace("min-width: 260px","min-width: 0"),"r-doc")}{G(filec("对账结果.csv",t).replace("min-width: 260px","min-width: 0"),"r-doc")}</div><button type="button" data-go="d-image" aria-label="退款页.png" style="{RESET} padding: 0; border-radius: 16px; align-self: flex-start">{pic(t,200,128,1,16)}</button>',pre=False)
M['events']=lambda t: chat(t,say(ME1,t)+f'<div style="margin: -6px -12px; display: flex; flex-direction: column">{ev("on","修复回调重复扣款","14:20",t,"r-done")}{ev("run","按厂商拆分额度窗口","12m",t)}{ev("wait","补故障切换测试","Next",t)}{ev("err","排查探活超时","13:59",t,"e-worker")}</div>'+quiet(f'<span style="margin-right: 4px; display: flex; align-items: center; gap: 10px">{ic("useredit")}Memory updated</span>',t,'r-mem'),comp(t,send='stop'))
def chart(t):
    """one line, one axis: what was sent against what got done"""
    X=[1000,2000,3000,4000,5000];Y=[1000,2000,2990,3200,3180];gx=lambda v:(v-1000)/4000*100;gy=lambda v:100-v/4000*100
    d='M'+'L'.join(f'{gx(a):.1f} {gy(b):.1f}' for a,b in zip(X,Y))
    lb=lambda v,st: f'<span style="position: absolute; {st}; color: {t["soft"]}; font-variant-numeric: tabular-nums; white-space: nowrap">{v}</span>'
    ln=''.join(f'<path d="M0 {y}H100" stroke="{t["line"]}" stroke-width="1" vector-effect="non-scaling-stroke"></path>' for y in(0,50,100))
    return card(t,f'<div style="height: 48px; padding: 0 8px 0 20px; display: flex; align-items: center"><span style="flex: 1">每秒发出多少，做完多少</span>{ib("code","View source",t,c=t["soft"])}{ib("expand","Zoom in",t,c=t["soft"])}</div><div role="img" aria-label="发到 3000 都能做完，之后停在 3200" style="position: relative; height: 150px; margin: 14px 44px 44px 72px"><svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" style="position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; display: block">{ln}<path d="{d}" fill="none" stroke="{t["ink"]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"></path></svg><span style="position: absolute; left: calc({gx(4000)}% - 6px); top: calc({gy(3200):.1f}% - 6px); width: 8px; height: 8px; border-radius: 9999px; background: {t["ink"]}; border: 2px solid {t["base"]}"></span><span style="position: absolute; left: {gx(4000)}%; top: calc({gy(3200):.1f}% + 10px); transform: translateX(-50%); font-variant-numeric: tabular-nums">3200</span>{"".join(lb(v,f"right: calc(100% + 16px); top: calc({gy(v)}% - 11px)") for v in(0,2000,4000))}{"".join(lb(v,f"left: {gx(v)}%; top: calc(100% + 10px); transform: translateX(-50%)") for v in X)}</div>',20)
M['chart']=lambda t: chat(t,say('压到每秒 5000 次看看',t)+P1('发到 3000 都能做完，再往上就停在 3200，瓶颈在数据库。')+chart(t)+quiet('Worked for 26m',t),pre=False)
M['chartx']=lambda t: chat(t,say('压到每秒 5000 次看看',t)+P1('发到 3000 都能做完，再往上就停在 3200，瓶颈在数据库。')+card(t,f'<div style="min-height: 56px; box-sizing: border-box; padding: 10px 10px 10px 20px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">Couldn’t draw this chart</span>{bt("View source","sec",t,32)}</div>',20)+quiet('Worked for 26m',t),pre=False)
M['graph']=lambda t: chat(t,say(ME1,t)+P1('限流拆成了 5 步，其中缓存时长要你定一下。')+G(f'<button type="button" class="card" style="{RESET} width: 100%; padding: 14px 20px 12px; border-radius: 20px; box-shadow: inset 0 0 0 1px {t["rim"]}; display: flex; flex-direction: column; gap: 6px"><span style="width: 100%; display: flex; align-items: center; gap: 10px">{m_run(t["ink"],16)}<span style="flex: 1">按厂商拆分额度窗口</span>{soft("2/5",t,"font-variant-numeric: tabular-nums")}</span><span style="padding-left: 26px; display: block">{graph(dict(a="on",b="on",c="you",d="run",e="off"),t,420)}</span></button>','r-graph'),comp(t,send='stop'))
M['hover']=lambda t: chat(t,f'<div style="display: flex; justify-content: flex-end; align-items: center; gap: 4px">{ib("copy","Copy",t,c=t["soft"])}{me("修一下重复扣款",t)}</div>'+f'<div>{P1("重复扣款修好了，补了 3 个测试，全部通过。")}<div style="margin: 4px 0 0 -8px; display: flex; align-items: center">{ib("copy","Copy",t,c=t["soft"])}{ib("refresh","Try again",t,c=t["soft"])}</div></div>'+quiet('Worked for 12m',t,'c-steps'))
M['load']=lambda t: chat(t,f'<div style="display: grid; place-items: center">{m_load(t["ink"],28)}</div>',pre=False,mid=True)
def rcard(t,who,tm,q,ops): return f'<div style="display: flex; flex-direction: column; gap: 8px">{G(quiet(who,t).replace("align-self: flex-start;","align-self: flex-start; margin-left: 2px;"),"c-ask")}{card(t,askt(t,q,ops,close=False,line=False).replace("padding: 12px 8px 8px","padding: 12px 8px"))}</div>'
QR='失败结果缓存多久？现在是 10 分钟，抖动以后会长时间挡住重试。'
def rlist(t): return rcard(t,'星桥支付','14:02',QR,opts(t))+rcard(t,'家庭影音库','13:40','没有定位的照片放哪里？大部分是微信里存下来的。',G(opt_('A','单独放一个文件夹',t),'c-think')+G(opt_('B','按拍摄日期放',t),'c-think'))
rhead=lambda h,t: h.replace('Router</h2></header>','Router</h2>'+G(ib('plug','Router capabilities',t),'m-rcap')+'</header>',1)
M['router']=lambda t: rhead(chat(t,rlist(t),comp(t,ph='Tell Router'),title='Router',pre=False,acts=False),t)
M['clear']=lambda t: rhead(chat(t,empty(t,'check','All clear'),comp(t,ph='Tell Router'),title='Router',pre=False,acts=False,mid=True),t)
def rcap(t):
    L=''.join(f'<div style="height: 44px; padding: 0 16px; display: flex; align-items: center; gap: 12px"><span style="flex: 1">{n}</span>{swt(on,t,n)}</div>' for n,on in(('playwright',True),('github',True),('figma',False),('release-notes',True)))
    return f'<div style="position: absolute; right: 12px; top: 52px; z-index: 6; width: 280px; box-sizing: border-box; padding: 6px 0 8px; border-radius: 24px; background: {t["base"]}; box-shadow: {t["float"]}; line-height: 22px"><div style="height: 44px; padding: 4px 16px 0; display: flex; align-items: center; {TITLE}">Capabilities</div>{L}</div>'
M['rcap']=lambda t: rhead(chat(t,rlist(t),comp(t,ph='Tell Router'),title='Router',pre=False,acts=False,over=rcap(t)),t)
# ---- when something goes wrong: one sentence on the edge of the message box ----
def act_(t,x,to='c-think'): return G(bt(x,'sec',t,32),to)
def E(x,a='',to='c-think',m=CX,**k): return lambda t: chat(t,half(t),comp(t,m=m,tray=strip(x,t,act_(t,a,to) if a else '',**k)))
UC=('Use Claude Code','c-think')
M['quota']=E('Codex is out of quota until 15:05',*UC)
M['auth']=E('Codex is signed out on MacBook Pro','Sign in','s-codex')
M['missing']=E('Codex isn’t installed on MacBook Pro','Install','s-providers')
M['start']=E('Codex couldn’t start','Try again')
M['busy']=E('Codex is overloaded right now','Try again')
M['net']=E('MacBook Pro has no internet','Try again')
M['long']=E('This chat is too long for Codex','New session','d-session')
M['blocked']=E('Codex turned this account away','Switch account','s-codex')
M['retry']=lambda t: chat(t,say('修一下重复扣款',t)+P1('已经加好幂等键，正在补测试。')+f'<div style="display: flex; align-items: center; gap: 10px; color: {t["soft"]}">{m_wait(t["ink"],16)}<span style="font-variant-numeric: tabular-nums">Reconnecting in 8s</span></div>',comp(t,send='stop',m=CX))
def rawl(x,t): return f'<div style="margin-top: -8px; padding: 0 0 0 26px; display: flex; align-items: center; gap: 4px; color: {t["soft"]}"><span style="min-width: 0; font-family: {MONO}; font-size: 14px; line-height: 22px; overflow-wrap: anywhere">{x}</span>{ib("copy","Copy",t,c=t["soft"])}</div>'
M['unknown']=lambda t: chat(t,say('修一下重复扣款',t)+P1('已经加好幂等键，正在补测试。')+quiet('Stopped after 12m',t,'c-steps','up_')+steps(['Read retry.ts','Edited retry.ts'],t)+rawl('TypeError: Cannot read properties of undefined (reading ‘id’)',t),comp(t,m=CX,tray=strip('Codex stopped unexpectedly',t,act_(t,'Continue'))))
M['unsent']=lambda t: chat(t,bub('顺便把测试也补上',t),comp(t,tray=strip('Not sent, MacBook Pro didn’t answer',t,act_(t,'Try again'))))
M['gone']=lambda t: chat(t,bub('按这份改',t),comp(t,tray=strip('Not sent, 退款规则.md was moved or deleted',t,act_(t,'Choose again','i-files'))))
M['askx']=lambda t: chat(t,say(ME1,t)+P1(WHY)+bub('缩短到 60 秒',t),comp(t,tray=strip('Not sent, MacBook Pro didn’t answer',t,act_(t,'Try again'))))
top=lambda x: f'<div style="position: absolute; left: 0; right: 0; top: 6px; z-index: 4; display: flex; justify-content: center">{x}</div>'
base_=lambda t,over: chat(t,say(ME1,t)+P1(RE1)+fchip('限流方案.md',t),over=over)
M['toast']=lambda t: base_(t,top(toast('Couldn’t pin 星桥支付',t,act_(t,'Try again','c-run'))))
M['okay']=lambda t: base_(t,top(toast('Link copied',t,close=False)))
M['recon']=lambda t: base_(t,top(toast(f'<span style="display: flex; align-items: center; gap: 10px">{m_load(t["ink"],20)}Reconnecting</span>',t,close=False)))
M['older']=lambda t: chat(t,f'<div style="display: flex; align-items: center; justify-content: center; gap: 8px"><span>Couldn’t load earlier messages</span>{act_(t,"Try again","c-done")}</div>'+last(t),pre=False)
M['offline']=lambda t: chat(t,say('压到每秒 5000 次看看',t)+P1('压到 3200 就开始超时，瓶颈在数据库。')+quiet('Worked for 26m',t),endb(t,'Studio Mac is offline, last seen 2h ago'),title='开源压测工具',pre=False)
full=lambda x: f'<div style="flex: 1; min-width: 0; height: 100%">{x}</div>'
M['daemon']=lambda t: full(empty(t,'','Can’t reach Bellwood on this Mac',G(bt('Try again','sec',t),'c-run'),'ink'))
M['nologin']=lambda t: full(empty(t,'','Open Bellwood on your computer and scan the code in Security',c='ink'))
# ---- typing ----
LONG='先看退款页，再看对账页。金额要右对齐，失败原因写全，不要省略号。'
last=lambda t: say('修一下重复扣款',t)+P1('重复扣款修好了，补了 3 个测试，全部通过。')+quiet('Worked for 12m',t,'c-steps')
I=lambda c: (lambda t: chat(t,last(t),c(t)))
def lst(L,on,t): return f'<div role="listbox" style="position: absolute; left: 0; right: 0; bottom: calc(100% + 8px); z-index: 3; box-sizing: border-box; padding: 8px 0; border-radius: 20px; background: {t["base"]}; box-shadow: {t["float"]}">'+''.join(f'<div role="option" aria-selected="{"true" if i==on else "false"}" style="height: 40px; padding: 0 20px; display: flex; align-items: center; gap: 12px;{" background: "+t["hover"]+";" if i==on else ""}">{x}</div>' for i,x in enumerate(L))+'</div>'
M['i0']=I(lambda t: comp(t));M['i1']=I(lambda t: comp(t,v=LONG,send='on',edge=True,caret=True))
M['i2']=lambda t: chat(t,say('修一下重复扣款',t)+rl('Running tests','12s',t),comp(t,v='顺便把测试也补上',send='on',edge=True,caret=True))
M['i3']=I(lambda t: comp(t,v='按这份改',send='on',edge=True,top=pic(t,36,36,2,12)+pic(t,36,36,4,12)+att('退款规则.md',t)))
M['i4']=I(lambda t: comp(t,v='按这份改',top=att('录屏.mov',t,'busy')))
M['i5']=I(lambda t: comp(t,v='按这份改',send='on',tray=strip('Couldn’t upload 录屏.mov',t,act_(t,'Try again','i-files'))))
M['i6']=I(lambda t: comp(t,v='下面是昨天全部的回调日志，帮我找出失败的那几条…',edge=True,tray=strip('This message is too long',t,act_(t,'Attach as a file','i-files'))))
M['i7']=lambda t: chat(t,last(t),comp(t,v='/',caret=True,edge=True),pop=lst(['/hub:worker','/review','/release-notes','/changelog'],0,t))
M['i8']=lambda t: chat(t,last(t),comp(t,v='看一下 @lim',caret=True,edge=True,send='on'),pop=lst([ic('file')+x for x in('docs/限流方案.md','src/gateway/limiter.ts','src/gateway/limiter.test.ts')],1,t))
M['i7n']=lambda t: chat(t,last(t),comp(t,v='/deploy',caret=True,edge=True,send='on'),pop=lst([soft('No matches',t)],-1,t))
M['i2q']=lambda t: chat(t,say('修一下重复扣款',t)+rl('Running tests','12s',t)+bub('顺便把测试也补上',t),comp(t,send='stop'))
M['i9']=I(lambda t: f'<div style="height: 110px; box-sizing: border-box; border-radius: 26px; border: 1.5px dashed {t["ink"]}; display: grid; place-items: center">Drop to add files</div>')
# ---- model picker over the composer ----
def mpop(t,**k): return f'<div style="position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 6">{modelpop(t,**k)}</div>'
CL=(('Fable',0),('Opus',1),('Sonnet',0),('Haiku',0),('Custom…',0));C2=(('Fable',0),('Opus',0),('Sonnet',1),('Haiku',0),('Custom…',0));CU=(('Fable',0),('Opus',0),('Sonnet',0),('Haiku',0),('Custom…',1))
def inj(p,x): i=p.index('<div aria-hidden="true" style="height: 1px; margin: 8px 16px');return p[:i]+x+p[i:]
def provs(t,cur='Claude Code',out=False):
    p=modelpop(t,st='off');a=p.index('<button type="button" role="menuitem"');b=p.index('<div style="margin: 8px 16px 0; display: grid')
    L=[mrow('Claude Code',t,cur=='Claude Code',hov=out),mrow('Codex',t,cur=='Codex',right='Until 15:05' if out else '',off=out),mrow('Antigravity',t,hov=not out),G(mrow('Kimi Code',t,right='Not signed in'),'m-signin'),hl_(t,'8px 16px'),G(mrow('Manage providers',t),'s-providers')]
    return (p[:a]+''.join(L)+p[b:]).replace('aria-haspopup="menu"','aria-haspopup="menu" aria-expanded="true"').replace('>Claude Code<span','>'+cur+'<span',1)
M['quota2']=lambda t: chat(t,half(t),comp(t,m=CX,tray=strip('Codex is out of quota until 15:05',t,act_(t,*UC))),pop=mw(provs(t,'Codex',True)))
fl_=lambda v,s,e,t: f'<div style="padding: 4px 16px 8px">{field(v,t,"Model name",s)}{fmsg(e,t) if e else ""}</div>'
nt=lambda x,a,t,m='': f'<div style="min-height: 44px; padding: 0 16px; display: flex; align-items: center; gap: 10px">{m}<span style="flex: 1">{x}</span>{a}</div>'
def mw(x): return f'<div style="position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 6">{x}</div>'
def glab(h,x,to):
    """the button that says x goes there"""
    i=h.rindex(f'>{x}</button>');k=h.rindex('<button type="button"',0,i)+len('<button type="button"');return h[:k]+f' data-go="{to}"'+h[k:]
def cancel(p): return G(glab(glab(p,'Cancel','c-done'),'Save','c-done'),'m-provs')
M['mm']=lambda t: chat(t,last(t),pop=mw(cancel(modelpop(t,st='off',models=CL))))
M['mm2']=lambda t: chat(t,last(t),pop=mw(cancel(modelpop(t,models=C2,k=5,lab='Max'))))
M['mp']=lambda t: chat(t,last(t),pop=mw(provs(t)))
M['mc']=lambda t: chat(t,last(t),pop=mw(cancel(inj(modelpop(t,models=CU),fl_('claude-opus-5-5','focus','',t)))))
M['mx']=lambda t: chat(t,last(t),pop=mw(cancel(inj(modelpop(t,st='off',models=CU),fl_('claude opus','err','A model name has no spaces',t)))))
M['ms']=lambda t: chat(t,last(t),pop=mw(cancel(modelpop(t,st='off',prov='Kimi Code',models=(('Kimi K3',1),),n=3,k=0,lab='Default',note=nt('Not signed in',G(bt('Sign in','sec',t),'s-codex'),t)))))
M['mn']=lambda t: chat(t,say('修一下重复扣款',t)+rl('Running tests','12s',t),comp(t,send='stop'),pop=mw(cancel(modelpop(t,models=C2,note=nt(soft('Applies after this turn',t),'',t)))))
