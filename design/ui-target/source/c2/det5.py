# ---- 5 model picker: the same small form as every other ----
def trg(a='C',m='Opus',e='High',t=A,st='',w=0,spin=False,dim='',wait=False):
    bg={'hover':t['hover'],'open':t['sel']}.get(st,'')
    return f'<button type="button" aria-label="Model: {m} {e}" aria-haspopup="dialog" style="{BASE} height: 32px;{f" max-width: {w}px;" if w else ""} min-width: 0; padding: 0 8px 0 12px; border-radius: 9999px; display: inline-flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px; color: {t["ink"]};{" background: "+bg+";" if bg else ""}{" outline: 2px solid "+t["ink"]+"; outline-offset: -2px;" if st=="focus" else ""}">{tile_(a,t) if a else ""}<span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;{" color: "+dim+";" if dim else ""}">{spn(t,"Loading models") if wait else m}</span>{f"""<span style="flex: none; color: {t["soft"]}">{e}</span>""" if e else ""}<span style="flex: none; color: {t["soft"]}">{SPIN(t["soft"],14) if spin else IK.ui("down")}</span></button>'
# three fields. The same three stand in the new project manager dialog
def mfs(p='Claude Code',m='Opus',e='High',t=A,h=32,lw=64,sp='',sm='',se='',name=None,nerr='',wait=False):
    f=lambda k,v,st: fr2(k,slc(v,k,t,h,st),t=t,lw=lw,h=h)
    L=[f('Provider',p,sp),f('Model',spn(t,'Loading models') if wait else m,sm)]
    if name is not None: L.append(fr2('Name',inp('claude-opus-5-5',name,t,h,'err' if nerr else 'focus',label='Model name'),nerr,t,lw,h=h))
    return stk(*L,f('Effort',e,se))
def mnote(x,t=A,k='',a=''):
    """the line above the buttons, only when there is something to say"""
    c=t['t']['red'] if k=='err' else t['ink'] if k=='need' else t['soft']
    return nl('alert' if k=='need' else '',x,a,t,c).replace('role="status"','role="alert"' if k=='err' else 'role="status"')
def mform(note='',s1='',s2='off',t=A,over='',title='Change model',w=320,**k):
    return sform(title,stk(*[x for x in (mfs(t=t,**k),note,F2('Cancel','Save',t,'pri',s1,s2,32)) if x],g_=16),t,True,w,over)
def mctx(t,x,ph='Message 星桥支付…',h=472,tg_=None,cm=None):
    return f'<div style="height: {h}px; border-radius: 16px; box-shadow: 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; padding: 24px; box-sizing: border-box; display: flex; flex-direction: column; justify-content: flex-end; position: relative; overflow: hidden"><div style="position: absolute; left: 24px; right: 24px; top: 24px">{CT(t,"限流方案写好了。失败结果的缓存建议改成 60 秒，探活恢复后立即清掉旧缓存。")}{mrow(t=t)}</div><div style="position: absolute; right: 24px; bottom: 128px">{x}</div>{cm or cmpr(ph,t,right=tg_ or trg(t=t,st="open"))}</div>'
_m=open('det6.py').read();exec(_m[:_m.index('def fcts(')])
cap2=lambda l,nt='': f'<div style="padding: 0 20px; display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 500">{l}</span>{f"""<span style="color: {n["soft"]}">{nt}</span>""" if nt else ""}</div>'
g3c=lambda L,al='start': f'<div style="padding: 40px; border-radius: 16px; background: {STG}; display: grid; grid-template-columns: repeat(3, 320px); justify-content: space-between; gap: 32px 16px; align-items: {al}">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 12px">{x}{cap2(l,nt)}</div>' for l,x,nt in L)+'</div>'
# next to the other small things
trgf=sform('New trigger',stk(stk(fs('Name',inp('Name','每日对账',h=32)),fs('Repeat',f'<div style="display: grid; grid-template-columns: minmax(0, 1fr) 80px; gap: 8px">{slc("Daily at","Repeat",h=32)}{inp("09:00","09:00",h=32,label="Time")}</div>'),fs('Task',txa('What should it do?','核对昨天的退款和到账，差额超过 100 元就告诉我。',h=80,px=12,label='Task'),al='start')),F2('Cancel','Save',h=32),g_=16),A,True,320)
y0=sec3('和别的小框是一套',g3c([('额度',upop(data=UD[:2]),''),('选模型',mform(m='Sonnet',s2=''),''),('新建触发器',trgf,'')]),'都是宽 320，页头 44，圆角 20。要保存的，里面都是一圈细边的框，底下是两个一样宽的按钮。')
y1=sec3('选好再点 Save',cols(2,[mctx(A,mform(m='Sonnet',s2='',t=A)),mctx(B,mform(m='Sonnet',s2='',t=B))],24),'框里已经换成 Sonnet，输入框上还是 Opus，点了 Save 才换。点 Cancel、点外面、按 Esc，都当没改过。')
# menus open under the field, as wide as the field
def mopen(i,rows,t=A,**k):
    return f'<div style="height: 372px">{mform(over=f"""<div style="position: absolute; right: 20px; top: {48+i*44+36}px">{mbox("".join(rows).replace("padding: 0 16px","padding: 0 12px"),200,t,"")}</div>""",t=t,**k)}</div>'
