from scenes import *
# ================= left column =================
PLUS=lambda t: G(ib('plus','New project manager',t,s=32),'d-new')
def grp(name,t,icon,right='',shut=False,px=12): return f'<div style="margin-top: 14px; height: 32px; flex: none; padding: 0 0 0 {px}px; display: flex; align-items: center; gap: 10px; color: {t["soft"]}">{slot(ic(icon))}<span style="flex: 1; min-width: 0">{name}</span>{f"""<span style="padding-right: 12px">{right}</span>""" if right and "<" not in right else right}</div>'
def pmrow(n,m,t,to): return G(row(n,t,m,rail=True),to)
def cur(t): # the one that is open: its mark follows the case
    b=row('星桥支付',t,rail=True,lead=''.join(IF(f'v.mk.{k}',mark(k,t)) for k in('run','you','err')))
    return G(b.replace('gap: 10px;">','gap: 10px; background: {{ v.b1 }}; box-shadow: {{ v.s1 }}; font-weight: {{ v.w1 }}">',1),'c-run')
def foot(t,use=False): return f'<div style="flex: none; padding-top: 8px; display: flex; align-items: center; gap: 2px"><div style="flex: 1; min-width: 0">{G(row("Account",t,lead=ic("user")),"s-computers")}</div>{G(f"""<button type="button" class="row" aria-label="Usage 62%" style="{RESET} height: 36px; padding: 0 10px; border-radius: 9999px; display: flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums;{" background: "+t["sel"]+";" if use else ""}">{ic("glass")}{"62%" if use else soft("62%",t)}</button>""","m-usage")}{G(ib("gear","Settings",t,s=36),"s-general")}</div>'
def router(t,n=3):
    b=row('Router',t,lead=ic('bell'),rail=True,right=num(n,t) if n else '')
    return G(b.replace('gap: 10px;">','gap: 10px; background: {{ v.b0 }}; box-shadow: {{ v.s0 }}">',1),'c-router')
def lcol(x,t,use=False,over='',n=3): return f'<nav aria-label="Workspace" style="position: relative; width: 248px; height: 100%; flex: none; box-sizing: border-box; padding: 44px 8px 8px; display: flex; flex-direction: column">{router(t,n)}<div style="flex: 1; min-height: 0; overflow: hidden; margin: 0 -8px; padding: 0 8px">{x}</div>{foot(t,use)}{over}</nav>'
def std(t): return grp('Pinned',t,'pin')+cur(t)+pmrow('个人博客','',t,'c-done')+grp('MacBook Pro',t,'monitor',PLUS(t))+pmrow('论文排版模板','',t,'c-done')+pmrow('家庭影音库','you',t,'c-ask')+pmrow('播客剪辑工具','run',t,'c-think')+pmrow('行情抓取','err',t,'e-quota')+grp('Studio Mac',t,'monitor',PLUS(t))+pmrow('开源压测工具','you',t,'c-ask')+pmrow('数据标注','',t,'c-done')+grp('Tokyo Mini',t,'monitor','Offline')+grp('Archived',t,'archive')
L={}
L['std']=lambda t: lcol(std(t),t)
L['off']=lambda t: lcol(grp('Pinned',t,'pin')+cur(t)+pmrow('个人博客','',t,'c-done')+grp('MacBook Pro',t,'monitor',PLUS(t))+pmrow('论文排版模板','',t,'c-done')+pmrow('家庭影音库','you',t,'c-ask')+pmrow('播客剪辑工具','run',t,'c-think')+pmrow('行情抓取','err',t,'e-quota')+grp('Studio Mac',t,'monitor','Offline')+row('开源压测工具',t,on=True,rail=True)+pmrow('数据标注','',t,'c-done')+grp('Tokyo Mini',t,'monitor','Offline')+grp('Archived',t,'archive'),t)
L['empty']=lambda t: lcol(grp('MacBook Pro',t,'monitor',PLUS(t)),t,n=0)
def lineH(n,m,t): return f'<div style="position: relative">{row(n,t,m,rail=True,hov=True)}<span style="position: absolute; right: 2px; top: 2px; display: flex">{ib("pin","Pin "+n,t,c=t["soft"])}{ib("more","More",t,c=t["ink"])}</span></div>'
L['menu']=lambda t: lcol(grp('Pinned',t,'pin')+cur(t)+pmrow('个人博客','',t,'c-done')+grp('MacBook Pro',t,'monitor',PLUS(t))+pmrow('论文排版模板','',t,'c-done')+lineH("家庭影音库","you",t)+pmrow('播客剪辑工具','run',t,'c-think')+pmrow('行情抓取','err',t,'e-quota')+grp('Studio Mac',t,'monitor',PLUS(t))+pmrow('开源压测工具','you',t,'c-ask'),t,over=f'<div style="position: absolute; left: 196px; top: 318px; z-index: 6">{menu([mrow("Pin",t),mrow("Open info",t,hov=True),mrow("Rename",t),G(mrow("New session",t),"d-session"),G(mrow("Archive",t),"d-archive")],t,200)}</div>')
def many(t):
    A=[('checkout-backend-migration-and-review','run'),('家庭影音库','you'),('播客剪辑工具','run'),('行情抓取','err'),('论文排版模板',''),('公众号排版',''),('旅行照片整理',''),('读书笔记','')];B=[('开源压测工具','you'),('数据标注',''),('语音转文字','run'),('旧站迁移',''),('字幕翻译','')]
    return grp('Pinned',t,'pin')+cur(t)+pmrow('个人博客','',t,'c-done')+grp('MacBook Pro',t,'monitor',PLUS(t))+''.join(pmrow(a,b,t,'c-done') for a,b in A)+grp('Studio Mac',t,'monitor',PLUS(t))+''.join(pmrow(a,b,t,'c-done') for a,b in B)
