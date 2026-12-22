# ==== one page that shows every situation ====
from scenes3 import *
import sys
# ---- two themes, one markup: every colour that differs becomes a variable ----
TOK=re.compile(r'#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b|rgb\([^)]*\)')
SEM={}
for k in('picked','base','side','fill','hover','sel','press','line','rim','edge','dis','soft','ink','on','blue','mid'): SEM.setdefault((L_[k],D_[k]),k)
VARS={}
def var(a,b):
    if a==b: return a
    if (a,b) not in VARS: VARS[(a,b)]=SEM.get((a,b)) or f'x{len(VARS)}'
    return f'var(--{VARS[(a,b)]})'
def fuse(a,b,nm=''):
    pa,pb=TOK.split(a),TOK.split(b)
    if pa!=pb:
        i=next(i for i,(x,y) in enumerate(zip(pa,pb)) if x!=y);raise SystemExit(f'{nm}: {pa[i][-120:]!r} / {pb[i][-120:]!r}')
    o=pa[0]
    for x,y,r in zip(TOK.findall(a),TOK.findall(b),pa[1:]): o+=var(x,y)+r
    return o
dual=lambda f,nm='': fuse(f(L_),f(D_),nm)
for k in('picked','base','side','fill','hover','sel','press','line','rim','edge','dis','soft','ink','blue','mid'): var(L_[k],D_[k])
# ---- a few more, hung on a panel ----
hang=lambda x,p: f'<div style="position: relative; height: 100%">{x}{p}</div>'
R['wmenu']=lambda t: hang(R['run'](t),at(wmenu(t),'right: 44px; top: 48px'))
R['smenu']=lambda t: hang(R['side'](t),at(smenu(t),'right: 44px; top: 48px'))
M['blank']=lambda t: '<div style="flex: 1"></div>'
# ---- settings pages come from their own generator ----
SJ=json.load(open('set.json'));S_={}
def goto(h,phone_=False):
    ids=['s-general','s-providers','s-channels','s-cap','s-resources','s-computers','s-security'] if not phone_ else ['p-set','p-set','p-channels','p-set','p-resources','p-set','p-set']
    m=re.search(r'<nav aria-label="Settings categories".*?</nav>',h,re.S)
    if m:
        nv=m.group(0);p=nv.split('<button type="button"');nv2=p[0]+''.join(f'<button type="button" data-go="{ids[i]}"'+x for i,x in enumerate(p[1:]));h=h.replace(nv,nv2,1)
    def lab(txt,to):
        nonlocal h
        h=re.sub(r'<button type="button"((?:(?!<button)[^>])*>(?:(?!</button>).)*?(?<=>)'+re.escape(txt)+r'(?=<))',lambda q: q.group(0) if 'data-go' in q.group(0)[:60] else f'<button type="button" data-go="{to}"'+q.group(1),h,flags=re.S)
    def aria(txt,to):
        nonlocal h
        h=h.replace(f'<button type="button" aria-label="{txt}"',f'<button type="button" data-go="{to}" aria-label="{txt}"')
    if not phone_:
        aria('Close settings','c-run');aria('Back to Providers','s-providers');aria('Back to Capabilities','s-cap')
        for a,b in (('Claude Code','s-claude'),('Codex','s-codex'),('Continue in browser','s-wait'),('Sign in on another device','s-qr' if 'Safari on iPhone' in h and 'left</span>' not in h else 's-security'),('CLI config sync','s-sync'),('fix/retry-cache','d-delete'),('node server.js','d-delete'),('Connect','s-scan'),('Connect again','s-channels'),('Connect Lark or Feishu','s-scan'),('Sign in','s-computers'),('Sign out','s-providers'),('Try again','s-installing' if 'Kimi' in h else 's-resources')): lab(a,b)
    else: aria('Back','p-set');aria('Close settings','p-list')
    return h
