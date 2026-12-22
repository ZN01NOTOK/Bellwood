# ---- 3 cards ----
OPB=lambda t: t['base'] if t is A else t['sel']      # clickable pill on a grey card
WRB=lambda t: t['sel'] if t is A else t['base']      # place to write on a grey card
def opr(L,x,t=A,rec=False,st=''):
    bg={'':OPB(t),'hover':t['sel'] if t is A else t['press'],'chosen':OPB(t),'busy':OPB(t)}.get(st,'transparent')
    c=t['dis'] if st in('off','no') else t['ink']
    tail={'chosen':IK.ui('check'),'busy':SPIN(t['soft'])}.get(st,small('Recommended',t['soft']) if rec and st not in('no',) else '')
    return f'<button type="button"{" disabled" if st in("off","no","chosen","busy") else ""} style="{BASE} width: 100%; min-height: 36px; padding: 6px 16px 6px 12px; border-radius: 18px; background: {bg}; color: {c}; display: flex; align-items: flex-start; gap: 8px; font-size: 14px; line-height: 24px; text-align: left"><span style="width: 16px; flex: none; text-align: center; font-size: 12px; font-weight: 600; color: {c if st in("off","no") else t["soft"]}">{L}</span><span style="flex: 1; min-width: 0">{x}</span><span style="flex: none; height: 24px; display: flex; align-items: center">{tail}</span></button>'
def rpl(t=A,v='',st='',ph='Reply or add a note…'):
    on=bool(v) and st!='off'
    btn=f'<button type="button" aria-label="Send"{"" if on else " disabled"} style="{BASE} padding: 0; width: 28px; height: 28px; flex: none; border-radius: 9999px; display: grid; place-items: center; background: {F["blue"] if on else "transparent"}; color: {"#ffffff" if on else t["dis"]}">{SPIN(t["dis"]) if st=="busy" else IK.ui("up")}</button>'
    ring=f' box-shadow: inset 0 0 0 1px {t["edge"]};' if st=='focus' else ''
    return f'<div style="min-height: 36px; box-sizing: border-box; padding: 4px 4px 4px 16px; border-radius: 18px; background: {WRB(t)};{ring} display: flex; align-items: flex-end; gap: 8px"><textarea aria-label="Your reply" placeholder="{ph}" rows="1" style="{BASE} --ph: {t["soft"] if st!="off" else t["dis"]}; cursor: text; flex: 1; min-width: 0; height: 28px; padding: 4px 0; resize: none; outline: none; overflow: hidden; font-size: 14px; line-height: 20px; color: {t["ink"] if st!="off" else t["dis"]}">{v}</textarea>{btn}</div>'
def dcd(q,ps,mid='',foot='',t=A,src='',w='100%'):
    """decision card: 20 all round, 16 between blocks"""
    tt=f'<h4 style="margin: 0; font-size: 15px; font-weight: 600; line-height: 24px; text-wrap: pretty">{q}</h4>' if q else ''
    tx=''.join(tp(p_,t['soft'],14,22) for p_ in ps)
    return f'<article style="width: {w}; box-sizing: border-box; padding: 18px 20px 20px; border-radius: 24px; background: {t["sunken"]}; color: {t["ink"]}; display: flex; flex-direction: column; gap: 16px; text-align: left"><div style="display: flex; flex-direction: column; gap: 4px">{src}{tt}{tx}</div>{mid}{foot}</article>'