L['many']=lambda t: lcol(many(t),t,n=2)
def shutg(n,t,i,r=''): return grp(f'<span style="display: flex; align-items: center; gap: 4px">{n}<span style="transform: rotate(-90deg)">{ic("down")}</span></span>',t,i,r)
L['shut']=lambda t: lcol(shutg('Pinned',t,'pin')+shutg('MacBook Pro',t,'monitor')+shutg('Studio Mac',t,'monitor')+shutg('Tokyo Mini',t,'monitor','Offline')+shutg('Archived',t,'archive'),t)
L['arch']=lambda t: lcol(grp('Pinned',t,'pin')+cur(t)+grp('MacBook Pro',t,'monitor',PLUS(t))+pmrow('家庭影音库','you',t,'c-ask')+pmrow('播客剪辑工具','run',t,'c-think')+grp('Archived',t,'archive')+row('旧站迁移',t,right=soft('6 days left',t),rail=True)+row('字幕翻译',t,right=soft('2 days left',t),rail=True),t,n=1)
# ---- usage ----
def ub_(p,r_,t,w=92): return f'<div style="height: 32px; display: flex; align-items: center; gap: 16px; font-variant-numeric: tabular-nums"><span style="width: {w}px; flex: none; white-space: nowrap">Until {r_}</span><div role="progressbar" aria-valuenow="{p}" aria-valuemin="0" aria-valuemax="100" aria-label="Used until {r_}" style="flex: 1; height: 6px; border-radius: 9999px; background: {t["sel"]}"><div style="width: {p}%; height: 6px; border-radius: 9999px; background: {t["ink"]}"></div></div><span style="width: 44px; flex: none; text-align: right">{p}%</span></div>'
UD=[('Claude Code',[(62,'14:20'),(38,'Dec 26')]),('Codex',[(100,'15:05'),(41,'Dec 27')])]
def ubody(t,data=UD): return ''.join(f'<div style="display: flex; flex-direction: column; gap: 4px"><span style="{TITLE}">{n}</span>{"".join(ub_(*x,t) for x in Z) if Z else f"""<span style="line-height: 32px">Not used yet</span>"""}</div>' for n,Z in data)
def usage(t,data=UD,tray='',body=''): return f'<div style="position: absolute; left: 96px; bottom: 52px; z-index: 6"><div role="dialog" aria-label="Usage" style="width: 340px; box-sizing: border-box; border-radius: 24px; overflow: hidden; background: {t["base"]}; color: {t["ink"]}; box-shadow: {t["float"]}">{tray}<div style="padding: 20px 24px; display: flex; flex-direction: column; gap: 20px">{body or ubody(t,data)}</div></div></div>'
L['use']=lambda t: lcol(std(t),t,True,usage(t))
L['use2']=lambda t: lcol(std(t),t,True,usage(t,[('Claude Code',[(62,'14:20'),(38,'Dec 26')]),('Codex',[])],strip('An hour old, couldn’t update',t,bt('Try again','sec',t,32),False,px=24)))
L['use0']=lambda t: lcol(std(t),t,True,usage(t,body=f'<div style="height: 120px; margin: -8px 0">{empty(t,"glass","Nothing used yet").replace("padding: 0 24px 40px","padding: 0 24px")}</div>'))
L['load']=lambda t: lcol(f'<div style="height: 100%; display: grid; place-items: center">{m_load(t["ink"],28)}</div>',t,n=0)
L['fail']=lambda t: lcol(empty(t,'','Can’t load your projects',G(bt('Try again','sec',t),'l-std'),'ink'),t,n=0)
# ================= right column =================
PW=368
def pn(title,body,t,acts=None,back='',ft='',m='',tray=''):
    a=G(ib('x','Close',t,c=t['soft']),'c-done') if acts is None else acts
    hd=f'<header style="height: 56px; flex: none; box-sizing: border-box; padding: 0 12px 0 {12 if back else 20}px; display: flex; align-items: center; gap: {4 if not m else 6}px">{G(ib("back","Back",t),back) if back else ""}<h3 style="margin: 0; flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; {TITLE}">{slot(mark(m,t)) if m else ""}<span style="min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{title}</span></h3>{a}</header>'
    return f'<aside aria-label="{title}" style="width: 100%; height: 100%; box-sizing: border-box; display: flex; flex-direction: column">{hd}{tray}<div style="flex: 1; min-height: 0; overflow: hidden; padding: 0 8px 12px">{body}</div>{ft}</aside>'
