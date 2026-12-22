# ==== every small surface, all states ====
FSH=lambda t: '0 0 0 1px rgb(0 0 0 / 0.05), 0 12px 32px rgb(0 0 0 / 0.14)' if t is A else f'0 0 0 1px {B["sel"]}, 0 12px 32px rgb(0 0 0 / 0.4)'
SFC=lambda t: t['base'] if t is A else t['sunken']          # floating surface
GRY=lambda t: t['sel'] if t is A else t['press']            # grey button
SPIN=lambda c,s=16: f'<svg class="spin" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="{c}" stroke-width="1.5" stroke-linecap="round" style="width: {s}px; height: {s}px; flex: none; display: block"><path d="M8 1.750a6.250 6.250 0 1 1-6.250 6.250"></path></svg>'
def bx(x,k='sec',t=A,h=32,px=None,st='',w='',lead=''):
    """one button: pri sec dan txt; states off busy hover press focus"""
    px=px if px is not None else (20 if h==36 else 12)
    bg={'pri':F['blue'],'sec':GRY(t),'dan':F['red'],'txt':'transparent','wht':t['base'] if t is A else t['sel']}[k];c='#ffffff' if k in('pri','dan') else t['ink']
    if st=='off': bg,c=('transparent' if k=='txt' else t['hover']),t['dis']
    if st=='hover': bg={'pri':T['blue'],'sec':t['press'],'dan':T['red'],'txt':t['hover'],'wht':t['sel'] if t is A else t['press']}[k]
    if st=='busy':
        return f'<button type="button" disabled aria-label="{x}" aria-busy="true" style="{BASE} position: relative; height: {h}px; padding: 0 {px}px; flex: none; border-radius: 9999px; background: {bg}; color: {c}; font-size: 14px; line-height: 20px; font-weight: 500; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 8px;{w}">{lead}<span aria-hidden="true" style="visibility: hidden">{x}</span><span style="position: absolute; inset: 0; display: grid; place-items: center">{SPIN(c)}</span></button>'
    return f'<button type="button"{" disabled" if st in("off","busy") else ""} style="{BASE} height: {h}px; padding: 0 {px}px; flex: none; border-radius: 9999px; background: {bg}; color: {c}; font-size: 14px; line-height: 20px; font-weight: 500; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 8px;{" outline: 2px solid "+t["ink"]+"; outline-offset: 2px;" if st=="focus" else ""}{w}">{lead}{x}</button>'
def tp(x,c='',s=14,lh=20,w=400,st=''): return f'<p style="margin: 0; font-size: {s}px; line-height: {lh}px; font-weight: {w};{" color: "+c+";" if c else ""} text-wrap: pretty; overflow-wrap: anywhere;{st}">{x}</p>'
def dlg(title,paras,acts,t=A,w=360,extra='',err='',split=True,x_=False):
    """dialog: 20 above (text carries 6 of its own), 24 elsewhere, 20 before the buttons"""
    hd=f'<h4 style="margin: 0; flex: 1; min-width: 0; font-size: 16px; font-weight: 600; line-height: 24px; overflow-wrap: anywhere">{title}</h4>'
    if x_: hd=f'<div style="display: flex; align-items: center; gap: 8px; margin: -4px -8px -4px 0">{hd}{icb("x","Close",t)}</div>'
    ft=f'<div style="display: {"grid; grid-template-columns: repeat("+str(len(acts))+", minmax(0, 1fr))" if split else "flex; justify-content: flex-end"}; gap: 8px">{"".join(acts)}</div>' if acts else ''
    body=''.join(tp(p_,t['soft']) for p_ in paras)
    return f'<div role="alertdialog" aria-label="{title}" style="width: {w}px; max-width: 100%; box-sizing: border-box; padding: 20px 24px 24px; border-radius: 24px; background: {SFC(t)}; color: {t["ink"]}; box-shadow: {FSH(t)}; display: flex; flex-direction: column; gap: 20px; text-align: left"><div style="display: flex; flex-direction: column; gap: 8px">{hd}{body}{extra}{tp(err,t["t"]["red"]) if err else ""}</div>{ft}</div>'
