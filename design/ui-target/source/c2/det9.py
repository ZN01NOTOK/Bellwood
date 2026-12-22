# ---- 9 notices, loading, empty, whole-page ----
def ntc(k,x,act='',cl=False,t=A,red=False,sh=False): 
    ic_={'fail':g('fail',t),'busy':SPIN(t['soft'])}.get(k) or (IK.ui(k) if k else '')
    return f'<div role="{"alert" if red else "status"}" style="width: fit-content; max-width: 100%; min-height: 44px; box-sizing: border-box; padding: 6px {6 if act or cl else 16}px 6px 16px; border-radius: 22px; background: {SFC(t) if sh else t["sunken"]}; color: {t["ink"]};{" box-shadow: "+FSH(t)+";" if sh else ""} display: flex; align-items: center; gap: 8px">{ic_}<span style="min-width: 0; padding: 6px 0; text-wrap: pretty">{x}</span>{bx(act,"wht" if not sh else "sec",t) if act else ""}{icb("x","Dismiss",t,32,color=t["soft"]) if cl else ""}</div>'
NT=[('电脑离线',ntc('wifioff','Studio Mac is offline. Showing content from 12 min ago'),'写清楚现在看到的是什么时候的内容。'),
 ('断线了',ntc('busy','Connection lost'),'写出了什么事，转圈就是在重连。连上自己消失。'),
 ('看不到别的电脑',ntc('busy','Can’t see other devices right now'),'一句话说完，不分两种字。'),
 ('服务商不稳定',ntc('alert','Codex is busy. Try again shortly','',True),'黑色提醒图标，可以关掉。'),
 ('服务商用不了',ntc('fail','Codex isn’t installed on this computer','Manage providers',True,red=True),'连续失败几次后变成红色图标，旁边放怎么修。'),
 ('版本太旧',ntc('alert','Update Bellwood on Studio Mac to share Router'),'不能关，更新以后自己消失。'),
 ('钉住失败，浮在上面',ntc('fail','Couldn’t pin 星桥支付','Retry',True,red=True,sh=True),'只有这种小事用浮层，三秒后消失。'),
 ('深色',f'<div style="padding: 16px; border-radius: 20px; background: {B["base"]}">{ntc("fail","Codex isn’t installed on this computer","Manage providers",True,B,True)}</div>','红色换浅一点，按钮比底色亮。')]