def ghl(name,t,to,top=14): return G(f'<button type="button" class="row" style="{RESET} margin-top: {top}px; width: 100%; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 4px; color: {t["soft"]}">{name}{ic("right")}</button>',to)
GR=dict(a='on',b='on',c='you',d='run',e='off')
ix=lambda x: f'<div style="padding: 4px 16px 8px 38px">{x}</div>'
def it(n,t,m='',r='',to='r-run'): return G(row(n,t,m,right=soft(r,t,'font-variant-numeric: tabular-nums') if r else ''),to)
R={}
R['work']=lambda t: pn('Work',gh('Needs you',t,top=0)+it('上游失败缓存设多久',t,'you',to='c-ask')+gh('In progress',t)+it('按厂商拆分额度窗口',t,'run','2/5','r-graph')+it('修复回调重复扣款',t,'run')+it('排查探活超时',t,'err','','e-worker')+ghl('Done',t,'r-all')+it('Webhook 验签加固',t,'','','r-done')+it('重试风暴复盘',t,'','','r-done'),t)
R['graph']=lambda t: pn('Work',gh('In progress',t,top=0)+it('按厂商拆分额度窗口',t,'run','2/5','r-work')+ix(graph(GR,t,290))+row('读配置，按厂商分组',t,'on',c=t['soft'])+row('理清现在的调用',t,'on',c=t['soft'])+it('确认缓存时长',t,'you',to='c-ask')+it('实现厂商级限流',t,'run')+row('补故障切换测试',t,'off'),t)
R['grapherr']=lambda t: pn('Work',gh('In progress',t,top=0)+it('按厂商拆分额度窗口',t,'err','2/5','r-work')+ix(graph(dict(a='on',b='on',c='err',d='run',e='off'),t,290))+row('读配置，按厂商分组',t,'on',c=t['soft'])+row('理清现在的调用',t,'on',c=t['soft'])+it('确认缓存时长',t,'err',to='e-worker')+it('实现厂商级限流',t,'run')+row('补故障切换测试',t,'off'),t)
R['none']=lambda t: pn('Work',empty(t,'panel','Nothing running'),t)
def wk(title,m,body,ft,t): return pn(title,f'<div style="height: 100%; box-sizing: border-box; padding: 0 12px; display: flex; flex-direction: column; justify-content: flex-end; gap: 16px; line-height: 26px">{body}</div>',t,acts=G(ib('more','More',t),'m-worker')+G(ib('x','Close',t,c=t['soft']),'c-done'),back='r-work',ft=f'<div style="padding: 4px 16px 20px">{ft}</div>',m=m)
W1='先复现：同一个退款单号收到两次回调，扣了两次。';W2='重复扣款来自回调重试没有去重。已经按退款单号做幂等，补了 3 个测试，全部通过。'
eb=lambda t,x,a='View',to='r-doc',**k: endb(t,x,G(bt(a,'sec',t),to) if a else '',**k)
R['run']=lambda t: wk('修复回调重复扣款','run',P1(W1)+rl('Running tests','12s',t),comp(t,ph='Message',send='stop',model=False).replace('data-go="c-done"','data-go="r-done"'),t)
R['done']=lambda t: wk('修复回调重复扣款','on',P1(W1)+P1(W2)+quiet('Worked for 12m',t),eb(t,'Reported 14:32'),t)
R['wait']=lambda t: wk('修复回调重复扣款','wait',P1(W1)+P1(W2)+quiet('Worked for 12m',t),eb(t,'Waiting for 星桥支付',''),t)
R['ended']=lambda t: wk('清理旧的开关','',P1('没找到还在用的旧开关，不用改。')+quiet('Worked for 2m',t),eb(t,'Ended 14:32',''),t)
wcomp=lambda t,tray='',**k: comp(t,ph='Message',model=False,tray=tray,**k)
R['werr']=lambda t: wk('排查探活超时','err',P1('先看探活的超时设置，再对一遍日志。')+quiet('Stopped after 4m',t),wcomp(t,strip('Codex is out of quota until 15:05',t,act_(t,*UC),nar=True)),t)
R['wset']=lambda t: wk('升级依赖','err','',eb(t,'MacBook Pro is full','Clean up','s-resources'),t)
R['gave']=lambda t: wk('压到每秒 5000 次','err',P1('试了三种写法，都卡在数据库上。')+quiet('Worked for 26m',t),eb(t,'Couldn’t finish','View report'),t)
R['wend']=lambda t: wk('修复回调重复扣款','run',P1(W1)+rl('Running tests','12s',t),wcomp(t,strip('Couldn’t stop it',t,act_(t,'Try again','r-run')),send='stop').replace('data-go="c-done"','data-go="r-done"'),t)
R['wload']=lambda t: pn('修复回调重复扣款',empty(t,'','Can’t load this Worker',G(bt('Try again','sec',t),'r-run'),'ink'),t,back='r-work')
R['draft']=lambda t: wk('修复回调重复扣款','on',P1(W2)+quiet('Worked for 12m',t),endb(t,'Reported 14:32',G(bt('View','sec',t),'r-doc')).replace('overflow: hidden">','overflow: hidden">'+strip('Not sent: 60 秒的缓存会不会影响支付回调？',t,ib('copy','Copy',t)),1),t)
hl=lambda d_,Z,t,top_=8: gh(d_,t,top=top_)+''.join(it(n,t,'',h,'r-done') for n,h in Z)
R['all']=lambda t: pn('Done',f'<div style="padding: 0 4px 8px">{field("",t,"Search",icon=ic("search"))}</div>'+hl('Today',[('Webhook 验签加固',''),('重试风暴复盘','')],t)+hl('Yesterday',[('对账报表改版',''),('清理旧的开关',''),('升级依赖','')],t),t,back='r-work')
srch=lambda v,ph,t: f'<div style="padding: 0 4px 8px">{field(v,t,ph,"focus" if v else "",icon=ic("search"),tail=ib("x","Clear",t,c=t["soft"],s=24) if v else "")}</div>'
R['all0']=lambda t: pn('Done',empty(t,'check','Nothing finished yet'),t,back='r-work')
R['allx']=lambda t: pn('Done',f'<div style="height: 100%; display: flex; flex-direction: column">{srch("部署","Search",t)}<div style="flex: 1; min-height: 0">{empty(t,"search","No matches")}</div></div>',t,back='r-work')
R['fail']=lambda t: pn('Work',empty(t,'','Can’t load work from MacBook Pro',G(bt('Try again','sec',t),'r-work'),'ink'),t)
R['load']=lambda t: pn('Work',f'<div style="height: 100%; display: grid; place-items: center">{m_load(t["ink"],28)}</div>',t)
val=lambda x,t,k='down': f'<span style="display: flex; align-items: center; gap: 6px; color: {t["soft"]}">{x}{ic(k)}</span>'
def go_(x,to,t): # a whole line that opens something
    return x.replace('<div style="min-height',f'<button type="button" data-go="{to}" class="ln" style="{RESET} width: 100%; min-height',1)[:-6]+'</button>'