for k,(a,b) in SJ['pages'].items():
    if k in('SetChannelsOff','SetSecurityQr'): # the same QR code in both
        qa=max(re.findall(r'd="(M[^"]*)"',a),key=len);qb_=max(re.findall(r'd="(M[^"]*)"',b),key=len);b=b.replace(qb_,qa)
    ph=k.startswith('Phone')
    fx=lambda h,d: h.replace('#777777','#696969').replace('#8a8a8a','#a8a8a8') if not d else h.replace('#8a8a8a','#a8a8a8')
    h=fuse(fx(a,0),fx(b,1),k)
    h=h.replace('width: 920px; height: 660px;','width: 920px; height: 660px; max-width: 100%;').replace('height: 844px','height: 100%').replace('overflow: hidden; padding: 0 16px','overflow: hidden auto; padding: 0 16px')
    if ph: P[{'PhoneProviders':'set','PhoneChannels':'channels','PhoneResources':'resources','PhoneCodex':'codex'}[k]]=goto(h,True)
    else: S_[k]=goto(h)
# ---- the list ----
GP=[('c','对话',640,520,360),('e','出错',640,520,360),('z','空的和加载',640,520,360),('i','输入',640,440,360),('l','左栏',248,640,210),('r','右栏',380,540,270),('d','弹窗',640,460,360),('m','菜单',560,620,300),('s','设置',920,660,520),('p','手机',390,844,230)]
V=[]
def v(i,n,M_='',R_='',L_x='std',O_='',S_x='',P_x='',mk='',k='',x=0,y=0,sel=1,box=None): V.append(dict(i=i,g=i[0],n=n,M=M_,R=R_,L=L_x,O=O_,S=S_x,P=P_x,mk=mk,k=k or ('p' if P_x else 's' if S_x else 'o' if O_ else 'm'),x=x,y=y,sel=sel,**({'box':box} if box else {})))
def right(i,n,r_,m_='run',**k_): v(i,n,m_,r_,k='r',mk='run',**({} if i[0]=='r' else dict(box=(380,520))),**k_)
for a in [('c-fresh','刚建好','fresh',''),('c-think','正在想','think','run'),('c-run','正在干活','run','run'),('c-steps','点开看过程','steps','run'),('c-todo','有清单','todo','run'),('c-done','做完了','done',''),('c-ask','等你选','ask','you'),('c-ask2','一次问两件','ask2','you'),('c-askr','也可以直接写','askr','you'),('c-askd','选完了','askd','run'),('c-askp','带图的问题','askp','you'),('c-perm','要一个权限','perm','you'),('c-sbox','要跑到沙箱外面','sbox','you'),('c-step','要你去别处做一步','step','you'),('c-events','中间插进来的动态','events','run')]:
    v(a[0],a[1],a[2],'work' if a[0] in('c-run','c-events') else '',mk=a[3])
