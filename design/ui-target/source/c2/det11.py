# ---- 11 settings rows: words and hairlines, no grey boxes ----
import random
RED_=lambda x,t=A: f'<span role="alert" style="color: {t["t"]["red"]}">{x}</span>'
ver=lambda x,v,t=A: x+qmeta(v,t)
CHV=lambda t=A: qgo('',t)
frame_=lambda x: f'<div style="border-radius: 16px; box-shadow: inset 0 0 0 1px {n["sel"]}; padding: 0 8px">{x}</div>'
def rows2(L):
    return '<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; align-items: start">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 8px; min-width: 0"><div style="display: flex; gap: 8px"><span style="flex: none; font-weight: 500">{l}</span>{f"""<span style="min-width: 0; color: {n["soft"]}">{nt}</span>""" if nt else ""}</div>{frame_(x)}</div>' for l,x,nt in L)+'</div>'
logb=lambda *xs: f'<div style="margin: 0 12px 12px; padding: 0 0 0 12px; border-left: 1px solid {A["edge"]}; font-family: {MONO}; font-size: 12px; line-height: 16px; color: {A["soft"]}; white-space: nowrap; overflow: hidden">{"<br>".join(xs)}</div>'
def hov(b):
    i=b.rindex('background: transparent'); return b[:i]+'background: '+A['hover']+b[i+len('background: transparent'):]
KND=[('能改的值',qrow('Theme',qs('System','Theme')),'黑字加一个小箭头，点了出菜单。'),
 ('状态',qrow('Version',qv('Up to date'),'v0.6.0'),'灰字，不能点。'),
 ('操作',qrow('Pi',qb('Install')),'粗一档的黑字。'),
 ('鼠标移上去',qrow('Pi',hov(qb('Install'))),'这时才出现灰底，告诉你能点哪一块。'),
 ('进去看',qrow('Claude Code',qgo('Signed in'),'2.4.1'),'灰字加右箭头，整行能点。'),
 ('最要紧的一步',qrow('Office iMac',bx('Verify','pri'),'macOS'),'实心按钮，一页最多一个。'),
 ('开和关',qrow('playwright',sw(True,'playwright'),'MCP server'),'点一下就生效，不用保存。'),
 ('要打字的',f'<div style="min-height: 48px; box-sizing: border-box; padding: 8px 12px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">Relay URL</span><div style="width: 240px">{inp("https://relay.example.com","",h=32,label="Relay URL")}</div>{qb("Use default")}</div>','一圈细边，和表单里的框一样。')]
a00=sec3('右边只有这几种',rows2(KND),'平时没有灰框，只有字和细线。右边的字都贴着同一条边。')
GRP=[('最上面的一组',qgr(qrow('Computer',qs('MacBook Pro','Computer')),qrow('Fallback',qs('Off','Fallback'),desc='Takes over when a provider hits its limit')),'没有标题，放这一页最先要选的。'),
 ('有标题的一组',sh_('Your computers')+qgr(qrow('MacBook Pro',qm('More'),'This computer'),qrow('Studio Mac',qm('More'),'Same network')),'标题高 32，右边可以放数量或一个小字按钮。')]
a0=sec3('一组怎么排',rows2(GRP),'一行高 48，名字后面跟一小段灰字。要解释的才写第二行，高 64。组和组之间空 16。')
PVR=[('能用',qrow('Claude Code',qgo('Signed in'),'2.4.1'),'整行能点，进去看账号。'),
 ('没登录',qrow('Codex',qb('Sign in'),'0.92.0'),'缺哪一步，右边就写哪一步。'),
 ('没安装',qrow('Cursor',qb('Install')),'归到 Not installed 那一组，行里不再写一遍。'),
 ('正在安装',qrow('Cursor',qv('34%',lead=SPIN(A['soft']))+qb('Cancel'),gap=4),'转圈加数字，可以取消。'),
 ('没装上',qrow('Cursor',qb('Show log',last=False)+qb('Retry'),desc=RED_('Install failed')),'原因用红字，按钮换成 Retry。'),
 ('有新版本',qrow('Codex',qb('Update to 0.93.0'),'0.92.0'),'新版本号直接写在按钮上。'),
 ('打开日志',qrow('Cursor',qb('Hide log',last=False)+qb('Retry'),desc=RED_('Install failed'))+logb('npm install cursor-agent@2026.12.18','npm error network ENOTFOUND registry.npmjs.org','npm error network This is a problem related to network connectivity.'),'日志在下面展开，左边一条细线。'),
 ('有人在另一个窗口登录',qrow('Codex',qb('Cancel'),desc='Someone is signing in from another window'),'不会同时开两次。')]