box=lambda Z,t: f'<div style="padding: 0 12px">{rows_(Z,t)}</div>'
R['info']=lambda t: pn('星桥支付',box([go_(lrow('Model',t,val('Opus High',t)),'m-model',t),lrow('Folder',t,val('pay-gateway',t,'right')),go_(lrow('Triggers',t,val('3',t,'right')),'r-trig',t),go_(lrow('Capabilities',t,val('Default',t,'right')),'s-cap',t),go_(lrow('Memory',t,val('4 files',t,'right')),'r-mem',t),go_(lrow('Worker roles',t,val('3',t,'right')),'r-role',t),go_(lrow('Environment',t,val('2',t,'right')),'r-env',t)],t)+f'<div style="padding: 20px 12px 0; display: flex; gap: 8px">{G(bt("New session","sec",t),"d-session")}{G(bt("Archive","sec",t),"d-archive")}</div>',t)
plus_=lambda x,t,to='': (lambda b: G(b,to) if to else b)(ib('plus',x,t))
tline=lambda n,w,on,t: lrow(n,t,line(soft(w,t),swt(on,t,n),g=16),h=56)
R['trig']=lambda t: pn('Triggers',box([tline('每日对账','Daily at 09:00',True,t),tline('接口巡检','Every 2 hours',True,t),tline('看一眼日志','Every 30 min',False,t)],t),t,back='r-info',acts=plus_('New trigger',t,'d-trig'))
R['trig0']=lambda t: pn('Triggers',empty(t,'calendar','No triggers yet'),t,back='r-info',acts=plus_('New trigger',t,'d-trig'))
R['trigx']=lambda t: pn('Triggers',box([tline('每日对账','Daily at 09:00',True,t),tline('接口巡检','Every 2 hours',True,t),tline('看一眼日志','Every 30 min',False,t)],t),t,back='r-info',acts=plus_('New trigger',t,'d-trig'),tray=strip('Couldn’t turn on 看一眼日志',t,act_(t,'Try again','r-trig')))
R['role']=lambda t: pn('Worker roles',box([go_(lrow(a,t,ic('right',t['soft']),h=56),'r-score',t) for a in('reviewer','implementer','researcher')],t),t,back='r-info',acts=plus_('New role',t,'d-role'))
fact=lambda a,b,t: lrow(a,t,soft(b,t,'font-variant-numeric: tabular-nums'),h=56)
R['score']=lambda t: pn('reviewer',box([fact('Use when','Reviewing PRs',t),go_(lrow('Memory',t,ic('right',t['soft']),h=56),'d-role2',t)],t)+f'<div style="height: 14px"></div>'+gh('Last 30 days',t,top=0)+box([fact('Runs','48',t),fact('Sent back','8%',t),fact('Timed out','2%',t),fact('Had problems','4%',t)],t),t,back='r-role',acts=ib('more','More',t))
R['score0']=lambda t: pn('researcher',box([fact('Use when','Looking things up',t),go_(lrow('Memory',t,ic('right',t['soft']),h=56),'d-role2',t)],t)+f'<div style="height: 260px">{empty(t,"history","No runs yet")}</div>',t,back='r-role',acts=ib('more','More',t))
R['facts']=lambda t: pn('修复回调重复扣款',box([fact('Role','implementer',t),fact('Model','Opus High',t),fact('Computer','MacBook Pro',t),fact('Branch','fix/refund-once',t),fact('Worked for','12m',t)],t),t,back='r-done')
R['role0']=lambda t: pn('Worker roles',empty(t,'bot','No roles yet'),t,back='r-info',acts=plus_('New role',t,'d-role'))
R['mem']=lambda t: pn('Memory',box([go_(lrow(a,t,ic('right',t['soft']),lead=ic('file'),h=56),'r-edit',t) for a in('MEMORY.md','回复习惯.md','支付接口.md','踩过的坑.md')],t),t,back='r-info',acts=plus_('New file',t))
R['mem0']=lambda t: pn('Memory',empty(t,'file','No memory yet'),t,back='r-info',acts=plus_('New file',t))
edit_=lambda t,tray='': pn('回复习惯.md',f'<div style="padding: 4px 12px; line-height: 26px">用中文回复，代码注释用英文。<br>改接口前先问我。<br>每次交付都附上怎么验证。{CAR(t,20)}</div>',t,back='r-mem',acts='',tray=tray,ft=f'<div style="padding: 0 20px 20px; display: flex; justify-content: flex-end; gap: 8px">{G(bt("Cancel","sec",t),"r-mem")}{G(bt("Save","pri",t),"r-mem")}</div>')
R['edit']=lambda t: edit_(t)
R['editx']=lambda t: edit_(t,strip('Not saved, MacBook Pro didn’t answer',t))
eadd=lambda t,a='',b='',e='',st='off': f'<div style="padding: 16px 12px 0; display: flex; flex-direction: column; gap: 8px">{field(a,t,"NAME","err" if e else "",mono=True)}{fmsg(e,t).replace("padding: 8px 14px 0","padding: 0 14px 4px") if e else ""}{field(b,t,"Value")}<div style="margin-top: 4px; display: flex; justify-content: flex-end">{bt("Add","pri",t,st=st)}</div></div>'
evs=lambda t: box([lrow(code('PAY_API_KEY',t),t,line(soft('••••••••',t),ib('eye','Show value',t,c=t['soft']),g=4),h=56),lrow(code('PAY_REGION',t),t,line(code('cn-east',t,t['soft']),ib('eyeoff','Hide value',t,c=t['soft']),g=4),h=56)],t)
R['env']=lambda t: pn('Environment',evs(t)+eadd(t),t,back='r-info',acts='')
R['envx']=lambda t: pn('Environment',evs(t)+eadd(t,'PAY_REGION','cn-north','PAY_REGION is already there'),t,back='r-info',acts='')
R['env0']=lambda t: pn('Environment',eadd(t).replace('padding: 16px 12px 0','padding: 0 12px 0'),t,back='r-info',acts='')
fa=lambda t: ib('code','Source',t)+ib('copy','Copy',t)+ib('more','More',t)+G(ib('x','Close',t,c=t['soft']),'c-done')
def tree(t): return ''.join(G(f'<button type="button" class="row" style="{RESET} width: 100%; height: 36px; padding: 0 12px 0 {12+p*26}px; border-radius: 9999px; display: flex; align-items: center; gap: 10px;{" background: "+t["sel"]+";" if s else ""}">{ic(i)}<span>{n}</span></button>','r-doc') for n,i,p,s in [('docs','folder',0,0),('限流方案.md','file',1,1),('对账流程.md','file',1,0),('src','folder',0,0),('test','folder',0,0),('README.md','file',0,0)])
R['files']=lambda t: pn('Files',srch('','Search files',t)+tree(t),t)
R['filesx']=lambda t: pn('Files',f'<div style="height: 100%; display: flex; flex-direction: column">{srch("部署","Search files",t)}<div style="flex: 1; min-height: 0">{empty(t,"search","No matches")}</div></div>',t)
R['files0']=lambda t: pn('Files',empty(t,'folder','This folder is empty'),t)
R['fileserr']=lambda t: pn('Files',empty(t,'','Can’t open pay-gateway',G(bt('Try again','sec',t),'r-files'),'ink'),t)
R['doc']=lambda t: pn('限流方案.md',f'<div style="padding: 0 12px; line-height: 26px"><h4 style="margin: 0; font-size: 15px; font-weight: 600">限流方案</h4><p style="margin: 4px 0 0">失败结果只缓存 60 秒，恢复以后立刻重新探活。</p><h4 style="margin: 20px 0 0; font-size: 15px; font-weight: 600">为什么</h4><p style="margin: 4px 0 0">现在是 10 分钟，抖动以后会长时间挡住重试。</p><h4 style="margin: 20px 0 0; font-size: 15px; font-weight: 600">怎么改</h4><ul style="margin: 4px 0 0; padding-left: 20px"><li>按厂商拆开额度窗口</li><li>失败缓存 60 秒</li><li>恢复后立刻探活</li></ul></div>',t,acts=fa(t))
R['nopv']=lambda t: pn('回调数据.sqlite',empty(t,'file','Can’t preview this file',bt('Open','sec',t)),t)
R['docx']=lambda t: pn('限流方案.md',empty(t,'','This file was moved or deleted',c='ink'),t)
R['docload']=lambda t: pn('限流方案.md',f'<div style="height: 100%; display: grid; place-items: center">{m_load(t["ink"],28)}</div>',t)
tx=lambda t: f'{soft("~/code/pay-gateway",t)} pnpm test:related\n\n  retry.test.ts   3 passed\n  settle.test.ts  8 passed\n\n{soft("~/code/pay-gateway",t)} <span style="display: inline-block; width: 8px; height: 17px; background: {t["ink"]}; vertical-align: -3px"></span>'
trm=lambda t,x,ft='': pn('pay-gateway',f'<div style="padding: 0 12px; font-family: {MONO}; font-size: 14px; line-height: 24px; white-space: pre-wrap">{x}</div>',t,acts=ib('eraser','Clear',t)+ib('stop','Stop',t)+G(ib('x','Close',t,c=t['soft']),'c-done'),ft=ft)
R['term']=lambda t: trm(t,tx(t))
R['texit']=lambda t: trm(t,f'{soft("~/code/pay-gateway",t)} pnpm dev\n\n  listening on 8787',f'<div style="padding: 0 16px 20px">{endb(t,"The terminal closed",G(bt("Restart","sec",t),"r-term"))}</div>')
R['termx']=lambda t: pn('Terminal',empty(t,'','Couldn’t open a terminal',G(bt('Try again','sec',t),'r-term'),'ink'),t)
R['tswitch']=lambda t: trm(t,tx(t),f'<div style="padding: 0 16px 20px">{endb(t,"End this shell to switch folders?",pair(t,"Cancel","End","r-term","r-term","dan"),nar=True)}</div>')
side_=lambda t,body,tray='',ph='Ask on the side',title='限流方案的几个疑问',**k: pn(title,f'<div style="height: 100%; box-sizing: border-box; padding: 0 12px; display: flex; flex-direction: column; justify-content: flex-end; gap: 16px; line-height: 26px">{body}</div>',t,acts=G(ib('down','Side chats',t),'m-side')+G(ib('x','Close',t,c=t['soft']),'c-done'),ft=f'<div style="padding: 4px 16px 20px">{comp(t,ph=ph,model=False,tray=tray,**k)}</div>')
S1=lambda t: say("60 秒会不会太短？",t)+P1("不会。探活每 10 秒一次，60 秒够它确认 6 次。")
R['side']=lambda t: side_(t,S1(t))
R['side0']=lambda t: side_(t,'',title='Side chat',caret=True,edge=True)
R['sidesend']=lambda t: side_(t,S1(t),tray=strip('Send this chat to 星桥支付?',t,pair(t,'Not now','Send','c-side','c-side'),close=False,nar=True))
# ================= windows on top =================
O={}
ck=lambda b,x,to: b.replace(f'aria-label="{x}" class="ib"',f'data-go="{to}" aria-label="{x}" class="ib"',1)
def dl(d_,no='c-done',ok='c-fresh'):
    d_=ck(d_,'Close',no);i=d_.rfind('<button type="button"');return d_[:i]+d_[i:].replace('<button type="button"',f'<button type="button" data-go="{ok}"',1)