grp=lambda *x: f'<div role="group" aria-label="Options" style="display: flex; flex-direction: column; gap: 4px">{"".join(x)}</div>'
DQ='上游失败结果缓存多久？';DP=['网络闪断目前复用 10 分钟的缓存，会长时间挡住重试。缩短以后恢复更快，但会多打几次上游。']
DO=['缩短到 60 秒','保持 10 分钟','改成 5 分钟，另加手动清缓存的按钮']
def dops(t=A,sts=('','','')): return grp(*[opr('ABC'[i],DO[i],t,i==0,sts[i]) for i in range(3)])
chp=lambda nm,t=A,bg=None,k='file': f'<button type="button" style="{BASE} height: 32px; max-width: 100%; padding: 0 12px; border-radius: 9999px; background: {bg or OPB(t)}; color: {t["ink"]}; display: inline-flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px">{IK.ui(k)}<span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{nm}</span></button>'
def thumb(w=112,h=72,t=A,v=0,play=False):
    c=t['press'];d=t['edge']
    art=[f'<rect x="10" y="12" width="{w-20}" height="8" rx="4" fill="{d}"></rect><rect x="10" y="28" width="{(w-26)//2}" height="{h-40}" rx="6" fill="{d}"></rect><rect x="{10+(w-26)//2+6}" y="28" width="{(w-26)//2}" height="{h-40}" rx="6" fill="{d}"></rect>',f'<path d="M10 {h-14}L{w*.35:.0f} {h*.42:.0f}L{w*.6:.0f} {h*.66:.0f}L{w-10} {h*.25:.0f}" fill="none" stroke="{d}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"></path>'][v]
    pl=f'<span aria-hidden="true" style="position: absolute; inset: 0; margin: auto; width: 32px; height: 32px; border-radius: 9999px; background: #ffffff; color: {A["ink"]}; display: grid; place-items: center">{IK.ui("play")}</span>' if play else ''
    return f'<button type="button" aria-label="Preview" style="{BASE} position: relative; padding: 0; width: {w}px; height: {h}px; flex: none; border-radius: 12px; overflow: hidden; background: {c}"><svg aria-hidden="true" viewBox="0 0 {w} {h}" style="display: block; width: {w}px; height: {h}px">{art}</svg>{pl}</button>'
srcl=lambda pm,dev='',tm='14:02',off=False,t=A: f'<div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px; font-size: 12px; line-height: 16px; color: {t["soft"]}"><button type="button" style="{BASE} padding: 0; font-size: 12px; line-height: 16px; font-weight: 500; color: {t["ink"]}">{pm}</button>{f"<span>{dev}</span>" if dev else ""}{f"""<span style="color: {t["soft"]}">Offline</span>""" if off else ""}<span style="margin-left: auto; font-variant-numeric: tabular-nums">{tm}</span></div>'
nte=lambda x,t=A: f'<div style="min-height: 36px; box-sizing: border-box; padding: 6px 16px 6px 12px; border-radius: 18px; background: {OPB(t)}; display: flex; align-items: flex-start; gap: 8px; font-size: 14px; line-height: 24px"><span style="width: 16px; height: 24px; flex: none; display: grid; place-items: center; color: {t["soft"]}">{IK.ui("edit")}</span><span style="flex: 1; min-width: 0">{x}</span></div>'
uns=lambda x,t=A: f'<div style="padding: 12px 8px 12px 16px; border-radius: 18px; background: {OPB(t)}; display: flex; align-items: flex-start; gap: 8px"><div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px"><span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">Unsent reply</span><span style="line-height: 22px">{x}</span></div>{icb("copy","Copy",t)}{icb("x","Dismiss",t)}</div>'
q_=lambda *a,**k: dcd(DQ,DP,*a,**k)
CD=[('等你选',q_(dops(),rpl()),'点选项就直接回答。也可以写一句话。'),
 ('深色',q_(dops(B),rpl(B),t=B),'能点的比卡片亮，能写的比卡片暗。'),
 ('鼠标移到选项上',q_(dops(A,('hover','','')),rpl()),'只加深这一行。'),
 ('写了回复',q_(dops(),rpl(v='先按 60 秒上线，观察一周再说。',st='focus')),'有字以后，发送按钮才变蓝。'),
 ('正在发送',q_(dops(A,('busy','off','off')),rpl(st='off')),'转圈在你点的那一行，别的都锁住。'),
 ('没发出去',q_(dops(),tp('Can’t reach the daemon. Check that it’s running',T['red'])+rpl()),'选项恢复原样，可以再点。'),
 ('已经选了',q_(dops(A,('chosen','no','no'))),'留下选中的，其他变灰，输入框收起。'),
 ('已经写了回复',q_(grp(opr('A',DO[0],A,False,'no'),opr('B',DO[1],A,False,'no'),opr('C',DO[2],A,False,'no'),nte('先按 60 秒上线，观察一周再说。'))),'你写的话排在选项下面。'),
 ('已经关闭，之前写的还在',q_(dops(A,('no','no','no')),small('Closed')+uns('先按 60 秒上线，观察一周再说。')),'没发出去的字给你留着，可以复制走。'),
 ('带文件和截图',dcd('新的退款页可以上线吗？',['改动都在这份方案里，两张截图是改前和改后。'],f'<div style="display: flex; flex-direction: column; gap: 8px; align-items: flex-start">{chp("退款页改版方案.md")}<div style="display: flex; gap: 8px">{thumb()}{thumb(v=1)}{thumb(play=True)}</div></div>',grp(opr('A','上线',A,True),opr('B','先不上'))+rpl()),'文件和截图放在说明和选项中间。'),
 ('只能写回复',dcd('退款原因要给用户看哪几个字段？',['现在接口会返回原因码、中文说明和处理人。'],'',rpl()),'没有选项时，只有输入框。'),
 ('Router 里的卡片',dcd(DQ,DP,dops(A,('off','off','off')),rpl(st='off'),src=srcl('星桥支付','Studio Mac','14:02',True)),'多一行来源。电脑离线时整张锁住。')]
