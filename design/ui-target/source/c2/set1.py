# ================= settings: the whole window. Every page is written once; it renders static (any state) or live =================
SW,SH=880,620
NAV=[('general','General','gear'),('providers','Providers','blocks'),('channels','Channels','hash'),('capabilities','Capabilities','plug'),('resources','Resources','drive'),('computers','Computers','monitor'),('security','Security &amp; Access','shield')]
LIVE=False;NARROW=False;ST={}
hole=lambda x: '{{ '+x+' }}'
UA,UW=set(),set()
def act(name,x,loop=False):
    if not LIVE: return x
    if not loop: UA.add(name)
    i=x.index('<button type="button"'); return x[:i]+f'<button type="button" onClick="{hole(name if loop else "a."+name)}"'+x[i+len('<button type="button"'):]
def when(name,x,static=True):
    if not LIVE: return x if ST.get(name,static) else ''
    UW.add(name); return f'<sc-if value="{hole("w."+name)}" hint-placeholder-val="{hole("true" if static else "false")}">{x}</sc-if>'
def loop_if(name,x): return f'<sc-if value="{hole(name)}" hint-placeholder-val="{hole("true")}">{x}</sc-if>'
GO_=['Observer','Chat only','Collaborator'];RO_=['Automatic','Mentions only']
OPTS={'scale':['Compact','Default','Large','XL'],'theme':['System','Light','Dark'],'computer':['MacBook Pro','Studio Mac'],'host':['MacBook Pro','Studio Mac'],'fallback':['Off','Claude Code','Antigravity','Cursor'],'scope':['Router','Project defaults','Project'],'project':['星桥支付','家庭影音库','个人博客'],'methx':['ChatGPT','API key','Device code'],'metho':['Browser','API key'],
 'reply1':RO_,'guest1':GO_,'reply2':RO_,'guest2':GO_,'reply3':RO_,'guest3':GO_}
CUR={'scale':1,'theme':0,'computer':0,'host':0,'fallback':0,'scope':1,'project':0,'methx':0,'metho':0,'reply1':1,'guest1':1,'reply2':0,'guest2':0,'reply3':1,'guest3':0}
LOCK={'computer':[('Tokyo Mini','Offline')],'host':[('Tokyo Mini','Offline')]}
def S_(k,label,t):
    if not LIVE: return qs(OPTS[k][ST.get('v_'+k,CUR[k])],label,t)
    trig=act('open_'+k,qs(hole('v.'+k),label,t)); rows=''
    fit=lambda x: x.replace('padding: 0 16px','padding: 0 12px').replace('role="menuitem"','role="menuitem" class="mi"',1)
    for i,x in enumerate(OPTS[k]):
        ck=f'<sc-if value="{hole(f"c.{k}{i}")}" hint-placeholder-val="{hole("false")}">{IK.ui("check")}</sc-if>'
        rows+=act(f'pick_{k}{i}',fit(mr(x,t,tail=ck)))
    rows+=''.join(fit(mr(a,t,'off',tr=b)) for a,b in LOCK.get(k,[]))
    w=max(144,max(len(x.encode('gbk'))*7.4+56 for x in OPTS[k])+(40 if k in LOCK else 0))
    up='bottom: 36px' if k in('reply3','guest3') else 'top: 36px'
    return f'<div style="position: relative">{trig}<sc-if value="{hole("m."+k)}" hint-placeholder-val="{hole("false")}"><div style="position: absolute; right: -12px; {up}; z-index: 3">{mbox(rows,int(w),t,label)}</div></sc-if></div>'
def W_(k,on,label,t):
    if not LIVE: return sw(ST.get('s_'+k,on),label,t)
    UA.add('tg_'+k); s_='A' if t is A else 'B'
    return f'<button type="button" role="switch" aria-checked="{hole("s."+k)}" aria-label="{label}" onClick="{hole("a.tg_"+k)}" style="{BASE} padding: 4px; width: 40px; height: 24px; flex: none; border-radius: 9999px; background: {hole("sb"+s_+"."+k)}; display: flex; justify-content: {hole("sj."+k)}"><span style="width: 16px; height: 16px; border-radius: 9999px; background: #ffffff"></span></button>'
