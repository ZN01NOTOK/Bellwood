# ---- 4 conversation bits + worker end ----
CT=lambda t,x,c='',st='': f'<p style="margin: 0; font-size: 15px; line-height: 24px;{" color: "+c+";" if c else ""} text-wrap: pretty; overflow-wrap: anywhere;{st}">{x}</p>'
mrow=lambda tm='14:20',t=A,done=False: f'<div style="display: flex; align-items: center; gap: 4px; margin-left: -8px; font-size: 12px; line-height: 16px; color: {t["soft"]}; font-variant-numeric: tabular-nums">{icb("check" if done else "copy","Copied" if done else "Copy",t,color=t["soft"])}{tm}</div>'
prg=lambda x,tm='',t=A,chev='right',live=False: f'<div style="display: flex; align-items: center; gap: 8px; min-height: 24px; color: {t["soft"]}">{SPIN(t["soft"]) if live else ""}<span>{x}</span>{f"""<span style="font-variant-numeric: tabular-nums">{tm}</span>""" if tm else ""}{IK.ui(chev) if chev else ""}</div>'
def cmpr(ph,t=A,v='',mid='',right='',send='off',extra='',st='',foot='',lines=1):
    """composer: 28 radius, text row, then tools"""
    sb={'off':(t['hover'] if t is A else t['sel'],t['dis'],'up'),'on':(F['blue'],'#ffffff','up'),'stop':(t['ink'],t['base'],'stopf'),'busy':(t['hover'] if t is A else t['sel'],t['dis'],'')}[send]
    ic_='<svg aria-hidden="true" viewBox="0 0 16 16" style="width: 16px; height: 16px; display: block"><rect x="4" y="4" width="8" height="8" rx="2" fill="currentColor"></rect></svg>' if sb[2]=='stopf' else SPIN(t['dis']) if sb[2]=='' else IK.ui(sb[2])
    btn=f'<button type="button" aria-label="{"Stop" if send=="stop" else "Send"}"{" disabled" if send in("off","busy") else ""} style="{BASE} padding: 0; width: 32px; height: 32px; flex: none; border-radius: 9999px; display: grid; place-items: center; background: {sb[0]}; color: {sb[1]}">{ic_}</button>'
    ring=f'inset 0 0 0 2px {t["ink"]}' if st=='focus' else f'inset 0 0 0 1px {t["edge"]}' if st=='type' else f'inset 0 0 0 1px {RIM(t)}'
    off=st=='off'
    return f'<div style="box-sizing: border-box; border-radius: 28px; padding: 12px; background: {t["sunken"] if off else t["base"]}; box-shadow: {ring if not off else "none"}; color: {t["ink"]}; display: flex; flex-direction: column; gap: 8px; text-align: left">{extra}<textarea aria-label="Message" placeholder="{ph}"{" disabled" if off else ""} style="{BASE} --ph: {t["soft"]}; cursor: text; display: block; width: 100%; height: {24*lines+8}px; padding: 4px 8px; resize: none; outline: none; font-size: 15px; line-height: 24px; color: {t["ink"]}">{v}</textarea><div style="display: flex; align-items: center; gap: 8px">{icb("plus","Add files",t,color=t["dis"] if off else "")}<span style="flex: 1; min-width: 0">{mid}</span>{right}{btn}</div>{foot}</div>'