D2=lambda no,ok,k='dan',t=A,s1='',s2='': [bx(no,'sec',t,36,0,s1),bx(ok,k,t,36,0,s2)]
STG='#f1f1f1'
def stage(x,t=None,pad='40px 24px',st='',r_=16): return f'<div style="padding: {pad}; box-sizing: border-box; border-radius: {r_}px; background: {STG if t is None or t is A else B["base"]}; display: grid; place-items: center;{st}">{x}</div>'
def spec(name,x,note='',gap=12): return f'<div style="display: flex; flex-direction: column; gap: {gap}px; min-width: 0">{x}<div style="display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 500">{name}</span>{f"""<span style="color: {n["soft"]}">{note}</span>""" if note else ""}</div></div>'
def top(name,x,note='',gap=12): return f'<div style="display: flex; flex-direction: column; gap: {gap}px; min-width: 0"><div style="display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 600">{name}</span>{f"""<span style="color: {n["soft"]}">{note}</span>""" if note else ""}</div>{x}</div>'
mono=lambda x,c='',s=12,lh=16: f'<span style="font-family: {MONO}; font-size: {s}px; line-height: {lh}px;{" color: "+c+";" if c else ""} overflow-wrap: anywhere">{x}</span>'
# ---- 1 confirm dialogs ----
def OLD_(pad=20,g2=24,ts=18,bc='',blh=22,foot='',w=400,pt=None,marks=()):
    mk=''.join(f'<span aria-hidden="true" style="position: absolute; left: {l}px; top: {t_}px; width: {w_}px; height: {h_}px; background: {LB}; display: flex; align-items: center; justify-content: {al}; padding: 0 {8 if al!="center" else 0}px; box-sizing: border-box; font-size: 12px; line-height: 16px; font-weight: 500; color: {T["blue"]}">{lb}</span>' for l,t_,w_,h_,lb,al in marks)
    return f'<div style="position: relative; overflow: hidden; width: {w}px; padding: {pt or pad}px {pad}px {pad}px; box-sizing: border-box; border-radius: 24px; background: #ffffff; box-shadow: {FSH(A)}; display: flex; flex-direction: column; gap: {g2}px; text-align: left">{mk}<div style="position: relative; display: flex; flex-direction: column; gap: 8px"><h4 style="margin: 0; font-size: {ts}px; font-weight: 600; line-height: 24px">Archive project manager?</h4><p style="margin: 0; font-size: 14px; line-height: {blh}px;{" color: "+bc+";" if bc else ""} text-wrap: pretty">You can restore it within 7 days. After that, its chat and internal data are deleted for good.</p></div><div style="position: relative">{foot}</div></div>'
RT=lambda *a: f'<div style="display: flex; justify-content: flex-end; gap: 8px">{"".join(a)}</div>'
HF=lambda *a: f'<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px">{"".join(a)}</div>'
AR=['This stops its session, unfinished Workers and triggers. Your project folder stays untouched.','You can restore it within 7 days. After that, its chat and data are deleted for good.']
o1=OLD_(foot=RT(bx('Cancel','txt'),bx('Archive','dan')),marks=[(0,0,400,24,'26','flex-end'),(0,23,20,130,'20','center'),(20,91,360,29,'31','flex-end'),(380,23,20,130,'','center'),(0,152,400,20,'20','flex-end')])
o2=OLD_(24,20,18,'',20,RT(bx('Cancel','txt'),bx('Archive','dan')),pt=20,marks=[(0,0,400,24,'26','flex-end'),(0,23,24,122,'24','center'),(24,87,352,25,'25','flex-end'),(376,23,24,122,'','center'),(0,144,400,24,'24','flex-end')])
o3=OLD_(24,20,16,A['soft'],20,RT(bx('Cancel','txt'),bx('Archive','dan')),pt=20)
o4=OLD_(24,20,16,A['soft'],20,HF(*D2('Cancel','Archive')),w=360,pt=20)
o5=dlg('Archive 星桥支付?',AR,D2('Cancel','Archive'))
o6=dlg('Archive 星桥支付?',AR,D2('Cancel','Archive',t=B),t=B)
def stp(i,nm,x,note,t=None):
    hd_=f'<div style="display: flex; align-items: center; gap: 8px">{NUM(i) if i else ""}<span style="font-weight: 600">{nm}</span></div>'
    return f'<div style="display: flex; flex-direction: column; gap: 12px">{stage(x,t,"0 24px"," height: 288px;")}<div style="display: flex; flex-direction: column; gap: 4px">{hd_}<span style="color: {n["soft"]}">{note}</span></div></div>'