# ---- frame ----
def snav(on,t):
    o='';s_='A' if t is A else 'B'
    for k,x,i in NAV:
        b=r(x,t,'' if LIVE else t['sel'] if k==on else '',lead=IK.ui(i),sh=k==on and not LIVE)
        if k=='resources': b=b.replace('</button>',when('due',blue_n(hole('due') if LIVE else 2,t))+'</button>')
        if k=='computers': b=b.replace('</button>',when('join',blue_n(1,t))+'</button>')
        if LIVE: b=re.sub(r'style="([^"]*?);?"',lambda m: f'class="nav" aria-current="{hole("nc."+k)}" style="{m.group(1)}; background: {hole("nb"+s_+"."+k)}; box-shadow: {hole("ns"+s_+"."+k)}"',act('go_'+k,b),count=1)
        elif k==on: b=b.replace('<button type="button"','<button type="button" aria-current="page"',1)
        o+=b
    return f'<div style="width: 200px; flex: none; box-sizing: border-box; padding: 0 8px; background: {t["side"]}; display: flex; flex-direction: column">{head("Settings",t=t).replace("padding: 0 12px 0 20px","padding: 0 12px")}<nav aria-label="Settings categories" style="display: flex; flex-direction: column; gap: 4px">{o}</nav></div>'
def shead(title,t,acts='',meta='',back=''):
    return f'<div style="height: 44px; flex: none; box-sizing: border-box; padding: 0 12px 0 {12 if back else 20}px; display: flex; align-items: center; gap: {4 if back else 8}px">{act("go_"+back,icb("back","Back to "+back.capitalize(),t)) if back else ""}<h2 style="margin: 0; font-size: 15px; font-weight: 600; line-height: 20px">{title}</h2>{small(meta,t["soft"]) if meta else ""}<span style="flex: 1"></span><span style="display: flex; align-items: center; gap: 4px">{acts}{act("close",icb("x","Close settings",t))}</span></div>'
def rfr(k,t,label='Refresh'):
    b=icb('refresh',label,t)
    if not LIVE: return b
    return when('rf0',act('rf',b))+when('rf1',f'<span role="status" aria-label="Refreshing" style="width: 32px; height: 32px; display: grid; place-items: center">{SPIN(t["soft"])}</span>',False)
WSH=lambda t: '0 0 0 1px rgb(0 0 0 / 0.05), 0 24px 64px rgb(0 0 0 / 0.24)' if t is A else f'0 0 0 1px {B["sel"]}, 0 24px 64px rgb(0 0 0 / 0.5)'
def swin(on,sect,t=A,h=SH,sh=False): return f'<div role="dialog" aria-label="Settings" style="position: relative; width: {SW}px; height: {h}px; border-radius: 24px; overflow: hidden; background: {t["base"]}; color: {t["ink"]};{" box-shadow: "+WSH(t)+";" if sh else ""} display: flex; font-size: 14px; line-height: 20px; text-align: left">{snav(on,t)}{sect}</div>'
FLOW='flex: 1; min-height: 0; overflow: auto; scrollbar-width: none;'
def sect_(pg,h=FLOW):
    hd,body,ft=(list(pg)+[''])[:3]
    return f'<section style="flex: 1; min-width: 0; display: flex; flex-direction: column">{hd}<div class="sc" style="{h} padding: 0 8px {8 if ft else 20}px; display: flex; flex-direction: column; gap: 16px">{body}</div>{ft}</section>'
GCSS=lambda t: f'.gr>*{{position:relative}}.gr>*+*::before{{content:"";position:absolute;left:12px;right:12px;top:0;height:1px;background:{t["sel"]}}}.gr>.rw:hover::before,.gr>.rw:hover+*::before{{background:transparent}}'
def grp_(label,rows,right='',t=A): return f'<div>{sh_(label,right,t) if label else ""}<div class="gr">{"".join(rows)}</div></div>'
RW=lambda title,ctl='',meta='',desc='',t=A,lead='',gap=0: qrow(title,ctl,meta,desc,t,lead,gap)
def link_(row,name,loop=False):
    """a whole row that opens something"""
    x=row.replace('<div style="','<button type="button" class="rw" style="'+BASE+' width: 100%; border-radius: 16px; ',1)[:-6]+'</button>'
    return act(name,x,loop)
