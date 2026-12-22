# ---- 2 forms ----
RIM=lambda t: t['press']          # the one border every field has
def rimg(t,st=''):
    """a field has a border and no fill: a step darker while you type in it, lighter when locked, red when wrong"""
    c={'focus':t['edge'],'open':t['edge'],'err':t['c']['red'],'off':t['sel']}.get(st,RIM(t))
    return f'box-shadow: inset 0 0 0 {"1.5px" if st=="err" else "1px"} {c}'
def inp(ph,v='',t=A,h=36,st='',lead='',tail='',mono_=False,pw=False,label=''):
    return f'<label{" class=&quot;fd&quot;" if st=="live" else ""} style="height: {h}px; box-sizing: border-box; padding: 0 {4 if tail else 12 if h==32 else 16}px 0 {12 if h==32 or lead else 16}px; border-radius: 9999px; {rimg(t,st)}; display: flex; align-items: center; gap: 8px; min-width: 0; color: {t["soft"]}">{lead}<input type="{"password" if pw else "text"}" aria-label="{label or ph}" placeholder="{ph}" value="{v}"{" disabled" if st=="off" else ""} style="{BASE} --ph: {t["soft"]}; cursor: text; flex: 1; min-width: 0; padding: 0; outline: none; font-size: 14px; line-height: 20px;{" font-family: "+MONO+";" if mono_ else ""} color: {t["dis"] if st=="off" else t["ink"]}">{tail}</label>'.replace('&quot;fd&quot;','"fd"')
def slc(v,label,t=A,h=36,st='',lead=''):
    c=t['dis'] if st=='off' else t['ink']
    return f'<button type="button" aria-label="{label}" aria-haspopup="listbox"{" disabled" if st=="off" else ""} style="{BASE} width: 100%; height: {h}px; padding: 0 {8 if h==32 else 12}px 0 {12 if h==32 or lead else 16}px; border-radius: 9999px; background: {(t["hover"] if t is A else t["sel"]) if st=="hover" else "transparent"}; {rimg(t,st)}; color: {c}; display: flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px;{" outline: 2px solid "+t["ink"]+"; outline-offset: -2px;" if st=="focus" else ""}">{lead}<span style="flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{v}</span><span style="color: {t["dis"] if st=="off" else t["soft"]}">{IK.ui("down")}</span></button>'
def txa(ph,v='',t=A,h=84,st='',mono_=False,label='',px=16):
    return f'<textarea aria-label="{label or ph}" placeholder="{ph}" style="{BASE} --ph: {t["soft"]}; cursor: text; display: block; width: 100%; height: {h}px; box-sizing: border-box; padding: 8px {px}px; border-radius: 12px; {rimg(t,st)}; resize: none; outline: none; font-size: 14px; line-height: 22px;{" font-family: "+MONO+"; font-size: 12px;" if mono_ else ""} color: {t["ink"]}">{v}</textarea>'
def fr2(label,ctl,err='',t=A,lw=96,al='center',h=36): return f'<div style="display: grid; grid-template-columns: {lw}px minmax(0, 1fr); column-gap: 16px; row-gap: 4px; align-items: {al}"><span style="line-height: 20px;{" padding-top: 9px;" if al=="start" else ""}">{label}</span>{ctl}{f"""<span></span><span role="alert" style="padding: 0 {12 if h==32 else 16}px; font-size: 12px; line-height: 16px; color: {t["t"]["red"]}">{err}</span>""" if err else ""}</div>'
def sform(title,x,t=A,pop=False,w='100%',over=''):
    """a small form: header 44, fields 32 high and 12 apart, two equal buttons. The same floating or in a panel"""
    sh=FSH(t) if pop else f'inset 0 0 0 1px {t["sel"]}'
    return f'<div{f""" role="dialog" aria-label="{title}" """ if pop else ""} style="position: relative; width: {w if isinstance(w,str) else str(w)+"px"}; box-sizing: border-box; border-radius: {20 if pop else 16}px; background: {SFC(t) if pop else t["base"]}; color: {t["ink"]}; box-shadow: {sh}; text-align: left"><h4 style="margin: 0; height: 44px; padding: 0 20px; display: flex; align-items: center; font-size: 15px; font-weight: 600; line-height: 20px">{title}</h4><div style="padding: 4px 20px 20px">{x}</div>{over}</div>'