v('c-graph','拆成了几步','graph',mk='run');v('c-chart','带图表','chart',box=(640,620));v('c-hover','鼠标经过一条消息','hover');v('c-rich','代码、表格、文件','rich',box=(640,800))
v('c-side','在旁边另聊几句','done','side',k='r',box=(380,520))
v('c-router','Router，等你的都在这','router',sel=0,mk='you',box=(640,680))
# ---- went wrong
for a in [('e-quota','额度用完','quota','err'),('e-auth','登录过期','auth','err'),('e-missing','没有装','missing','err'),('e-start','启动不了','start','err'),('e-busy','对方太忙','busy','err'),('e-net','没有网','net','err'),('e-retry','断了，自己会再连','retry','run'),('e-long','对话太长','long','err'),('e-blocked','账号被拒绝','blocked','err'),('e-unknown','说不清的错，原文在上面','unknown','err'),('e-unsent','消息没发出去','unsent',''),('e-gone','附件不见了','gone',''),('e-askx','选了，但没发出去','askx','you'),('e-up','文件没传上去','i5',''),('e-toolong','写得太长','i6',''),('e-older','更早的消息没读出来','older',''),('e-chart','图表画不出来','chartx',''),('e-toast','小操作没成','toast','run'),('e-recon','和电脑断开了','recon','run')]: v(a[0],a[1],a[2],mk=a[3])
v('e-quota2','换一家接着做','quota2',mk='err',box=(640,640))
v('e-offline','那台电脑离线','offline','',L_x='off',sel=2)
v('e-daemon','后台没开','daemon','',L_x='empty')
v('e-nologin','这台设备没登录','nologin','',L_x='empty')
right('e-worker','Worker 停了','werr');right('e-setup','Worker 没能开始','wset');right('e-gave','Worker 做不下去','gave');right('e-wend','停不下来','wend');right('e-wload','Worker 没读出来','wload')
right('e-list','右栏没读出来','fail');right('e-graph','任务图里有一步出错','grapherr');right('e-files','文件夹打不开','fileserr');right('e-doc','文件不见了','docx');right('e-nopv','不能预览的文件','nopv')
right('e-term','终端自己关了','texit');right('e-termx','终端打不开','termx');right('e-trig','开关没打开','trigx');right('e-mem','没存上','editx');right('e-env','名字重复','envx')
v('e-left','左栏没读出来','','',L_x='fail',k='l',box=(248,520))
v('e-form','新建没成','run','work',O_='fail',mk='run');v('e-name','名字太长','run','work',O_='long',mk='run');v('e-confirm','确认以后没成','run','work',O_='cerr',mk='run');v('e-model','模型名字不对','mx',box=(640,700));v('e-usage','额度没更新','run','work',L_x='use2',k='l',mk='run',box=(480,520));v('e-img','图片打不开','rich','',O_='imgx')
# ---- nothing here, or not yet
v('z-nopm','第一次打开','nopm','',L_x='empty');v('z-clear','Router 里没事了','clear',sel=0)
for a in [('z-work','没有活','none'),('z-done','还没做完过','all0'),('z-donex','没搜到','allx'),('z-files','空文件夹','files0'),('z-filesx','没搜到文件','filesx'),('z-trig','没有触发器','trig0'),('z-role','没有角色','role0'),('z-score','角色还没干过活','score0'),('z-mem','没有记忆','mem0'),('z-env','没有环境变量','env0'),('z-side','旁边新开一段','side0')]: right(*a)
v('z-use','额度还没用过','run','work',L_x='use0',k='l',mk='run',box=(480,520));v('z-cmd','没有这个命令','i7n')
v('z-load','正在打开对话','load');v('z-left','正在读左栏','','',L_x='load',k='l',box=(248,520));right('z-panel','正在读右栏','load');right('z-doc','正在读文件','docload');v('z-img','正在读图','rich','',O_='imgload')
for i,(a,b,c) in enumerate([('i-empty','空着','i0'),('i-type','正在写','i1'),('i-busy','干活时也能接着说','i2'),('i-queue','先排着','i2q'),('i-files','带图和文件','i3'),('i-up','还在传','i4'),('i-cmd','打 / 出现命令','i7'),('i-at','打 @ 出现文件','i8'),('i-drop','把文件拖进来','i9')]): v(a,b,c,mk='run' if c in('i2','i2q') else '')
v('l-std','平时','run','work',k='l',mk='run');v('l-many','项目很多','run','work',L_x='many',k='l',mk='run');v('l-menu','一行的菜单','run','work',L_x='menu',k='l',mk='run',box=(400,640));v('l-shut','都收起来','run','work',L_x='shut',k='l',mk='run');v('l-arch','归档的','run','work',L_x='arch',k='l',mk='run')
for a in [('r-work','所有的活','work'),('r-graph','展开任务图','graph'),('r-all','做完的','all'),('r-run','一个 Worker','run'),('r-done','交了报告','done'),('r-facts','Worker 的资料','facts'),('r-wait','等项目经理看','wait'),('r-ended','没报告就结束','ended'),('r-draft','你还有话没发','draft'),('r-send','把旁边聊的交给它','sidesend'),('r-info','项目资料','info'),('r-trig','触发器','trig'),('r-role','Worker 角色','role'),('r-score','一个角色','score'),('r-mem','记忆','mem'),('r-edit','改一份记忆','edit'),('r-env','环境变量','env'),('r-files','项目里的文件','files'),('r-doc','看文档','doc'),('r-term','终端','term'),('r-switch','换文件夹前问一句','tswitch')]: right(*a)
for a,b,c in [('d-new','新建项目','new'),('d-new2','新建项目，填好了','new2'),('d-newc','换电脑','newc'),('d-busy','正在创建','busy'),('d-trig','新建触发器','trig'),('d-trig2','新建触发器，填好了','trig2'),('d-role','新建角色','role'),('d-role2','新建角色，填好了','role2'),('d-session','重开一段会话','session'),('d-archive','归档','archive'),('d-delete','删除工作区','delete'),('d-graph','取消任务图','graph'),('d-cbusy','正在执行','cbusy'),('d-discard','没保存就离开','discard'),('d-image','看图','image')]: v(a,b,'rich' if c=='image' else 'run','' if c=='image' else 'work',O_=c,mk='run')
for a,b,c in [('m-model','选模型','mm'),('m-model2','换过了，才能存','mm2'),('m-provs','换一家','mp'),('m-custom','自己填名字','mc'),('m-signin','这家还没登录','ms'),('m-busy','正在干活时换','mn')]: v(a,b,c,mk='run' if c=='mn' else '')
v('m-usage','额度','run','work',L_x='use',k='l',mk='run');v('m-rcap','Router 能用什么','rcap',sel=0,mk='you',box=(640,708));v('m-worker','Worker 的菜单','run','wmenu',k='r',mk='run',box=(380,620));v('m-side','旁边聊过的','done','smenu',k='r',box=(380,620));v('m-toast','成了会说一声','okay','',mk='run')
for a,b,c in [('s-general','General','SetGeneral'),('s-providers','Providers','SetProviders'),('s-installing','正在安装','SetInstalling'),('s-installx','没装上','SetInstallFail'),('s-claude','Claude Code 的账号','SetClaude'),('s-codex','登录 Codex','SetCodex'),('s-wait','等浏览器登录','SetWaiting'),('s-codex-x','验证码不对','SetCodeFail'),('s-channels','Channels','SetChannels'),('s-scan','扫码连接','SetChannelsOff'),('s-channels0','还没连过','SetChannelsNone'),('s-channelsx','连接断了','SetChannelsFail'),('s-cap','Capabilities','SetCapabilities'),('s-project','只改一个项目','SetProject'),('s-capx','没搜到','SetCapMiss'),('s-sync','CLI config sync','SetSync'),('s-sync0','都同步好了','SetSyncDone'),('s-syncx','没同步成','SetSyncFail'),('s-resources','Resources','SetResources'),('s-resload','正在读','SetResLoad'),('s-resx','那台电脑连不上','SetResFail'),('s-computers','Computers','SetComputers'),('s-nologin','Computers，没登录','SetComputersOff'),('s-computersx','看不到别的电脑','SetComputersFail'),('s-security','Security & Access','SetSecurity'),('s-qr','扫码登录','SetSecurityQr')]: v(a,b,'run','work',S_x=c,mk='run')
for a,b,c in [('p-list','项目','list'),('p-router','Router','router'),('p-chat','对话','chat'),('p-think','正在想','think'),('p-ask','等你选','ask'),('p-err','额度用完','err'),('p-unsent','没发出去','unsent'),('p-offline','电脑离线','offline'),('p-new','新建','new'),('p-model','选模型','model'),('p-work','所有的活','work'),('p-use','额度','use'),('p-none','第一次打开','none'),('p-clear','Router 里没事了','clear'),('p-load','正在打开','load'),('p-fail','没读出来','fail'),('p-nologin','没登录','nologin'),('p-set','设置','set'),('p-channels','Channels','channels'),('p-resources','Resources','resources'),('p-codex','登录 Codex','codex'),('p-computers','Computers','computers'),('p-notify','通知','notify'),('p-notifyx','系统里关掉了通知','notifyx'),('p-scale','界面大小','scale')]: v(a,b,P_x=c)
IDS={x['i'] for x in V};assert len(IDS)==len(V)
# ---- slots ----
def slotx(k,D):
    used=sorted({x[k] for x in V if x[k]});miss=[u for u in used if u not in D];assert not miss,(k,miss)
    un=[u for u in D if u not in used and u!='blank']
    if un: print('not shown',k,un)
    low=k.lower();o=''
    for u in used+(['blank'] if k=='M' else []): o+=IF(f'v.{low}.{u}',D[u] if isinstance(D[u],str) else dual(D[u],k+u))
    return o,used+(['blank'] if k=='M' else [])