dm=lambda x,t: f'<span style="color: {t["dis"]}">{x}</span>'
tlink=lambda x,t,c='': f'<button type="button" class="tl" style="{BASE} padding: 0; font-size: 12px; line-height: 16px; font-weight: 500; color: {c or t["ink"]}">{x}</button>'
busy_=lambda x,t: spn(t,x)
def ask(k,row,confirm,ok,t,desc='',extra=''):
    """a row that asks in place: Cancel left, the action filled, same height"""
    return when('n_'+k,row)+when('q_'+k,RW(confirm,act('no',qb('Cancel',t,False))+act('yes_'+k,bx(ok,'dan',t)),'',desc,t)+extra,False)
def fline(label,f_,b,t,w=280): return f'<div style="min-height: 48px; box-sizing: border-box; padding: 8px 12px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">{label}</span><div style="width: {w}px">{f_}</div>{b}</div>'
def bind(f_,name,h_):
    if not LIVE: return f_
    UA.add(h_); return re.sub(r' value="[^"]*"',f' value="{hole(name)}" onChange="{hole("a."+h_)}"',f_,count=1)
# ---- pages: (header, body[, footer]) ----
def pg_general(t):
    ver_=lambda b: RW('Version',b,'v0.6.0',t=t)
    return shead('General',t),grp_('',[RW('Interface scale',S_('scale','Interface scale',t),t=t),RW('Theme',S_('theme','Theme',t),t=t),RW('Notify me when it’s my turn',W_('notify',True,'Notify me when it’s my turn',t),t=t),when('chk0',ver_(act('check',qb('Check for updates',t))))+when('chk1',ver_(busy_('Checking for updates',t)),False)+when('chk2',ver_(qv('Up to date',t)),False)],t=t)
PD=[('C','Claude Code','2.4.1',2),('X','Codex','0.92.0',1),('A','Antigravity','1.3.0',2),('U','Cursor','2026.12.18',2),('K','Kimi Code','0.41.0',0),('D','DeepSeek','1.8.2',0),('O','OpenCode','1.6.0',0),('P','Pi','0.9.4',0)]
def pg_providers(t):
    ok=lambda n_,v: link_(RW(n_,qgo('Signed in',t),v,t=t),'x.go',True)
    no=lambda n_,v: RW(n_,act('x.go',qb('Sign in',t),True),v,t=t)
    of=lambda n_: RW(n_,act('x.go',qb('Install',t),True),t=t)
    ing=lambda n_: RW(n_,qv('34%',t,lead=SPIN(t['soft']))+act('x.no',qb('Cancel',t),True),t=t,gap=4)
    if LIVE:
        N_,V=hole('x.n'),hole('x.v')
        on_=[f'<sc-for list="{hole("pv.on")}" as="x" hint-placeholder-count="4">{loop_if("x.ok",ok(N_,V))}{loop_if("x.nk",no(N_,V))}</sc-for>'];off_=[f'<sc-for list="{hole("pv.off")}" as="x" hint-placeholder-count="4">{loop_if("x.idle",of(N_))}{loop_if("x.ing",ing(N_))}</sc-for>']
    else: on_=[(ok if s_==2 else no)(n_,v) for l,n_,v,s_ in PD if s_];off_=[of(n_) for l,n_,v,s_ in PD if not s_]
    return shead('Providers',t,rfr('p',t)),grp_('',[RW('Computer',S_('computer','Computer',t),t=t),RW('Fallback',S_('fallback','Fallback',t),desc='Takes over when a provider hits its limit',t=t)],t=t)+grp_('Installed',on_,t=t)+when('off',grp_('Not installed',off_,t=t))