def pn(title,x,t=A,w='100%'): return sform(title,x,t,False,w)
stk=lambda *x,g_=12: f'<div style="display: flex; flex-direction: column; gap: {g_}px">{"".join(x)}</div>'
F2=lambda no,ok,t=A,k='pri',s1='',s2='',h=36: f'<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px">{bx(no,"sec",t,h,0,s1)}{bx(ok,k,t,h,0,s2)}</div>'
nl=lambda k,x,a='',t=A,c='': f'<div role="status" style="display: flex; align-items: center; gap: 8px; min-height: {32 if a else 20}px; color: {c or t["ink"]}">{IK.ui(k) if k else ""}<span style="flex: 1; min-width: 0; text-wrap: pretty">{x}</span>{a}</div>'
def tile_(c,t=A): return f'<span aria-hidden="true" style="width: 16px; height: 16px; flex: none; border-radius: 4px; background: {t["soft"]}; color: {SFC(t)}; display: grid; place-items: center; font-size: 10px; font-weight: 700; line-height: 16px">{c}</span>'
def newpm(name='',folder='',comp_='MacBook Pro',more=False,nst='',nerr='',note='',foot='',busy=False,t=A,mem=''):
    off='off' if busy else ''
    rows=[fr2('Name',inp('星桥支付' if False else 'Name',name,t,st=nst or off),nerr,t),fr2('Computer',slc(comp_,'Computer',t,st=off),t=t),
      fr2('Main folder',f'<div style="display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px">{inp("Optional",folder,t,st=off,label="Main folder")}{bx("Choose…","sec",t,36,16,"off" if busy else "")}</div>',t=t)]
    mo=f'<button type="button" aria-expanded="{"true" if more else "false"}" style="{BASE} padding: 0; height: 32px; margin: -4px 0; display: flex; align-items: center; gap: 4px; font-size: 14px; line-height: 20px; color: {t["soft"]}">More settings{IK.ui("down" if more else "right")}</button>'
    ex=''
    if more: ex=''.join([fr2('Provider',slc('Claude Code','Provider',t),t=t),fr2('Model',slc('Default (Opus)','Model',t),t=t),fr2('Effort',slc('High','Effort',t),t=t),fr2('Memory',txa('What should this project manager always remember?',mem,t,label='Memory'),al='start',t=t)])
    hd='<h4 style="margin: 0; font-size: 16px; font-weight: 600; line-height: 24px">New project manager</h4>'
    return f'<div role="dialog" aria-label="New project manager" style="width: 480px; box-sizing: border-box; padding: 20px 24px 24px; border-radius: 24px; background: {SFC(t)}; color: {t["ink"]}; box-shadow: {FSH(t)}; display: flex; flex-direction: column; gap: 20px; text-align: left">{hd}<div style="display: flex; flex-direction: column; gap: 12px">{"".join(rows)}{mo}{ex}</div>{note}{foot}</div>'

FM=[[('刚打开，光标在名字里，还不能创建',newpm(nst='focus',foot=F2('Cancel','Create',s2='off'))),
  ('名字不行，原因写在框下面',newpm('checkout-backend-migration-and-review-for-spring','~/code/pay-gateway',nst='err',nerr='Name can be at most 40 characters',foot=F2('Cancel','Create',s2='off'))),
  ('服务商还没登录',newpm('星桥支付','~/code/pay-gateway',note=nl('alert','Codex is not signed in on this computer.',bx('Sign in')),foot=F2('Cancel','Create',s2='off'))),
  ('没建成，写原因，可以再点',newpm('星桥支付','~/code/pay-gateway',note=nl('','Can’t reach this computer. Check that it’s powered on and online',c=T['red']),foot=F2('Cancel','Create')))],
 [('展开更多设置',newpm('星桥支付','~/code/pay-gateway',more=True,mem='用中文回复，代码注释用英文。\n改接口前先问我。',foot=F2('Cancel','Create'))),
  ('正在创建，全部锁住',newpm('星桥支付','~/code/pay-gateway',busy=True,foot=F2('Cancel','Create',s1='off',s2='busy'))),
  ('建好了，但又改过字',newpm('星桥支付国际版','~/code/pay-gateway',busy=True,note=nl('check','Created “星桥支付”. Copy your unsent changes before closing.'),foot=bx('Done','sec',A,36,0,w=' width: 100%;')))]]