SL={}
for k,D in(('M',M),('R',R),('L',L),('O',O),('S',S_),('P',P)): SL[k]=slotx(k,D)
bad={g for h in SL.values() for g in re.findall(r'data-go="([^"]+)"',h[0])}-IDS;assert not bad,bad
# ---- the window, once ----
U=lambda a,b: var(a,b)
WIN=f'''<div class="win" onClick="{h_("onGo")}" inert="{h_("v.inert")}" style="position: absolute; left: 0; top: 0; width: {h_("v.w")}; height: {h_("v.h")}; transform-origin: 0 0; transform: {h_("v.tf")}; overflow: hidden; background: {h_("v.bg")}; color: var(--ink); font-size: 15px; line-height: 22px; display: flex; text-align: left">{IF("v.hasL",SL["L"][0])}{IF("v.hasC",f"""<div style="flex: 1; min-width: 0; margin: {h_("v.cm")}; border-radius: {h_("v.cr")}; background: var(--base); box-shadow: {h_("v.cs")}; display: flex; overflow: hidden">{IF("v.hasM",SL["M"][0])}{IF("v.hasR",f"""<div style="width: {h_("v.rw")}; flex: none; box-sizing: border-box; border-left: {h_("v.rb")}">{SL["R"][0]}</div>""")}</div>""")}{IF("v.hasO",f"""<div style="position: absolute; inset: 0; z-index: 5; display: grid; place-items: center; background: var(--scrim)">{SL["O"][0]}</div>""")}{IF("v.hasS",f"""<div style="position: absolute; inset: 0; z-index: 5; display: grid; place-items: center; background: {h_("v.sb")}"><div style="border-radius: 28px; box-shadow: {h_("v.ss")}">{SL["S"][0]}</div></div>""")}{IF("v.hasP",SL["P"][0])}</div>'''
# ---- shorter: the button reset is a class ----
def slim(h):
    def f(m):
        tag=m.group(0)
        if RESET not in tag and BASEX not in tag: return tag
        tag=tag.replace(RESET+' ','').replace(RESET,'').replace(BASEX+' ','').replace(BASEX,'')
        return re.sub(r'class="',r'class="b ',tag,count=1) if ' class="' in tag else re.sub(r'^<(\w+)',r'<\1 class="b"',tag)
    return re.sub(r'<(?:button|input|textarea)\b[^>]*>',f,h)