OP=[('Provider',mopen(0,[mr('Claude Code',on=True),mr('Codex',st='hover'),mr('Antigravity'),mr('Kimi Code',tr='Not signed in'),mr('Add provider…')],sp='open'),'没登录的也能选，选了会告诉你怎么登录。'),
 ('Model',mopen(1,[mr('Default',tr='Opus'),mr('Fable'),mr('Opus',on=True),mr('Sonnet',st='hover'),mr('Haiku'),mr('Custom…')],sm='open'),'第一项是默认，右边写现在默认是谁。'),
 ('Effort',mopen(2,[mr('Default'),mr('Low'),mr('Medium'),mr('High',on=True),mr('Extra',st='hover'),mr('Max')],se='open'),'从低到高排，这个模型没有的档不列。')]
y2=sec3('三个下拉框',g3c(OP),'菜单和框一样宽，当前项右边打勾。')
MS=[('刚打开',mform(),'还没改，Save 是灰的。'),
 ('改了',mform(m='Sonnet',s2=''),'Save 变蓝。'),
 ('正在保存',mform(m='Sonnet',sp='off',sm='off',se='off',s1='off',s2='busy'),'全部锁住，点外面也不会关。'),
 ('PM 正在干活',mform(mnote('Applies after this turn'),m='Sonnet',s2=''),'不能马上生效，才多写一句。'),
 ('换服务商',mform(mnote('Switches to Codex after this turn'),p='Codex',m='Default (GPT-6.1-Sol)',e='Default',s2=''),'模型和强度先回到新服务商的默认。'),
 ('没保存成',mform(mnote('Couldn’t save. Still using Opus',k='err'),m='Sonnet',s2=''),'你选的还在，写明现在用的是哪个。'),
 ('等这一轮结束',mform(mnote('Switches to Codex after this turn'),p='Codex',m='Default (GPT-6.1-Sol)',e='Default',sp='off'),'再打开时，服务商先锁住，免得来回换。'),
 ('服务商没登录',mform(mnote('Kimi Code isn’t signed in',k='need',a=bx('Sign in')),p='Kimi Code',m='Default',e='Default',sm='off',se='off'),'和新建 PM 里是同一句提示。'),
 ('名字不对',mform(m='Custom',name='claude opus',nerr='Can’t contain spaces'),'原因写在框下面，改好才能保存。'),
 ('自己填名字',mform(m='Custom',name='claude-opus-5-5',s2=''),'选 Custom 才多出 Name 这一行。'),
 ('正在读取模型',mform(p='Codex',e='Default',se='off',wait=True),'框里转圈，读到之前不能保存。'),
 ('这个模型没有强度',mform(m='Haiku',e='Default',se='off',s2=''),'只变灰，框不会变矮。')]