def cf(h,no,ok,a='c-done',b='c-done'): return glab(glab(h,no,a),ok,b)
O['new']=lambda t: dl(pm(t),ok='d-new2')
O['new2']=lambda t: dl(pm(t,'星桥支付',MEM,'on',folder='pay-gateway',caret=1),ok='d-busy')
def anch(x,pop,left,up=True): return f'<div style="position: relative">{x}<div style="position: absolute; left: {left}px; {"bottom: 68px" if up else "top: calc(100% - 12px)"}; z-index: 2">{pop}</div></div>'
CM=lambda t: menu([mrow('MacBook Pro',t,True),mrow('Studio Mac',t,hov=True),mrow('Tokyo Mini',t,right='Offline',off=True)],t,240)
O['newc']=lambda t: anch(dl(pm(t,'星桥支付',MEM,'on',folder='pay-gateway',op='c',caret=9)),CM(t),24)
O['long']=lambda t: dl(pm(t,'checkout-backend-migration-and-review-2026','',err='Keep the name under 40 characters'))
O['busy']=lambda t: ck(pm(t,'星桥支付',MEM,'busy',folder='pay-gateway'),'Close','c-done')
O['fail']=lambda t: dl(pm(t,'星桥支付',MEM,'on',folder='pay-gateway',caret=9,err='Not created, MacBook Pro didn’t answer'),ok='d-busy')
O['trig']=lambda t: dl(tr(t),ok='r-trig')
O['trig2']=lambda t: dl(tr(t,'每日对账','核对昨天的退款，有差额就列出来。',st='on',caret=1),ok='r-trig')
O['role']=lambda t: dl(role(t),ok='r-role')
O['role2']=lambda t: dl(role(t,'reviewer','Reviewing PRs','先看改动会不会丢数据，再看命名。','on',caret=2),ok='r-role')
O['session']=lambda t: cf(confirm(t,'Start a new session? 星桥支付 hands over its notes first, and your chat stays.','Cancel','New session','pri'),'Cancel','New session',b='c-fresh')
O['archive']=lambda t: cf(confirm(t,'Archive 星桥支付? Everything it’s running stops. You can bring it back for 7 days.','Cancel','Archive'),'Cancel','Archive',b='l-arch')
O['delete']=lambda t: cf(confirm(t,'Delete wt-4821? It’s 1.2 GB, and its branch was never merged.','Cancel','Delete',extra=f'<div style="min-height: 36px; margin: -8px 0; display: flex; align-items: center; gap: 12px"><span style="flex: 1">Delete the branch too</span>{swt(True,t,"Delete the branch too")}</div>'),'Cancel','Delete','s-resources','s-resources')
CG=('Cancel 退款流程重构? The steps it hasn’t started won’t run.','Keep going','Cancel it')
O['graph']=lambda t: cf(confirm(t,*CG),'Keep going','Cancel it','r-graph','r-work')
O['cbusy']=lambda t: confirm(t,*CG,st='busy')
O['cerr']=lambda t: cf(confirm(t,'Not canceled, MacBook Pro didn’t answer.','Close','Try again'),'Close','Try again','r-graph','d-cbusy')
O['discard']=lambda t: cf(confirm(t,'Discard your changes to 回复习惯.md?','Keep editing','Discard'),'Keep editing','Discard','r-edit','r-mem')
dkb=lambda *x: f'<span style="height: 48px; padding: 0 8px; border-radius: 9999px; background: #2e2e2e; color: #ededed; display: inline-flex; align-items: center; gap: 2px">{"".join(x)}</span>'
def light(x,t,tail=''):
    d=dict(D_)
    return f'<div style="position: absolute; inset: 0; background: #0c0c0c; color: #ededed; display: grid; place-items: center">{x}<span style="position: absolute; left: 20px; top: 16px; height: 36px; display: flex; align-items: center">退款页.png</span><span style="position: absolute; right: 12px; top: 16px">{G(ib("x","Close",d,s=36),"c-rich")}</span>{tail}</div>'