a1=sec3('服务商',rows2(PVR))
UPD=[('平时',qrow('Version',qb('Check for updates'),'v0.6.0'),''),
 ('正在检查',qrow('Version',spn(A,'Checking for updates'),'v0.6.0'),'按钮的位置转圈，不写字。'),
 ('已经最新',qrow('Version',qv('Up to date'),'v0.6.0'),'两秒后变回按钮。'),
 ('有新版',qrow('v0.7.0 is ready',qb('Release notes',last=False)+bx('Download','pri')),'只有这时出现实心按钮。'),
 ('没查到',qrow('Version',qb('Try again'),desc=RED_('Couldn’t check for updates')),'再点一次就行。')]
a2=sec3('版本',rows2(UPD))
rnm=f'<div style="min-height: 48px; box-sizing: border-box; padding: 8px 12px 8px 0; display: flex; align-items: center"><div style="flex: 1; min-width: 0; margin-right: 8px">{inp("Name","Studio Mac",A,32,"focus",label="Computer name")}</div>{qb("Cancel",last=False)}{bx("Save","pri")}</div>'
mn_=lambda: f'<div style="position: relative; height: 128px">{qrow("Studio Mac",qm("More for Studio Mac").replace("display: grid","background: "+A["hover"]+"; display: grid",1),"Same network")}<div style="position: absolute; right: 4px; top: 44px">{mbox((mr("Rename")+mr("Remove",c=T["red"])).replace("padding: 0 16px","padding: 0 12px"),144,A,"Studio Mac")}</div></div>'
DEV=[('这台电脑',qrow('MacBook Pro',qm('More for MacBook Pro'),'This computer'),'改名和移除都收进三个点。'),
 ('离线',qrow(f'<span style="color: {A["dis"]}">Tokyo Mini</span>',qm('More for Tokyo Mini'),'Offline, last seen 2d ago'),'名字变灰，还能移除。'),
 ('点开三个点',mn_(),'这台电脑的菜单里没有 Remove。'),
 ('正在改名',rnm,'在原来那一行里改，字不挪位置，高度不变。'),
 ('移除前问一次',qrow('Remove Studio Mac?',qb('Cancel',last=False)+bx('Remove','dan')),'就在这一行里问，不弹窗。'),
 ('有电脑想加入',qrow('Office iMac',bx('Verify','pri'),'macOS'),'整页只有这里是实心按钮。'),
 ('正在用的浏览器',qrow('Chrome on Mac',qb('Sign out'),'This browser'),'退出自己之前会再问一次。'),
 ('别的浏览器',qrow('Safari on iPhone',qb('Sign out'),'2h ago'),'点了直接退出，写上次用的时间。')]
a3=sec3('电脑和浏览器',rows2(DEV))
random.seed(7)
def qr_(c,s=128):
    N=25;M=[[random.random()<.48 for _ in range(N)] for _ in range(N)]
    def fnd(x,y):
        for i in range(-1,8):
            for j in range(-1,8):
                if 0<=x+i<N and 0<=y+j<N: M[y+j][x+i]=(0<=i<7 and 0<=j<7) and (i in(0,6) or j in(0,6) or (2<=i<=4 and 2<=j<=4))
    fnd(0,0);fnd(18,0);fnd(0,18)
    d=''.join(f'M{x} {y}h1v1h-1z' for y in range(N) for x in range(N) if M[y][x])
    return f'<svg role="img" aria-label="Sign-in QR code" viewBox="0 0 {N} {N}" style="display: block; width: {s}px; height: {s}px" shape-rendering="crispEdges"><path d="{d}" fill="{c}"></path></svg>'