def pg_claude(t):
    who=hole('pr.n') if LIVE else 'Claude Code';ac='lin@example.com'
    a=RW('Account',act('switch',qb('Switch account',t,False))+act('ask_acc',qb('Sign out',t)),ac,t=t)
    wt=when('sw1',RW('Finish signing in on the page that opened',act('noswitch',qb('Cancel',t)),t=t,lead=SPIN(t['soft'])),False)
    vv=hole('pr.v') if LIVE else '2.4.1';nx=hole('pr.nx') if LIVE else '2.4.3'
    v_=when('up1',RW('Version',act('update',qb('Update to '+nx,t)),vv,t=t))+when('up2',RW('Version',busy_('Updating',t),vv,t=t),False)+when('up0',RW('Version',qv('Up to date',t),vv,t=t),False)
    return shead(who,t,back='providers'),grp_('',[when('sw0',ask('acc',a,f'Sign out of {who}?','Sign out',t))+wt,v_],t=t)
def pg_signin(t):
    who=hole('pr.n') if LIVE else 'Codex'
    mt=when('isx',RW('Sign-in method',S_('methx','Sign-in method',t),t=t))+(when('nox',RW('Sign-in method',S_('metho','Sign-in method',t),t=t),False) if LIVE else '')
    ln=lambda ph,label,nm,h_,pw=False: bind(inp(ph,'',t,32,'live',pw=pw,label=label),nm,h_)
    wrow=RW('Finish signing in on the page that opened',act('nowait',qb('Cancel',t,False))+when('cp0',act('copy',qb('Copy link',t)))+when('cp1',qb('Copied',t),False),t=t,lead=SPIN(t['soft']))
    prow_=fline('Code or redirect URL',ln('Paste it here if nothing happens','Code or redirect URL','cval','code'),when('cd0',qb('Submit',t,None,off=True))+when('cd1',act('inok',bx('Submit','pri',t)),False),t)
    m0=when('m0',when('wait0',RW(hole('sg.a') if LIVE else 'Sign in with ChatGPT',act('wait',bx('Continue in browser','pri',t)),desc='Opens the sign-in page in your browser',t=t))+when('wait1',wrow+prow_,False))
    m1=when('m1',fline('API key',ln('sk-…','API key','kval','key',True),when('key0',qb('Save',t,None,off=True))+when('key1',act('inok',bx('Save','pri',t)),False),t),False)
    m2=when('m2',RW(f'<span style="font-family: {MONO}">WDJB-MJHT</span>',when('cp0',act('copy',qb('Copy code',t,False)))+when('cp1',qb('Copied',t,False),False)+act('wait2',bx('Open page','pri',t)),desc='Enter this code on the verification page',t=t),False)
    return shead('Sign in to '+who,t,back='providers'),grp_('',[mt,m0+m1+m2],t=t)
GRPS=[('支付组日报群','3 guests',1),('影音库讨论','0 guests',2),('论文排版','1 guest',3)]
def pg_channels(t):
    dis=RW('Also dissolve project groups',W_('dissolve',False,'Also dissolve project groups',t),t=t)
    bot=when('ch0',ask('feishu',RW('Bellwood',act('ask_feishu',qb('Disconnect',t)),desc='Connected, owner 林一',t=t),'Disconnect Bellwood?','Disconnect',t,'Project groups stop getting replies',dis))
    bot+=when('ch1',RW('Not connected',act('connect',qb('Connect',t)),desc='Add the bot by scanning a code',t=t),False)
    q_=f'<div style="padding: 12px 12px 20px; display: grid; place-items: center"><div style="padding: 12px; border-radius: 12px; background: #ffffff; box-shadow: inset 0 0 0 1px {A["sel"]}">{qr_(A["ink"],144)}</div></div>'
    bot+=when('ch2',f'<div>{RW("Scan with Lark or Feishu",act("noconnect",qb("Cancel",t)),t=t)}{q_}</div>',False)
    host=when('ch0',RW('Host computer',S_('host','Host computer',t),desc='Runs the bot and answers in every group',t=t))
    if NARROW:
        ln=lambda a,b: f'<div style="height: 32px; display: flex; align-items: center; justify-content: space-between; color: {t["soft"]}">{a}{b}</div>'
        gr=[f'<div style="padding: 12px 12px 8px; display: flex; flex-direction: column; gap: 4px"><span>{nm}{qmeta(c,t)}</span>{ln("Replies",S_(f"reply{i}","Replies",t))}{ln("Guest access",S_(f"guest{i}","Guest access",t))}</div>' for nm,c,i in GRPS];hd_=''
    else:
        cl=lambda x,w: f'<div style="width: {w}px; display: flex; justify-content: flex-end">{x}</div>'
        gr=[RW(nm,cl(S_(f'reply{i}','Replies',t),136)+cl(S_(f'guest{i}','Guest access',t),136),c,t=t) for nm,c,i in GRPS]
        hd_=f'<span style="display: flex">{cl("Replies",136)}{cl("Guest access",136)}</span>'
    more=f'<div style="padding: 4px 0 0">{when("rs0",act("resync",qb("Resync all",t,None).replace("margin: 0;","margin: 0 0 0 12px;",1)))}{when("rs1",f"""<div style="height: 32px; padding: 0 12px; display: flex; align-items: center">{busy_("Resyncing",t)}</div>""",False)}{when("rs2",f"""<div style="height: 32px; padding: 0 12px; display: flex; align-items: center">{qv("Resynced",t)}</div>""",False)}</div>'
    return shead('Channels',t,rfr('c',t)),grp_('Lark / Feishu',[bot,host],t=t)+when('ch0',f'<div>{sh_("Project groups",hd_,t)}<div class="gr">{"".join(gr)}</div>{more}</div>')