grid2=lambda L: '<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 40px 24px; align-items: start">'+''.join(top(l,(f'<div style="padding: 16px; border-radius: 28px; background: {B["base"]}">{x}</div>' if 'background: #262626' in x[:260] else x),nt) for l,x,nt in L)+'</div>'
j1=sec3('决策卡',grid2(CD),'白色的能点，深一点的能写。四周 20，块和块之间 16，选项之间 4。')
AB=lambda no,ok,t=A,s1='',s2='': f'<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px">{bx(no,"wht",t,36,0,s1)}{bx(ok,"pri",t,36,0,s2)}</div>'
fct=lambda *x,t=A: f'<div style="display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12px; line-height: 16px; color: {t["soft"]}; font-variant-numeric: tabular-nums">{"".join(f"<span style=&quot;display: flex; align-items: center; gap: 4px&quot;>{y}</span>" for y in x)}</div>'.replace('&quot;','"')
stl=lambda k,x,sb='',t=A: f'<div role="status" style="min-height: 24px; display: flex; align-items: center; gap: 8px">{k}<span style="font-weight: 500">{x}</span>{small(sb,t["soft"]) if sb else ""}</div>'
SBP=['It could read files across your disk, including Bellwood’s state folder and credentials. This lasts until the Worker ends.']
cmdb=lambda x,t=A: f'<div style="padding: 4px 4px 4px 16px; border-radius: 18px; background: {WRB(t)}; display: flex; align-items: center; gap: 8px"><span style="flex: 1; min-width: 0">{mono(x,t["ink"],14,20)}</span>{icb("copy","Copy",t,28)}</div>'
AC=[('不用外层沙箱运行，等你批',dcd('Let 修复回调重复扣款 run without the outer sandbox?',SBP,'',AB('Reject','Approve this run')),'标题写清楚谁要做什么。'),
 ('已经批了',dcd('Let 修复回调重复扣款 run without the outer sandbox?',SBP,'',stl(g('done',A),'Approved','14:02')),'按钮换成一行结果。'),
 ('操作电脑上的应用，等你批',dcd('Let 点一遍退款流程 control Safari?',['It can see and click everything in this app, including pages you’re signed in to.'],fct(IK.ui('clock')+'4:32 left','High risk','com.apple.Safari'),AB('Deny','Allow for this run')),'过时不批就自动作废，剩余时间写在说明下面。'),
 ('时间到了',dcd('Let 点一遍退款流程 control Safari?',['It can see and click everything in this app, including pages you’re signed in to.'],'',stl('','Expired','14:07')),'没有图标，因为既没成功也没失败。'),
 ('服务商没登录，要你去登录',dcd('Codex isn’t signed in on Studio Mac',['Run this in a terminal on that computer, then come back.'],cmdb('codex login'),bx('Done','pri',A,36,0,w=' width: 100%;')),'命令可以直接复制。'),
 ('查过了，还是没登录',dcd('Codex isn’t signed in on Studio Mac',['Run this in a terminal on that computer, then come back.'],cmdb('codex login'),tp('Still not signed in. Checked 14:06',T['red'])+bx('Done','pri',A,36,0,w=' width: 100%;')),'写明刚查过，不会以为按钮坏了。')]
j2=sec3('审批和卡住，用同一张卡',grid2(AC),'选项换成左右两个按钮，左边拒绝，右边同意。')
DET['DtCard']=lambda h: bd('需要你回应的卡片',[j1,j2],h)