def endb(k,title,sub_,act='View reports',t=A,draft='',files=(),lines=0):
    lead={'done':g('done',t),'fail':g('fail',t),'flag':IK.ui('alert'),'file':IK.ui('file')}.get(k,'')
    al_='align-self: flex-start; ' if sub_ else ''
    row=f'<div role="status" style="min-height: 48px; box-sizing: border-box; padding: 6px 8px 6px 20px; display: flex; align-items: center; gap: 8px">{f"""<span style="{al_}height: 20px; display: grid; place-items: center">{lead}</span>""" if lead else ""}<div style="flex: 1; min-width: 0; display: flex; flex-direction: column"><span style="font-weight: 500">{title}</span>{f"""<span style="font-size: 12px; line-height: 16px; color: {t["soft"]}; font-variant-numeric: tabular-nums">{sub_}</span>""" if sub_ else ""}</div>{bx(act,"wht",t) if act else ""}</div>'
    top_=''
    if draft or files:
        cl=f' max-height: {22*lines}px; overflow: auto; scrollbar-width: none;' if lines else ''
        top_=f'<div style="padding: 16px 8px 12px 20px; display: flex; align-items: flex-start; gap: 8px"><div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px"><span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">Not sent</span>{f"""<div style="line-height: 22px; white-space: pre-wrap; overflow-wrap: anywhere;{cl}">{draft}</div>""" if draft else ""}{f"""<div style="display: flex; flex-wrap: wrap; gap: 4px; margin: 4px 0 0 -4px">{"".join(chp(f_,t) for f_ in files)}</div>""" if files else ""}</div>{icb("copy","Copy",t) if draft else ""}</div><div style="height: 1px; margin: 0 20px; background: {t["press"]}"></div>'
    return f'<div style="border-radius: 24px; background: {t["sunken"]}; color: {t["ink"]}; text-align: left">{top_}{row}</div>'
def wpan(k,title,body,bottom,t=A,h=528,lab=''):
    st_=f'<span style="flex: none; display: grid; place-items: center">{g(k,t)}</span>' if k else ''
    hd_=f'<div style="height: 44px; flex: none; box-sizing: border-box; padding: 0 12px; display: flex; align-items: center; gap: 4px">{icb("back","Back to work",t)}{st_}<h4 style="margin: 0 0 0 {4 if k else 0}px; flex: 1; min-width: 0; font-size: 15px; font-weight: 600; line-height: 20px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{title}{f"""<span style="margin-left: 8px; font-size: 12px; font-weight: 400; color: {t["soft"]}">{lab}</span>""" if lab else ""}</h4>{icb("more","More worker actions",t)}{icb("x","Close",t)}</div>'
    return f'<div style="height: {h}px; border-radius: 16px; box-shadow: 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; display: flex; flex-direction: column; overflow: hidden; text-align: left">{hd_}<div style="flex: 1; min-height: 0; padding: 8px 20px 24px; display: flex; flex-direction: column; justify-content: flex-end; gap: 16px">{body}</div><div style="flex: none; padding: 0 20px 20px; display: flex; flex-direction: column; gap: 8px">{bottom}</div></div>'
WT='修复回调重复扣款'
wb1=lambda t: f'<div style="display: flex; flex-direction: column; gap: 4px">{CT(t,"网关重试时，同一笔退款会扣两次。先复现，再修，补上测试。",t["soft"])}</div>'
wb2=lambda t,tm='14:20': f'<div style="display: flex; flex-direction: column; gap: 8px">{CT(t,"重复扣款来自回调重试没有去重。已经用退款单号做幂等键，同一笔只处理一次，补了 3 个测试，全部通过。")}<div>{prg("Worked for 12m","",t)}{mrow(tm,t)}</div></div>'
ctx=[('还在干活',wpan('run',WT,wb1(A)+f'<div style="display: flex; flex-direction: column; gap: 8px">{CT(A,"已经复现：同一个退款单号收到两次回调，扣了两次。")}{prg("Running command","12s",A)}</div>',cmpr(f'Message {WT}…',send='stop')),'可以发话，也可以停下来。'),
 ('交了报告，还没收工',wpan('run',WT,wb1(A)+wb2(A),endb('done','Reported','14:20')+cmpr(f'Message {WT}…')),'结果框贴在输入框上面，还能继续说。'),
 ('收工了',wpan('done',WT,wb1(A)+wb2(A),endb('done','Reported','Ended 14:32')),'输入框收起，结果框留在原来的位置。')]