k1=sec3('归档弹窗改了四处','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px">'+stp(0,'原来',o1,'字到按钮 31，四周只有 20。里面比外面松，一张卡散成了两截。')+stp(1,'留白',o2,'四周加到 24，字到按钮收到 25。里外一样松，才像一个整体。')+stp(2,'字体',o3,'标题 18 改 16，说明改成灰色，行高 22 改 20。一眼先看到标题。')+stp(3,'排版',o4,'两个按钮都有底、一样大、各占一半，左下角不再空着。宽度 400 改 360。')+stp(4,'文案',o5,'写出名字，补上会停掉什么、什么不会动。分两段，先说现在，再说以后。')+stp(0,'深色',o6,'同一套尺寸，只换颜色。',B)+'</div>','每一步只改一样，可以看出各自起了多大作用。')
sunk=lambda x,t=A: f'<div style="padding: 12px; border-radius: 12px; background: {t["sunken"]}; display: flex; flex-direction: column; gap: 4px">{x}</div>'
swr=lambda x,on=False,t=A: f'<div style="min-height: 24px; display: flex; align-items: center; gap: 16px"><span style="flex: 1; min-width: 0; overflow-wrap: anywhere">{x}</span>{sw(on,x.replace(chr(34),""),t)}</div>'
ws_=f'<div style="display: flex; flex-direction: column; gap: 12px">{sunk(mono("~/.bellwood/worktrees/wt-4821",A["ink"])+small("Unmerged branch, 1.2 GB"))}{swr("Also delete branch fix/retry-cache")}</div>'
pr_=sunk(mono('PID 48213  node server.js',A['ink'])+small('Leftover background process'))
CF=[('归档 PM',o5),
 ('重开一段会话',dlg('Start a new session?',['星桥支付 writes a handoff, then continues in a fresh session. Your chat history stays.'],D2('Cancel','New session','pri'))),
 ('离开没保存的页面',dlg('Discard unsaved changes?',['Your unsaved edits will be lost.'],D2('Keep editing','Discard'))),
 ('取消任务图',dlg('Cancel 退款流程重构?',['Unfinished steps won’t run. 星桥支付 is told to wrap up any Workers still working. This can’t be undone.'],D2('Keep going','Cancel graph'))),
 ('删除工作区，带细节和开关',dlg('Delete this workspace?',[],D2('Cancel','Delete'),extra=ws_)),
 ('停掉进程',dlg('Stop this process?',[],D2('Cancel','Stop process'),extra=pr_)),
 ('正在执行，两个按钮都不能点',dlg('Cancel 退款流程重构?',['Unfinished steps won’t run. 星桥支付 is told to wrap up any Workers still working. This can’t be undone.'],D2('Keep going','Cancel graph',s1='off',s2='busy'))),
 ('没成功，说明原因，可以再点',dlg('Cancel 退款流程重构?',['Unfinished steps won’t run. 星桥支付 is told to wrap up any Workers still working. This can’t be undone.'],D2('Keep going','Cancel graph'),err='Can’t reach the daemon. Check that it’s running')),
 ('键盘焦点先落在 Cancel',dlg('Discard unsaved changes?',['Switching computers discards what you typed.'],D2('Keep editing','Discard',s1='focus')))]