CAPS=[('Shared',[('c1','playwright','MCP server',True,()),('c2','github','MCP server',True,()),('c3','figma','MCP server, 2 providers',False,()),('c4','Skills','',True,('release-notes','changelog','frontend-design'))]),('Claude Code',[('c5','Skills','',True,('commit','review-pr','test-writer')),('c6','Built-in','',True,('WebSearch','WebFetch')),('','pdf-tools','Skill',None,())]),('Codex',[('c7','Skills','',True,('commit','release-notes'))])]
def pg_cap(t):
    pd=when('proj',when('cus1',RW('Project defaults',act('reset',qb('Reset',t)),(hole('cusn') if LIVE else '1')+' custom',t=t),False)+when('cus0',RW('Project defaults',qv('Inherited',t),t=t),False),False)
    top_=RW('Applies to',S_('scope','Applies to',t),t=t)+when('proj',RW('Project',S_('project','Project',t),t=t),False)+when('nort',RW('Computer',S_('computer','Computer',t),t=t)+link_(RW('CLI config sync',qgo(hole('syd') if LIVE else '3 changes',t),t=t),'go_sync'))+pd
    f_=f'<label style="height: 48px; box-sizing: border-box; padding: 0 12px; display: flex; align-items: center; gap: 8px; color: {t["soft"]}">{IK.ui("search")}<input type="text" aria-label="Search capabilities" placeholder="Search capabilities" value="" style="{BASE} --ph: {t["soft"]}; cursor: text; flex: 1; min-width: 0; padding: 0; outline: none; font-size: 14px; line-height: 20px; color: {t["ink"]}"></label>'
    f_=bind(f_,'find','find');out=''
    for g_,rows in CAPS:
        L=''
        for k,nm,c,on,kids in rows:
            if on is None: x=RW(nm,qv('Global only',t),c,t=t)
            elif kids:
                kd=''.join(f'<div style="height: 32px; padding: 0 12px 0 24px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">{q}</span>{W_(f"{k}_{i}",True,q,t)}</div>' for i,q in enumerate(kids))
                ch=when('x0_'+k,act('ex_'+k,icb('down','Show '+nm.lower(),t,24,color=t['soft'])))+when('x1_'+k,act('ex_'+k,icb('upc','Hide '+nm.lower(),t,24,color=t['soft'])),False)
                x=f'<div>{RW(nm,ch+W_(k,True,nm,t),(hole("kn."+k) if LIVE else str(len(kids)))+f" of {len(kids)} on",t=t,gap=8)}{when("x1_"+k,f"""<div style="padding-bottom: 12px; display: flex; flex-direction: column; gap: 4px">{kd}</div>""",False)}</div>'
            else: x=RW(nm,when('cu_'+k,act('un_'+k,qb('Reset',t,False)),False)+W_(k,on,nm,t),c,t=t,gap=4)
            L+=when('sh_'+(k or 'pdf'),x)
        n_=sum(1 for r_ in rows if r_[3] is not None);on_=sum(1 for r_ in rows if ST.get('s_'+r_[0],r_[3]))
        out+=when('gs_'+g_.split()[0],grp_(g_,[L],f'<span>{hole("gn."+g_.split()[0]) if LIVE else on_} of {n_} on</span>',t))
    out+=when('nomatch',f'<p style="margin: 0; height: 48px; padding: 0 12px; line-height: 48px; color: {t["soft"]}">No matches</p>',False)
    return shead('Capabilities',t,rfr('k',t)),grp_('',[top_,f_],t=t)+out