colf=lambda L: '<div style="display: flex; flex-direction: column; gap: 32px">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 12px">{x}<span style="padding: 0 24px; color: {n["soft"]}">{l}</span></div>' for l,x in L)+'</div>'
m1=sec3('新建 PM',f'<div style="padding: 40px; border-radius: 16px; background: {STG}; display: grid; grid-template-columns: 480px 480px; justify-content: space-between; align-items: start">{colf(FM[0])}{colf(FM[1])}</div>','框只有一圈细边，不带底色，正在填的那个边线深一点。底下两个按钮一样宽，有 Cancel 就不再放右上角的叉。')
# panel forms
P2=lambda no,ok,**k: F2(no,ok,h=32,**k)
fs=lambda l,c,**k: fr2(l,c,lw=64,h=32,**k)
rep_=lambda k: slc(k,'Repeat',h=32)
PF=[('改侧聊的名字',pn('Rename side chat',stk(inp('Side chat title','限流方案的几个疑问',h=32,st='focus'),P2('Cancel','Save'),g_=16))),
 ('侧聊总结发给 PM',pn('Send summary to 星桥支付',stk(txa('Summary','失败结果的缓存改成 60 秒；探活恢复后立即清掉旧缓存。',h=96,px=12),swr('Close side chat after sending',True),P2('Cancel','Send &amp; close'),g_=16))),
 ('正在写总结',pn('Send summary to 星桥支付',stk(f'<div style="position: relative">{txa("","",h=96,px=12,label="Summary")}<span style="position: absolute; left: 12px; top: 11px">{spn(A,"Preparing summary")}</span></div>',swr('Close side chat after sending',True),P2('Cancel','Send &amp; close',s2='off'),g_=16))),
 ('每天定时',pn('New trigger',stk(stk(fs('Name',inp('Name','每日对账',h=32)),fs('Repeat',f'<div style="display: grid; grid-template-columns: minmax(0, 1fr) 80px; gap: 8px">{rep_("Daily at")}{inp("09:00","09:00",h=32,label="Time")}</div>'),fs('Task',txa('What should it do?','核对昨天的退款和到账，差额超过 100 元就告诉我。',h=80,px=12,label='Task'),al='start')),P2('Cancel','Save'),g_=16))),
 ('隔一段时间，数字不对',pn('New trigger',stk(stk(fs('Name',inp('Name','巡检网关',h=32)),fs('Repeat',f'<div style="display: grid; grid-template-columns: minmax(0, 1fr) 56px minmax(0, 1fr); gap: 8px">{rep_("Every")}{inp("1","0",h=32,st="err",label="Interval")}{slc("hours","Unit",h=32)}</div>',err='Use 5 minutes to 24 hours'),fs('Task',txa('What should it do?','看看网关有没有报错。',h=80,px=12,label='Task'),al='start')),P2('Cancel','Save',s2='off'),g_=16))),
 ('新建 Worker 角色',pn('New role',stk(stk(fs('Name',inp('reviewer','reviewer',h=32)),fs('Summary',inp('Use when reviewing PRs','Use when reviewing PRs',h=32)),fs('Memory',txa('What should this role always remember?','先看测试，再看实现。',h=80,px=12,label='Memory'),al='start')),P2('Cancel','Create role'),g_=16)))]