qc=lambda c,foot: f'<div style="padding: 4px 12px 16px; display: flex; flex-direction: column; align-items: center; gap: 8px"><div style="padding: 12px; border-radius: 12px; background: #ffffff; box-shadow: inset 0 0 0 1px {A["sel"]}">{qr_(c)}</div>{foot}</div>'
QRS=[('扫码登录',qrow('Sign in on another device',qb('Hide'),desc='Scan the code with your phone')+qc(A['ink'],f'<span style="height: 32px; line-height: 32px; color: {A["soft"]}; font-variant-numeric: tabular-nums">Expires in 4:32</span>'),'码在白底上，深色里也一样。'),
 ('过期了',qrow('Sign in on another device',qb('Hide'),desc='Scan the code with your phone')+qc(A['press'],qb('Get a new code',last=False)),'码变浅，下面换成一个按钮。'),
 ('核对数字',qrow('482 913',qb('Doesn’t match',last=False)+bx('Match','pri'),'Is this number on Office iMac?'),'两边数字一样才点 Match。'),
 ('等对方点',qrow('482 913',qb('Cancel'),'Confirm on Studio Mac'),'写要做什么，不写在等什么。')]
a4=sec3('扫码和配对',rows2(QRS))
gc=lambda x,w: f'<div style="width: {w}px; display: flex; justify-content: flex-end">{x}</div>'
grow=lambda nm,c,a,b: qrow(nm,gc(qs(a,'Replies'),136)+gc(qs(b,'Guest access'),136),c)
CHN=[('没连接',qrow('Not connected',qb('Connect'),desc='Add the bot by scanning a code'),'点了在下面出现二维码。'),
 ('已经连上',qrow('Bellwood',qb('Disconnect'),desc='Connected, owner 林一'),'写明机器人的名字和主人。'),
 ('缺权限',qrow('Bellwood',qb('Resync',last=False)+qb('Disconnect'),desc=RED_('Missing permissions')),'补完权限点 Resync。'),
 ('认证失败',qrow('Bellwood',qb('Reconnect',last=False)+qb('Disconnect'),desc=RED_('Authentication failed')),'多半是密钥换过了。'),
 ('给外人用，先问清楚',qrow('Let guests collaborate?',qb('Cancel',last=False)+bx('Allow','dan'),desc='They can start sessions with your computer’s permissions'),'有风险的选项，选上之前在原地问一次。'),
 ('群的列表',sh_('Project groups',f'<span style="display: flex">{gc("Replies",136)}{gc("Guest access",136)}</span>')+qgr(grow('支付组日报群','3 guests','Mentions only','Chat only'),grow('影音库讨论','0 guests','Automatic','Observer')),'两列的名字只在最上面写一次。')]
a5=sec3('渠道',rows2(CHN))
stb=lambda l,v,p,t=A: f'<div style="min-height: 64px; box-sizing: border-box; padding: 16px 12px; display: flex; flex-direction: column; justify-content: center; gap: 8px"><div style="display: flex; align-items: center; gap: 8px"><span style="flex: 1">{l}</span>{small(v,t["soft"])}</div><div role="progressbar" aria-label="{l}" aria-valuenow="{p}" aria-valuemin="0" aria-valuemax="100" style="height: 4px; border-radius: 9999px; background: {t["press"]}"><div style="width: {p}%; height: 4px; border-radius: 9999px; background: {t["dis"]}"></div></div></div>'
kvr=lambda a,b,c: f'<div style="height: 32px; padding: 0 12px; display: flex; align-items: center; gap: 16px; color: {A["soft"]}; font-variant-numeric: tabular-nums"><span style="flex: 1; color: {A["ink"]}">{a}</span><span style="font-size: 12px">{b}</span><span style="width: 72px; text-align: right">{c}</span></div>'
RES=[('要你看一下的',qrow('fix/retry-cache',qb('Keep',last=False)+qb('Delete…'),desc='Unmerged branch, 星桥支付, 1.2 GB'),'省略号表示还会再问一次。'),
 ('多出来的进程',qrow('node server.js',qb('Keep',last=False)+qb('Stop…'),desc='Leftover process, PID 48213'),'写出进程号，方便核对。'),
 ('可以清理',qrow('12 workspaces, 3 branches',qb('Clean up'),desc='1.8 GB can be freed'),'先说能清出多少。'),
 ('正在清理',qrow('12 workspaces, 3 branches',spn(A,'Cleaning up'),desc='1.8 GB can be freed'),'按钮的位置转圈。'),
 ('清完了',qrow('Nothing to clean',desc='Cleaned 12 workspaces, 3 branches'),'结果留在这一行，不弹提示。'),
 ('你说过要留',qrow('fix/retry-cache',qb('Allow cleanup'),desc='Unmerged branch, 星桥支付, 1.2 GB'),'放在最下面的 Kept 里，随时可以改主意。'),
 ('用在哪里',kvr('Worker workspaces','18 folders','3.1 GB')+kvr('Delivered files','214 files','620 MB'),'只看不点的明细，行高 32，不画线。')]