SYN=[('m1','github','Add to Codex, Cursor','Remove from Claude Code',True),('m2','playwright','All synced','Remove from 3 providers',True),('m3','old-search','All synced','Remove from 3 providers',False),('k1','release-notes','Add to Codex','Not synced',True),('k2','changelog','All synced, 1 kept as is','Remove from 2 providers',True)]
def pg_sync(t):
    def it(k,nm,a,b,on):
        rd=b.startswith('Remove')
        return when('sy_'+k,RW(nm,when('so_'+k,qv(hole('sd.'+k) if LIVE else a,t),on)+when('sf_'+k,qv(b,t),not on)+W_(k,on,nm,t),t=t,gap=12))
    ft_=lambda x,b: f'<div style="height: 64px; flex: none; box-sizing: border-box; padding: 0 20px; border-top: 1px solid {t["sel"]}; display: flex; align-items: center"><span style="flex: 1; min-width: 0">{x}</span>{b}</div>'
    sf=lambda x: f'<span style="color: {t["soft"]}">{x}</span>'
    ft=when('f0',ft_(sf('Everything is synced'),''),False)+when('f1',ft_(sf((hole('syn') if LIVE else '3 changes')+' to sync'),act('sync',bx('Sync','pri',t))))+when('f2',ft_(hole('cutq') if LIVE else 'Remove 1 MCP server from 3 providers?',act('nosync',qb('Cancel',t,False))+act('dosync',bx('Remove and sync','dan',t))),False)+when('f3',ft_(sf((hole('syn') if LIVE else '3 changes')+' to sync'),bx('Sync','pri',t,st='busy')),False)
    return shead('CLI config sync',t,rfr('s',t,'Rescan'),back='capabilities'),grp_('MCP servers',[it(*x) for x in SYN[:3]],t=t)+grp_('Skills',[it(*x) for x in SYN[3:]],t=t)+grp_('Connectors',[RW('Slack',qv('Can’t be synced',t),'Tied to its Claude Code account',t=t)],t=t),ft
kv=lambda a,b,c,t: f'<div style="height: 32px; padding: 0 12px; display: flex; align-items: center; gap: 16px"><span style="flex: 1">{a}</span><span style="font-size: 12px; color: {t["soft"]}; font-variant-numeric: tabular-nums">{b}</span><span style="width: 72px; text-align: right; color: {t["soft"]}; font-variant-numeric: tabular-nums">{c}</span></div>'
def pg_res(t):
    hl=lambda k,v: hole('st.'+k) if LIVE else v
    I=[('r1','fix/retry-cache','Unmerged branch, 星桥支付, 1.2 GB','Delete…'),('r2','node server.js','Leftover process, PID 48213','Stop…')]
    rv=[when(k,RW(a,act('keep_'+k,qb('Keep',t,False))+act('del_'+k,qb(c,t)),desc=b,t=t)) for k,a,b,c in I];kp=[when('kp_'+k,RW(a,act('unkeep_'+k,qb('Allow cleanup',t)),desc=b,t=t),False) for k,a,b,c in I]
    rev=when('due',grp_('Needs review',rv,f'<span>{hole("due") if LIVE else 2}</span>',t))
    cl_=lambda b: RW('12 workspaces, 3 branches',b,desc='1.8 GB can be freed',t=t)
    cl=when('cl0',cl_(act('clean',qb('Clean up',t))))+when('cl1',cl_(busy_('Cleaning up',t)),False)+when('cl2',RW('Nothing to clean',desc='Cleaned 12 workspaces, 3 branches',t=t),False)
    bk=[('Worker workspaces',hl('n','18')+' folders',hl('w','3.1 GB')),('Delivered files','214 files','620 MB'),('Uploads','96 files','410 MB'),('Database','48,120 records','320 MB'),('Daemon logs','7 files','70 MB'),('Background processes','',hl('p','3'))]
    lst=f'<div style="padding: 8px 0 0">{"".join(kv(a,b,c,t) for a,b,c in bk)}</div>'
    return shead('Resources',t,rfr('r',t)),grp_('',[RW('Computer',S_('computer','Computer',t),t=t)],t=t)+rev+grp_('Storage',[cl,lst],f'<span>{hl("t","4.5 GB")}</span>',t)+when('kept',grp_('Kept',kp,t=t),False)