m2=sec3('面板里的小表单','<div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x) for l,x in PF)+'</div>','和弹窗同一个样子，只是小一号：页头 44，控件高 32。选模型也是用它拼的。')
# sign in
cd_=lambda x,t=A: f'<div style="height: 64px; border-radius: 16px; background: {t["sunken"]}; display: grid; place-items: center; font-family: {MONO}; font-size: 22px; line-height: 28px; font-weight: 600; letter-spacing: 2px">{x}</div>'
wt=lambda x: f'<div style="height: 32px; display: flex; align-items: center; gap: 8px; color: {A["soft"]}">{SPIN(A["soft"])}{x}</div>'
W1=lambda x,k='pri',**k_: bx(x,k,A,32,0,w=' width: 100%;',**k_)
sgf=lambda *L: f'<div style="border-radius: 16px; box-shadow: inset 0 0 0 1px {A["sel"]}; padding: 0 8px">{qgr(*L)}</div>'
sgm=lambda x: qrow('Sign-in method',qs(x,'Sign-in method'))
sgi=lambda l,f_,b,w_=240: f'<div style="min-height: 48px; box-sizing: border-box; padding: 8px 12px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">{l}</span><div style="width: {w_}px">{f_}</div>{b}</div>'
SG=[('选登录方式',sgf(sgm('ChatGPT'),qrow('Sign in with ChatGPT',bx('Continue in browser','pri'),desc='Opens the sign-in page in your browser')),'方式不同，下面一行跟着换。'),
 ('等你在浏览器里登录',sgf(qrow('Finish signing in on the page that opened',qb('Cancel',last=False)+qb('Copy link'),lead=SPIN(A['soft'])),sgi('Code or redirect URL',inp('Paste it here if nothing happens','',h=32,label='Code or redirect URL'),qb('Submit',last=None,off=True))),'没有自动回来，就把代码或地址贴在下面。'),
 ('填 API key',sgf(sgm('API key'),sgi('API key',inp('sk-…','sk-1234567890abcdef',h=32,st='focus',pw=True,label='API key'),bx('Save','pri'))),'填了 Save 才变成实心。'),
 ('设备码',sgf(sgm('Device code'),qrow(f'<span style="font-family: {MONO}; font-size: 16px; font-weight: 600; letter-spacing: 1px">WDJB-MJHT</span>',qb('Copy code',last=False)+bx('Open page','pri'),desc='Enter this code on the verification page')),'码用等宽字，放大一号。'),
 ('正在验证',sgf(sgi('Code or redirect URL',inp('','http://localhost:1455/auth',h=32,label='Code or redirect URL'),bx('Submit','pri',st='busy'))),'Submit 自己转圈，不多写一行字。'),
 ('没登上',sgf(qrow('Couldn’t sign in',qb('Cancel',last=False)+bx('Try again','pri'),desc=f'<span role="alert" style="color: {T["red"]}">This code has expired</span>')),'写明原因，可以再来一次。')]
m3=sec3('登录服务商','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in SG)+'</div>','在设置里，和其他设置行一样排。')
# field states
FS=[('平时',inp('Optional','')),('已填',inp('Optional','~/code/pay-gateway')),('正在输入',inp('Optional','~/code/pay',st='focus')),('不对',inp('Optional','~/code/pay?',st='err')),('锁住',inp('Optional','~/code/pay-gateway',st='off'))]
SS=[('平时',slc('High','Effort')),('悬停',slc('High','Effort',st='hover')),('打开',slc('High','Effort',st='open')),('键盘焦点',slc('High','Effort',st='focus')),('锁住',slc('High','Effort',st='off'))]
BS=[('平时',''),('悬停','hover'),('键盘焦点','focus'),('正在执行','busy'),('不能点','off')]
g5=lambda L: '<div style="display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 24px">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 8px">{small(l)}{x}</div>' for l,x in L)+'</div>'
one_=lambda k,x: g5([(l,bx(x,k,A,36,0,s_,' width: 100%;')) for l,s_ in BS])
m0=sec3('控件的状态',stk(g5(FS),g5(SS),one_('sec','Cancel'),one_('pri','Create'),one_('dan','Delete'),g_=24),'从上到下：输入框、下拉框、次按钮、主按钮、危险按钮。')
DET['DtForm']=lambda h: bd('表单',[m1,m2,m3,m0],h)