a6=sec3('清理',rows2(RES))
CAP=[('打开',qrow('playwright',sw(True,'playwright'),'MCP server'),'点一下就生效，不用保存。'),
 ('这个项目单独改过',qrow('figma',qb('Reset',last=False)+sw(True,'figma'),'MCP server, 2 providers',gap=4),'多一个 Reset，点了回到默认。'),
 ('一整组',qrow('Skills',icb('down','Show skills',A,24,color=A['soft'])+sw(True,'Skills'),'3 of 3 on',gap=8),'箭头展开里面的每一个，开关管整组。'),
 ('等着同步',qrow('old-search',qv('Remove from 3 providers',c=T['red'])+sw(False,'old-search'),gap=12),'先写明后果，点了 Sync 才真的删。'),
 ('不能单独改',qrow('pdf-tools',qv('Global only'),'Skill'),'不放开关，直接说原因。'),
 ('没打开成',qrow('playwright',sw(False,'playwright'),desc=RED_('Couldn’t turn on. Try again')),'开关退回去，原因写在第二行。')]
a7=sec3('能力',rows2(CAP))
eyeb=lambda k,l: icb(k,l,A,32,color=A['soft'])
mono_=lambda x,c='': f'<span style="font-family: {MONO}; font-size: 12px; line-height: 20px;{" color: "+c+";" if c else ""}">{x}</span>'
trh=lambda nm: icb('trash','Remove '+nm,color=A['soft']).replace('style="','style="margin-right: -8px; ',1)
edt=lambda nm,v,st='focus': f'<div style="min-height: 48px; box-sizing: border-box; padding: 8px 4px 8px 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 32px; gap: 8px; align-items: center">{inp("NAME",nm,A,32,st,label="Variable name")}{inp("Value",v,A,32,label="Value")}{icb("trash","Remove "+nm,color=A["soft"])}</div>'
EN=[('平时',qrow(mono_('PAY_GATEWAY_KEY'),mono_('••••••••••••',A['soft'])+eyeb('eye','Show value')+trh('PAY_GATEWAY_KEY'),gap=4),'值显示成圆点。点名字或值就能改。'),
 ('看一眼',qrow(mono_('PAY_GATEWAY_URL'),mono_('https://pay.example.com',A['soft'])+eyeb('eyeoff','Hide value')+trh('PAY_GATEWAY_URL'),gap=4),'离开就重新藏起来。'),
 ('名字不对',edt('PAY KEY','sk-1234','err')+f'<span role="alert" style="display: block; margin: -4px 0 12px; padding: 0 12px; font-size: 12px; line-height: 16px; color: {T["red"]}">Use letters, numbers and _</span>','改的时候才出现输入框，原因写在下面。'),
 ('改了还没保存',edt('PAY_GATEWAY_KEY','sk-1234')+f'<div style="height: 48px; padding: 0 12px; display: flex; align-items: center">{qb("Add variable",last=False).replace("padding: 0 12px;","padding: 0 12px; margin-left: -12px;",1)}<span style="flex: 1"></span>{qb("Discard",last=False)}{bx("Save","pri")}</div>','有改动时才出现 Discard 和 Save。')]
a8=sec3('环境变量',rows2(EN))
DET['DtSetting']=lambda h: bd('设置里的每一行',[a00,a0,a1,a2,a3,a4,a5,a6,a7,a8],h)