def rnm_(k,v,t):
    f_=bind(inp('Name',v,t,32,'live',label='Computer name'),'draft','draft')
    return f'<div style="min-height: 48px; box-sizing: border-box; padding: 8px 12px 8px 0; display: flex; align-items: center"><div style="flex: 1; min-width: 0; margin-right: 8px">{f_}</div>{act("noname",qb("Cancel",t,False))}{act("name",bx("Save","pri",t))}</div>'
def pg_comp(t):
    jn=when('join',grp_('Waiting to join',[when('join0',RW('Office iMac',act('verify',bx('Verify','pri',t)),'macOS',t=t))+when('join1',RW('482 913',act('nojoin',qb('Doesn’t match',t,False))+act('dojoin',bx('Match','pri',t)),'Is this number on Office iMac?',t=t),False)],'<span>1</span>',t))
    def pc(k,nm,d,rm=True,on=True,rn=True):
        n_=hole('nm.'+k) if LIVE else nm
        dots=act('mo_'+k,qm('More for '+nm,t))
        if LIVE:
            fit=lambda x: x.replace('padding: 0 16px','padding: 0 12px').replace('role="menuitem"','role="menuitem" class="mi"',1)
            its=(act('ren_'+k,fit(mr('Rename',t))) if rn else '')+(act('ask_'+k,fit(mr('Remove',t,c=t['t']['red']))) if rm else '')
            dots=f'<div style="position: relative">{dots}<sc-if value="{hole("m.mo_"+k)}" hint-placeholder-val="{hole("false")}"><div style="position: absolute; right: -8px; top: 36px; z-index: 3">{mbox(its,144,t,nm)}</div></sc-if></div>'
        row=RW(n_ if on else dm(n_,t),dots,d,t=t)
        x=ask(k,row,f'Remove {n_}?','Remove',t) if rm else row
        return when('pc_'+k,when('ed0_'+k,x)+when('ed1_'+k,rnm_(k,nm,t),False)) if rn else when('pc_'+k,x)
    rl=fline('Relay URL',inp('https://relay.example.com','',t,32,'live',label='Relay URL'),act('norelay',qb('Use default',t)),t)
    gh=when('gh0',ask('gh',RW('linyi',act('ask_gh',qb('Sign out',t)),'GitHub',t=t),'Sign out of linyi?','Sign out',t,'This computer stops seeing the others'))
    gh+=when('gh1',RW('Not signed in',when('rl0',act('relay',qb('Use my relay',t,False)))+act('login',bx('Sign in with GitHub','pri',t)),desc='Sign in to see your other computers here',t=t)+when('rl1',rl,False),False)
    gh+=when('gh2',RW(f'Enter <span style="font-family: {MONO}">WDJB-MJHT</span> on GitHub',act('nologin',qb('Cancel',t,False))+bx('Open page','pri',t),desc='github.com/login/device',t=t,lead=SPIN(t['soft'])),False)
    return shead('Computers',t),jn+grp_('Account',[gh],t=t)+grp_('Your computers',[pc('mb','MacBook Pro','This computer',False),pc('st','Studio Mac','Same network'),pc('im','Office iMac','Through relay') if LIVE else '',pc('ty','Tokyo Mini','Offline, last seen 2d ago',True,False,False)],t=t)