y3_=sec3('每一种情况',g3c(MS,'end'),'从输入框往上长，两个按钮的位置不动。')
TR=[('平时',dict()),('悬停',dict(st='hover')),('打开',dict(st='open')),('键盘焦点',dict(st='focus')),('等这一轮结束再换',dict(a='X',m='GPT-6.1-Sol',e='',spin=True)),('名字太长，截断',dict(a='X',m='gpt-6.1-sol-preview-2026-12',e='Extra high',w=240)),('没登录',dict(a='K',m='Not signed in',e='')),('正在读取',dict(a='X',m='',e='',wait=True))]
def trow(t): return f'<div style="padding: 20px 24px; border-radius: 16px; background: {t["base"]}; box-shadow: inset 0 0 0 1px {t["sel"]}; color: {t["ink"]}; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px 24px">'+''.join(f'<div style="display: flex; flex-direction: column; align-items: flex-start; gap: 4px"><span style="padding-left: 12px; font-size: 12px; line-height: 16px; color: {t["soft"]}">{l}</span>{trg(t=t,**{**dict(),**k})}</div>' for l,k in TR)+'</div>'
y3=sec3('打开它的按钮',stk(trow(A),trow(B),g_=16),'黑字是模型，灰字是强度。')
wch=lambda t=A: f'<span style="height: 32px; box-sizing: border-box; padding: 0 4px 0 12px; border-radius: 9999px; background: {t["sunken"]}; display: inline-flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px"><span style="color: {t["soft"]}">Workers</span>{tile_("C",t)}<span>Opus</span><span style="color: {t["soft"]}">High</span>{icb("x","Remove",t,24,color=t["soft"])}</span>'
ubl=lambda x,t=A,bg='',c='': f'<div style="align-self: flex-end; max-width: 80%; padding: 8px 16px; border-radius: 20px; background: {bg or F["blue"]}; color: {c or "#ffffff"}; font-size: 15px; line-height: 24px; text-align: left">{x}</div>'
# where else: always the same three fields
def rhd(t=A):
    row_=lambda q,pm,tm: r(q,t,lead=g('you',t),sub_=pm,tr=tm,chev='right',w=500)
    return f'<div style="height: 552px; border-radius: 16px; box-shadow: 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; position: relative; overflow: hidden; display: flex; flex-direction: column">{head("Router",icb("sliders","Router capabilities",t)+trg(m="Auto",a="",e="",t=t,st="open"),t)}<div style="flex: 1; padding: 0 8px">{sh_("Needs you","<span>2</span>",t)}{row_("上游失败结果缓存多久？","星桥支付","14:02")}</div><div style="padding: 0 20px; display: flex; flex-direction: column; gap: 12px">{ubl("两个项目都升级依赖",t)}<div style="margin: 0 -12px; display: flex; flex-direction: column; gap: 4px">{r("星桥支付",t,lead=None,tr="MacBook Pro",chev="right")}{r("家庭影音库",t,lead=None,tr="Studio Mac",chev="right")}</div></div><div style="padding: 16px 20px 20px">{cmpr("Tell Router…",t)}</div><div style="position: absolute; right: 8px; top: 44px">{mform(p="Auto",m="Opus",e="High",sm="off",se="off",t=t)}</div></div>'
def pmp(t=A):
    v=lambda x,y='',st='': qs(x+(f' <span style="color: {t["soft"]}">{y}</span>' if y else ''),'Model',t,st=st)
    go=lambda k,x: qrow(k,qgo(x,t),t=t)
    rows=qgr(qrow('Model',v('Opus','High','open'),t=t),qrow('Fallback',v('Off'),t=t),go('Folders','2'),go('Triggers','3'),go('Capabilities','12/14'),go('Memory','3 files'),go('Worker roles','2'),go('Environment','2 vars'),go('Worktree setup','None'),go('History','8'),t=t)
    return f'<div style="height: 552px; border-radius: 16px; box-shadow: 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; position: relative; overflow: hidden">{head("星桥支付",icb("x","Close",t),t)}<div style="padding: 0 8px">{rows}</div><div style="position: absolute; right: 8px; top: 92px">{mform(t=t)}</div></div>'
npm=newpm('星桥支付','~/code/pay-gateway',more=True,mem='用中文回复，代码注释用英文。',foot=F2('Cancel','Create')).replace('width: 480px;','width: 100%;',1)
PL=[('Router',rhd(),'多一个 Auto，选了它，下面两项只读。'),
 ('PM 资料',pmp(),'点 Model 那一行，打开的是同一个小框。'),
 ('新建 PM',npm,'三个框原样放进弹窗，跟着 Create 一起提交。')]
y4=sec3('用在别处','<div style="display: grid; grid-template-columns: 336px 336px minmax(0, 1fr); gap: 24px; align-items: start">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 12px">{x}<div style="display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 500">{l}</span><span style="color: {n["soft"]}">{nt}</span></div></div>' for l,x,nt in PL)+'</div>')
PW=[('在消息里给 Worker 指定模型',cmpr('Message 星桥支付…',v='把退款页也改一遍',extra=f'<div style="display: flex; flex-wrap: wrap; gap: 4px">{wch()}</div>',right=trg(),send='on'),'输入 /hub:worker 选好后，变成一个标签。跟着这条消息走，不用 Save。'),
 ('发出去以后',f'<div style="display: flex; flex-direction: column; gap: 8px"><span style="align-self: flex-end; display: inline-flex; align-items: center; gap: 8px; font-size: 12px; line-height: 16px; color: {A["soft"]}">Workers{tile_("C")}Opus High</span>{ubl("把退款页也改一遍")}</div>','标签留在气泡上面，方便以后查。')]
y5=sec3('只给这一次的 Worker 用',f'<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; align-items: start">'+''.join(top(l,x,nt) for l,x,nt in PW)+'</div>')
DET['DtModel']=lambda h: bd('选模型',[y0,y1,y2,y3_,y4,y5,y3],h)