BASEX=re.search(r'style="(margin: 0; border: 0;[^"]*?box-sizing: border-box;)',SJ['pages']['SetGeneral'][0]).group(1) if re.search(r'style="(margin: 0; border: 0;[^"]*?box-sizing: border-box;)',SJ['pages']['SetGeneral'][0]) else RESET
WIN=slim(WIN)
JS=open('all.js').read()
PG=open('all.html').read()
cs=lambda i: ';'.join(f'--{n}:{p[i]}' for p,n in VARS.items())+f';--lift:{(L_,D_)[i]["lift"]};--float:{(L_,D_)[i]["float"]};--scrim:{(L_,D_)[i]["scrim"]};--ring:{(L_,D_)[i]["ring"]};--stage:{("#e9e9e9","#0b0b0b")[i]};--ctl:{("#ececec","#313131")[i]};--hv:{("#dfdfdf","#232323")[i]};--trk:{("#dadada","#1c1c1c")[i]};--thb:{("#ffffff","#3a3a3a")[i]}'
CSS=open('all.css').read().replace('__LT__',cs(0)).replace('__DK__',cs(1)).replace('__FONT__',FONT)
gcss=re.sub(r'#ececec|#ebebeb','var(--line)',SJ['css'])
views=[{k:x for k,x in d.items() if x not in('',0) or k in('M',)} for d in V]
JS=JS.replace('__V__',json.dumps(views,ensure_ascii=False)).replace('__G__',json.dumps([dict(k=a,n=b,w=c,h=d,t=e) for a,b,c,d,e in GP],ensure_ascii=False)).replace('__K__',json.dumps({k.lower():x[1] for k,x in SL.items()}))
html=page('全部情况',PG.replace('__WIN__',WIN),1440,900,CSS+gcss,JS)
open('project/All.dc.html','w').write(html)
print(len(V),'cases',len(html),'bytes','vars',len(VARS),{n:p for p,n in VARS.items() if n.startswith('x')})