gridc=f'<div style="padding: 40px 24px; border-radius: 16px; background: {STG}; display: grid; grid-template-columns: repeat(3, 360px); justify-content: space-between; gap: 32px 16px; align-items: start">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 12px">{x}<span style="padding: 0 24px; color: {n["soft"]}">{l}</span></div>' for l,x in CF)+'</div>'
k2=sec3('全部确认弹窗都用这一个',gridc,'标题是动作加对象，右边按钮重复同一个动作。会丢东西的用红色，其他用蓝色。')
# inline confirms
def irow(title,ctl,desc='',t=A,lead=''): return f'<div style="min-height: {64 if desc else 48}px; box-sizing: border-box; padding: {12 if desc else 8}px 12px; display: flex; align-items: center; gap: 8px">{lead}<div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px"><span style="overflow-wrap: anywhere">{title}</span>{f"""<span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">{desc}</span>""" if desc else ""}</div><div style="display: flex; align-items: center; gap: 8px; flex: none">{ctl}</div></div>'
bxl=lambda x: f'<div style="border-radius: 16px; box-shadow: inset 0 0 0 1px {n["sel"]}; padding: 0 8px">{x}</div>'
pairs=[('跳过步骤',qrow('补故障切换测试',qb('Skip'),lead=g('you',A)),qrow('Skip 补故障切换测试?',qb('Cancel',last=False)+bx('Skip','pri'),lead=g('you',A))),
 ('删除触发器',qrow('每日对账',sw(True,'每日对账 enabled')+icb('trash','Delete 每日对账',s=32),'Daily 09:00',gap=8),qrow('Delete 每日对账?',qb('Cancel',last=False)+bx('Delete','dan'))),
 ('退出服务商账号',qrow('Account',qb('Switch account',last=False)+qb('Sign out'),'lin@example.com'),qrow('Sign out of Claude Code?',qb('Cancel',last=False)+bx('Sign out','dan'))),
 ('移除电脑',qrow('Studio Mac',qm('More for Studio Mac'),'Same network'),qrow('Remove Studio Mac?',qb('Cancel',last=False)+bx('Remove','dan'))),
 ('归档 Worker 角色',qrow('reviewer',qb('Archive'),desc='Use when reviewing PRs'),qrow('Archive reviewer?',qb('Cancel',last=False)+bx('Archive','dan'),desc='Running Workers finish. You can restore it later')),
 ('删除记忆文件',qrow('notes/topic.md',icb('trash','Delete notes/topic.md').replace('style="','style="margin-right: -8px; ',1),desc='4 KB'),qrow('Delete notes/topic.md?',qb('Cancel',last=False)+bx('Delete','dan'),desc='Memory links to it. Deleting breaks that link')),
 ('切换终端文件夹',qrow('pay-gateway',icb('down','Project folder').replace('style="','style="margin-right: -8px; ',1),'Shell running'),qrow('End this shell to switch folders?',qb('Cancel',last=False)+bx('End and switch','dan')))]
hdr=lambda x: f'<span style="padding: 0 20px; font-size: 12px; line-height: 16px; font-weight: 500; color: {n["soft"]}">{x}</span>'
k3=sec3('小事不弹窗，在原来那一行里问',f'<div style="display: grid; grid-template-columns: 144px minmax(0, 1fr) minmax(0, 1fr); gap: 12px 24px; align-items: center"><span></span>{hdr("平时")}{hdr("点了以后")}'+''.join(f'<span style="font-weight: 500">{l}</span>{bxl(a_)}{bxl(b_)}' for l,a_,b_ in pairs)+'</div>','行高不变，列表不会跳。Cancel 一律在左，不带底；动作一律在右，实心。')
DET={'DtConfirm':lambda h: bd('确认弹窗',[k1,k2,k3],h)}