def pg_sec(t):
    lk=when('all0',act('all',tlink('Sign out all',t)))+when('all1',act('doall',tlink('Confirm sign out all',t,t['t']['red'])),False)
    qr=f'<div style="padding: 4px 12px 16px; display: flex; flex-direction: column; align-items: center; gap: 12px"><div style="padding: 12px; border-radius: 12px; background: #ffffff; box-shadow: inset 0 0 0 1px {A["sel"]}">{qr_(A["ink"],144)}</div><span style="color: {t["soft"]}; font-variant-numeric: tabular-nums">Expires in {hole("left") if LIVE else "4:32"}</span></div>'
    q0=RW('Sign in on another device',when('qr0',act('qr',qb('Show QR code',t)))+when('qr1',act('qr',qb('Hide',t)),False),desc='Scan the code with your phone',t=t)
    return shead('Security &amp; Access',t),grp_('',[f'<div>{q0}{when("qr1",qr,False)}</div>'],t=t)+grp_('Signed-in browsers',[ask('me',RW('Chrome on Mac',act('ask_me',qb('Sign out',t)),'This browser',t=t),'Sign out of this browser?','Sign out',t),when('b_sf',RW('Safari on iPhone',act('out_sf',qb('Sign out',t)),'2h ago',t=t)),when('b_ed',RW('Edge on Windows',act('out_ed',qb('Sign out',t)),'Dec 19',t=t))],when('others',lk),t)
PAGES=[('general','general',pg_general,'General'),('providers','providers',pg_providers,'Providers'),('claude','providers',pg_claude,'Claude Code'),('codex','providers',pg_signin,'登录 Codex'),('channels','channels',pg_channels,'Channels'),('capabilities','capabilities',pg_cap,'Capabilities'),('sync','capabilities',pg_sync,'CLI config sync'),('resources','resources',pg_res,'Resources'),('computers','computers',pg_comp,'Computers'),('security','security',pg_sec,'Security &amp; Access')]
def sphone(on,pg,t=A,h=844,back=False):
    hd,body,ft=(list(pg)+[''])[:3]
    ri=hd[hd.index('<span style="flex: 1"></span>')+len('<span style="flex: 1"></span>'):hd.rindex('</div>')]
    ttl=re.search(r'<h2[^>]*>(.*?)</h2>',hd).group(1)
    top_=f'<div style="height: 44px; flex: none; box-sizing: border-box; padding: 0 12px 0 {12 if back else 20}px; display: flex; align-items: center; gap: {4 if back else 8}px">{icb("back","Back",t) if back else ""}<h2 style="margin: 0; flex: 1; min-width: 0; font-size: 15px; font-weight: 600; line-height: 20px">{ttl if back else "Settings"}</h2>{ri}</div>'
    pl=''.join(f'<button type="button"{" aria-current=page" if k==on else ""} style="{BASE} height: 32px; padding: 0 12px; flex: none; border-radius: 9999px; display: flex; align-items: center; gap: 4px; font-size: 14px; line-height: 20px; white-space: nowrap; color: {t["ink"] if k==on else t["soft"]};{" background: "+t["sel"]+"; box-shadow: "+t["shadow"]+";" if k==on else ""}">{x}{blue_n(2,t) if k=="resources" else blue_n(1,t) if k=="computers" else ""}</button>' for k,x,_i in NAV)
    i=[k for k,_x,_i in NAV].index(on)
    strip='' if back else f'<nav aria-label="Settings categories" style="height: 40px; flex: none; padding: 0 8px; overflow: hidden"><div style="display: flex; gap: 4px; margin-left: -{[0,0,150,0,330,0,0][i]}px">{pl}</div></nav>'
    return f'<div role="dialog" aria-label="Settings" style="width: 390px; height: {h}px; box-sizing: border-box; padding-top: 12px; overflow: hidden; background: {t["base"]}; color: {t["ink"]}; display: flex; flex-direction: column; font-size: 14px; line-height: 20px; text-align: left">{top_}{strip}<div style="flex: 1; min-height: 0; overflow: hidden; padding: 8px 8px 20px; display: flex; flex-direction: column; gap: 16px">{body}</div>{ft}</div>'