def dock():
    d=dict(D_);return f'<div style="position: absolute; left: 0; right: 0; bottom: 20px; display: flex; justify-content: center; gap: 8px">{dkb(ib("minus","Zoom out",d),"""<span style="min-width: 52px; text-align: center">86%</span>""",ib("plus","Zoom in",d),ib("expand","Fit",d))}{dkb(ib("download","Download",d),ib("folder","Show in Finder",d),ib("external","Open",d))}</div>'
O['image']=lambda t: light(pic(D_,460,290,1,16),t,dock())
O['imgx']=lambda t: light(f'<div style="height: 200px">{empty(D_,"","Can’t open 退款页.png",G(bt("Try again","sec",D_),"d-image"),"ink")}</div>',t)
O['imgload']=lambda t: light(m_load('#ededed',28),t)
# popovers hung on the window itself
def at(x,st): return f'<div style="position: absolute; {st}; z-index: 6">{x}</div>'
wmenu=lambda t: menu([G(mrow('Details',t),'r-facts'),mrow('View graph',t),mrow('Rename',t,hov=True),mrow('Stop',t),G(mrow('End',t),'r-ended')],t,200)
smenu=lambda t: menu([mrow('限流方案的几个疑问',t,True),mrow('退款规则怎么定',t,hov=True),hl_(t,'8px 16px'),G(mrow('New side chat',t),'z-side')],t,260)
def tipb(x,t): return f'<span style="height: 32px; padding: 0 12px; border-radius: 10px; background: {t["ink"]}; color: {t["base"]}; display: inline-flex; align-items: center; white-space: nowrap">{x}</span>'