g3=lambda L,gap=32: f'<div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: {gap}px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in L)+'</div>'
e1=sec3('同一个位置，三个阶段',g3(ctx),'结果框高 48，左边是结果和时间，右边一个按钮。')
OUT=[('正常交了报告',endb('done','Reported','Ended 14:32'),'只有做完了才打绿勾。'),('审查过了，但没核对过',endb('file','Review not verified','Ended 14:32'),'不打勾，避免当成已经确认。'),('有情况，要 PM 看',endb('flag','Flagged for PM','Ended 14:32'),'PM 会处理，不占用你的蓝色图标。'),
 ('放弃了',endb('fail','Gave up','Ended 14:32'),'放弃的原因在报告里。'),('审查没通过',endb('fail','Reported review failure','Ended 14:32'),'哪里没过，写在报告里。'),('中途出错',endb('fail','Turn failed','Ended 14:32'),'最后一步没做完。'),
 ('工作区没建起来',endb('fail','Worktree setup failed','Ended 14:32',''),'没有报告，就不放按钮。'),('没交报告就结束',endb('','Worker ended','14:32',''),'没有图标，因为不知道结果。'),('侧聊结束',endb('','Side chat ended','14:32',''),'侧聊不交报告。')]
e2=sec3('每一种结果',g3(OUT),'')
DR='再确认一下：60 秒的缓存会不会影响支付回调？另外，恢复探活以后，旧缓存要不要立刻清掉？'
e3=sec3('你还有话没发出去',g3([('写了一半',endb('done','Reported','Ended 14:32',draft=DR),'字留在结果上面，可以复制走。'),('字很多',endb('done','Reported','Ended 14:32',draft=DR+'\n\n还有，测试环境的网关最近两天超时变多，跑测试前先看一下是不是同一个原因。如果是，就一起修；如果不是，单独开一个任务。',lines=4),'最多显示 4 行，里面可以滚动。'),('还带着文件',endb('done','Reported','Ended 14:32',draft='按这份再对一遍。',files=['退款规则.md','回调日志.txt']),'文件名也留着。')]))
note_=lambda x,t=A: f'<div role="status" style="padding: 12px 16px; border-radius: 16px; background: {t["sunken"]}; display: flex; align-items: flex-start; gap: 8px; color: {t["soft"]}"><span style="height: 22px; display: grid; place-items: center">{IK.ui("info")}</span>{tp(x,t["soft"],14,22)}</div>'
clr=f'<div style="display: flex; flex-direction: column; gap: 20px">{note_("Conversation cleared. Finished Workers keep their conversations for up to 14 days, and only the latest 300.")}<div>{CT(A,"重复扣款来自回调重试没有去重。已经用退款单号做幂等键，同一笔只处理一次，补了 3 个测试，全部通过。")}{mrow("12/02 14:20")}</div></div>'
strip=lambda a,b,t=A: f'<div role="alert" style="padding: 12px 16px; border-radius: 16px; background: {t["s"]["red"]}; color: {t["ink"]}; display: flex; align-items: flex-start; gap: 8px"><span style="height: 22px; display: grid; place-items: center">{g("fail",t)}</span><span style="line-height: 22px"><span style="font-weight: 500">{a}</span> {b}</span></div>'
ctx2=[('旧对话清理以后',wpan('done',WT,clr+'<span style="flex: 1"></span>',endb('done','Reported','Ended 12/02 14:20')),'对话没了，报告还在。'),
 ('最后一步出错',wpan('fail',WT,wb1(A)+CT(A,'正在跑支付模块的测试。')+strip('Turn failed','Codex is out of quota.'),endb('fail','Turn failed','Ended 14:32')),'错误写在对话末尾，不只写在结果框里。'),
 ('深色',wpan('done',WT,wb1(B)+wb2(B),endb('done','Reported','Ended 14:32',t=B),t=B),'尺寸一样，只换颜色。')]
e4=sec3('另外几种样子',g3(ctx2))
DET['DtWorker']=lambda h: bd('Worker 收工框',[e1,e2,e3,e4],h)