x1=sec3('对话顶上的提示','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(top(l,x,nt or ' ') for l,x,nt in NT)+'</div>','一条提示只说一件事，最多一个按钮。高 44，长了就换行。')
srch=lambda ph: f'<label style="height: 32px; padding: 0 12px; display: flex; align-items: center; gap: 8px; color: {A["soft"]}">{IK.ui("search")}<input type="text" aria-label="{ph}" placeholder="{ph}" style="{BASE} --ph: {A["soft"]}; cursor: text; flex: 1; min-width: 0; padding: 0; outline: none; font-size: 14px; line-height: 20px; color: {A["ink"]}"></label>'
pbx=lambda x,h=232,t=A,title='Work',busy=False: f'<div style="height: {h}px; border-radius: 16px; box-shadow: inset 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; overflow: hidden; display: flex; flex-direction: column">{head(title,(f'<span style="width: 32px; height: 32px; display: grid; place-items: center">{spn(t,"Refreshing")}</span>' if busy else "")+icb("x","Close",t),t)}<div style="flex: 1; min-height: 0; padding: 0 8px 8px">{x}</div></div>'
ske=lambda w: f'<div style="height: 32px; padding: 0 12px; display: flex; align-items: center; gap: 8px"><span style="width: 16px; height: 16px; border-radius: 9999px; background: {A["hover"]}"></span><span style="width: {w}%; height: 8px; border-radius: 9999px; background: {A["hover"]}"></span></div>'
gl=lambda x: f'<p style="margin: 0; height: 32px; padding: 0 12px; line-height: 32px; color: {A["soft"]}">{x}</p>'
er=lambda x,a='Retry': f'<div role="alert" style="min-height: 32px; padding: 0 12px; display: flex; align-items: center; gap: 8px"><span style="flex: 1; min-width: 0; color: {T["red"]}">{x}</span>{qb(a)}</div>'
PNL=[('刚打开，不到半秒',pbx(''),'先空着，免得一闪。'),
 ('超过半秒',pbx(f'<div style="height: 32px; padding: 0 12px; display: flex; align-items: center">{spn(A)}</div>'),'第一行的位置转圈，不写字，也不放灰条。'),
 ('什么都没有',pbx(gl('Nothing running')),'一行灰字，放在第一行的位置。'),
 ('读取失败',pbx(er('Couldn’t load pending cards')),'红字说原因，右边写 Retry。'),
 ('只有一段没读到',pbx(sh_('In progress','<span>1</span>')+r('修复回调重复扣款',lead=g('run',A),chev='right')+'<div style="height: 8px"></div>'+sh_('Recent')+er('Couldn’t load records')),'只在那一段里写，别的照常用。'),
 ('正在刷新',pbx(r('限流方案.md',lead=IK.ui('file'))+r('gateway',lead=IK.ui('folder')),title='Files',busy=True),'旧内容不撤走，右上角转圈。'),
 ('没搜到',pbx(srch('Search files')+gl('No matching files'),title='Files'),'搜索还在，直接改字就行。'),
 ('列表没列全',pbx(r('limiter.ts',lead=IK.ui('file'))+r('limiter.test.ts',lead=IK.ui('file'))+gl('Showing a limited list. Search to narrow it.'),title='Files'),'告诉你还有，也告诉你怎么找。'),
 ('Worker 不见了',pbx(gl('Worker not found'),title='Worker'),'多半是已经清理掉了。')]
x2=sec3('面板和列表',f'<div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in PNL)+'</div>','读取、空、出错，都从第一行开始写，不放插图，不居中。')
fpg=lambda title,x,act='',k='',t=A: f'<div style="height: 248px; border-radius: 16px; box-shadow: inset 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; display: grid; place-items: center; padding: 0 40px"><div style="max-width: 360px; display: flex; flex-direction: column; align-items: center; gap: 20px; text-align: center"><div style="display: flex; flex-direction: column; gap: 8px"><h4 style="margin: 0; font-size: 16px; font-weight: 600; line-height: 24px">{title}</h4>{tp(x,t["soft"]) if x else ""}</div>{act}</div></div>'
FP=[('还没有 PM',fpg('No project managers yet','Create one and tell it what you want to get done.',bx('New project manager','pri',A,36)),'第一次用，只给一个主按钮。'),
 ('连不上后台',fpg('Can’t reach the daemon','Check that Bellwood is running on this computer.',bx('Retry','sec',A,36)),'说原因，再给一个按钮。'),
 ('没登录',fpg('Not signed in','On a computer, open the sign-in link printed in the terminal. On a phone, scan the code in Settings, Security &amp; Access.'),'没有能点的，就不放按钮。'),
 ('这台电脑还没连上',fpg('Not connected to Studio Mac yet','Check that the daemon is running on it.',bx('Retry','sec',A,36)),'写出是哪一台。'),
 ('新对话，还没说话',fpg('星桥支付','No messages yet'),'名字加一句灰字，不催你。'),
 ('Router 里没事',fpg('All clear','',),'只有两个词。')]
x3=sec3('整页',f'<div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in FP)+'</div>','只有整页没内容时才居中。和弹窗同一套字：标题 16，说明 14 灰，隔 20 放按钮。')
wf_=lambda x: f'<div style="border-radius: 16px; box-shadow: inset 0 0 0 1px {A["sel"]}; padding: 0 8px">{x}</div>'
WTS=[('按钮',f'<div style="border-radius: 16px; box-shadow: inset 0 0 0 1px {A["sel"]}; height: 48px; padding: 0 20px; display: flex; align-items: center; gap: 8px">{bx("Cancel",st="off")}{bx("Save","pri",st="busy")}</div>','在哪儿点的，就在哪儿转。转圈盖住字，宽度不变。'),
 ('一行里的操作',wf_(qrow('Version',spn(A,'Checking for updates'),'v0.6.0')),'字的位置换成转圈，好了再写结果。'),
 ('有进度',wf_(qrow('Kimi Code',qv('34%',lead=SPIN(A['soft']))+qb('Cancel'),gap=4)),'只写数字，不写 Downloading。'),
 ('要你去别处做一步',wf_(qrow('Finish signing in on the page that opened',qb('Cancel'),lead=SPIN(A['soft']))),'写你要做什么，不写在等什么。')]
x0=sec3('等的时候只转圈','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(top(l,x,nt) for l,x,nt in WTS)+'</div>','不写 Loading、Checking、Updating 这类字。')
DET['DtNotice']=lambda h: bd('提示、等待和空状态',[x0,x1,x2,x3],h)
