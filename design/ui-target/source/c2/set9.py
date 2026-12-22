# ==== the settings pages, quieter: the name on the left, one thing on the right, no explanations.
# Everything is drawn by kit; a thin-line button only where nothing else says what will happen ====
v_=lambda x,t: f'<span style="color: {t["soft"]}; white-space: nowrap; font-variant-numeric: tabular-nums">{x}</span>'
def qs(v,label,t=A,last=True,off=False,st=''): return f'<button type="button" aria-label="{label}" aria-haspopup="listbox"{" disabled" if off else ""} style="{BASE} height: 36px; padding: 0 8px 0 12px;{" margin-right: -8px;" if last else ""} flex: none; border-radius: 9999px; background: {t["hover"] if st else "transparent"}; color: {t["dis"] if off else t["soft"]}; display: flex; align-items: center; gap: 6px; {TXT}; white-space: nowrap">{v}{IK.ui("down")}</button>'
def Rw(name,right,t,lead='',h=56,gap=10): return f'<div style="min-height: {h}px; box-sizing: border-box; padding: 8px 12px; display: flex; align-items: center; gap: 16px"><span style="flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; overflow-wrap: anywhere">{lead}{name}</span>{f"""<span style="display: flex; align-items: center; gap: {gap}px; flex: none">{right}</span>""" if right else ""}</div>'
go__=lambda t,x='': v_(x,t)+f'<span style="color: {t["soft"]}; display: flex">{IK.ui("right")}</span>' if x else f'<span style="color: {t["soft"]}; display: flex">{IK.ui("right")}</span>'
def open_(name,x,to,t,loop=False): return link_(Rw(name,go__(t,x),t),to,loop)
def grp_(label,rows,right='',t=A): return f'<div>{sh_(label,right,t) if label else ""}<div class="gr">{"".join(rows)}</div></div>'
ld_=lambda t: spn(t)
def sbtn(k,label,t,s=32): return icb(k,label,t,s,color=t['soft'])
def strp(x,t,act_='',cl=True):
    """the same strip the message box has, under the bar of the page"""
    return K.strip(x,KT(t),act_,cl,px=28).replace('padding: 10px 12px 10px 28px','padding: 6px 20px 10px 28px').replace('padding: 10px 10px 10px 28px','padding: 6px 20px 10px 28px')
def ask(k,row,confirm_,ok,t,extra=''):
    return when('n_'+k,row)+when('q_'+k,Rw(confirm_,act('no',qb('Cancel',t,None))+act('yes_'+k,bx(ok,'dan',t)),t,gap=8)+extra,False)
def dots(k,items,t,label):
    """the three dots and what they open"""
    b=act('mo_'+k,icb('more','More for '+label,t,32,color=t['soft']).replace('flex: none;','flex: none; margin-right: -8px;',1))
    if not LIVE: return b
    fit=lambda x: x.replace('role="menuitem"','role="menuitem" class="mi"',1)
    its=''.join(act(fn,fit(mr(x,t))) for x,fn in items)
    return f'<div style="position: relative">{b}<sc-if value="{hole("m.mo_"+k)}" hint-placeholder-val="{hole("false")}"><div style="position: absolute; right: -12px; top: 36px; z-index: 3">{mbox(its,160,t,label)}</div></sc-if></div>'
OPTS['methx']=['ChatGPT','API key','Device code'];ERR={}
def pg_general(t):
    ver=lambda b: Rw('Version',b,t,gap=4)
    return shead('General',t),grp_('',[Rw('Interface scale',S_('scale','Interface scale',t),t),Rw('Theme',S_('theme','Theme',t),t),Rw('Notify me when it’s my turn',W_('notify',True,'Notify me when it’s my turn',t),t),
        when('chk0',ver(v_('0.6.0',t)+act('check',sbtn('refresh','Check for updates',t).replace('flex: none;','flex: none; margin-right: -8px;',1))))+when('chk1',ver(ld_(t)),False)+when('chk2',ver(v_('Up to date',t)),False)+(when('chk3',ver(act('update_app',qb('Update to 0.6.1',t))),False) if not LIVE else '')],t=t)
def pg_providers(t):
    ok=lambda n_: open_(n_,'','x.go',t,True)
    no=lambda n_: open_(n_,'Signed out','x.go',t,True)
    of=lambda n_: Rw(n_,act('x.go',sbtn('download','Install '+n_,t),True).replace('flex: none;','flex: none; margin-right: -8px;',1),t)
    ing=lambda n_: Rw(n_,ld_(t)+v_('34%',t)+act('x.no',sbtn('x','Cancel',t),True).replace('flex: none;','flex: none; margin-right: -8px;',1),t,gap=8)
    if LIVE:
        N_=hole('x.n')
        on_=[f'<sc-for list="{hole("pv.on")}" as="x" hint-placeholder-count="4">{loop_if("x.ok",ok(N_))}{loop_if("x.nk",no(N_))}</sc-for>'];off_=[f'<sc-for list="{hole("pv.off")}" as="x" hint-placeholder-count="4">{loop_if("x.idle",of(N_))}{loop_if("x.ing",ing(N_))}</sc-for>']
    else: on_=[(ok if s_==2 else no)(n_) for l,n_,v,s_ in PD if s_];off_=[(ing if ST.get('ing')==l else of)(n_) for l,n_,v,s_ in PD if not s_]
    e=strp('Couldn’t install Kimi Code',t,act('retry',bx('Try again','sec',t,30))) if ST.get('fail') else ''
    return shead('Providers',t,rfr('p',t))+e,grp_('',[Rw('Computer',S_('computer','Computer',t),t),Rw('Fallback',S_('fallback','Fallback',t),t)],t=t)+grp_('Installed',on_,t=t)+when('off',grp_('Not installed',off_,t=t))
def pg_claude(t):
    who=hole('pr.n') if LIVE else 'Claude Code';nx=hole('pr.nx') if LIVE else '2.4.3';vv=hole('pr.v') if LIVE else '2.4.3'
    ver=when('up1',Rw('Version',act('update',qb('Update to '+nx,t)),t))+when('up2',Rw('Version',ld_(t),t),False)+when('up0',Rw('Version',v_(vv,t),t),False)
    sw_=when('sw0',link_(Rw('Switch account',go__(t),t),'switch'))+when('sw1',Rw('Waiting for your browser',act('noswitch',qb('Cancel',t)),t,lead=ld_(t)),False)
    return shead(who,t,back='providers'),grp_('',[Rw('Account',v_('lin@example.com',t),t),ver,sw_,ask('acc',link_(Rw('Sign out','',t),'ask_acc'),f'Sign out of {who}?','Sign out',t)],t=t)
def fl9(label,f_,b,t,w=300): return f'<div style="min-height: 56px; box-sizing: border-box; padding: 8px 12px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">{label}</span><div style="width: {w}px">{f_}</div>{b}</div>'
def pg_signin(t):
    who=hole('pr.n') if LIVE else 'Codex'
    mt=when('isx',Rw('Sign in with',S_('methx','Sign-in method',t),t))+(when('nox',Rw('Sign in with',S_('metho','Sign-in method',t),t),False) if LIVE else '')
    ln=lambda ph,label,nm,h_,pw=False: bind(inp(ph,'',t,32,'live',pw=pw,label=label),nm,h_)
    wrow=Rw('Waiting for your browser',when('cp0',act('copy',sbtn('copy','Copy link',t)))+when('cp1',f'<span style="width: 32px; display: grid; place-items: center">{IK.ui("check")}</span>',False)+act('nowait',qb('Cancel',t)),t,lead=ld_(t),gap=8)
    code_=fl9('Or paste the code',ln('','Code','cval','code'),when('cd0',bx('Submit','pri',t,st='off'))+when('cd1',act('inok',bx('Submit','pri',t)),False),t,260)
    m0=when('m0',when('wait0',f'<div style="padding: 20px 12px; display: flex; justify-content: flex-end">{act("wait",bx("Continue in browser","pri",t))}</div>')+when('wait1',wrow+code_,False))
    m1=when('m1',fl9('API key',ln('sk-…','API key','kval','key',True),when('key0',bx('Save','pri',t,st='off'))+when('key1',act('inok',bx('Save','pri',t)),False),t),False)
    m2=when('m2',Rw(f'<span style="font-family: {MONO}">WDJB-MJHT</span>',when('cp0',act('copy',sbtn('copy','Copy code',t)))+when('cp1',f'<span style="width: 32px; display: grid; place-items: center">{IK.ui("check")}</span>',False)+act('wait2',bx('Open page','pri',t)),t,gap=8),False)
    e=strp('Codex didn’t accept that code',t) if ST.get('fail') else ''
    return shead('Sign in to '+who,t,back='providers')+e,grp_('',[mt,m0+m1+m2],t=t)
GRPS=[('支付组日报群','',1),('影音库讨论','',2),('论文排版','',3)]
def pg_channels(t):
    if ST.get('empty'): return shead('Channels',t),f'<div style="flex: 1; display: grid">{K.empty(KT(t),"hash","No channels yet",act("connect",bx("Connect Lark or Feishu","sec",t)))}</div>'
    dis=Rw('Dissolve its project groups too',W_('dissolve',False,'Dissolve its project groups too',t),t)
    bot=when('ch0',ask('feishu',Rw('Bellwood',v_('Disconnected' if ST.get('fail') else 'Connected',t)+dots('feishu',[('Disconnect','ask_feishu')],t,'Bellwood'),t,gap=6),'Disconnect Bellwood?','Disconnect',t,dis))
    bot+=when('ch1',Rw('Bellwood',act('connect',bx('Connect','pri',t)),t),False)
    q_=f'<div style="padding: 12px 12px 24px; display: grid; place-items: center"><div style="padding: 12px; border-radius: 16px; background: #ffffff; box-shadow: inset 0 0 0 1px {A["line"]}">{qr_(A["ink"],144)}</div></div>'
    bot+=when('ch2',f'<div>{Rw("Scan with Lark or Feishu",act("noconnect",qb("Cancel",t)),t)}{q_}</div>',False)
    host=when('ch0',Rw('Host computer',S_('host','Host computer',t),t))
    if NARROW:
        ln=lambda a,b: f'<div style="height: 36px; display: flex; align-items: center; justify-content: space-between">{a}{b}</div>'
        gr=[f'<div style="padding: 14px 12px 10px; display: flex; flex-direction: column; gap: 4px"><span>{nm}</span>{ln(v_("Replies",t),S_(f"reply{i}","Replies",t))}{ln(v_("Guests can",t),S_(f"guest{i}","Guests can",t))}</div>' for nm,c,i in GRPS];hd_=''
    else:
        cl=lambda x,w: f'<div style="width: {w}px; display: flex; justify-content: flex-end">{x}</div>'
        gr=[Rw(nm,cl(S_(f'reply{i}','Replies',t),148)+cl(S_(f'guest{i}','Guests can',t),132),t,gap=0) for nm,c,i in GRPS]
        hd_=f'<span style="display: flex">{cl("Replies",148)}{cl("Guests can",132)}</span>'
    e=strp('Bellwood lost its connection to Lark',t,act('connect',bx('Connect again','sec',t,30))) if ST.get('fail') else ''
    return shead('Channels',t,rfr('c',t))+e,grp_('Lark / Feishu',[bot,host],t=t)+when('ch0',f'<div>{sh_("Project groups",hd_,t)}<div class="gr">{"".join(gr)}</div></div>')
def pg_cap(t):
    pd=when('proj',when('cus1',Rw((hole('cusn') if LIVE else '1')+' changed here',act('reset',qb('Reset',t)),t),False),False)
    top_=[Rw('Applies to',S_('scope','Applies to',t),t),when('proj',Rw('Project',S_('project','Project',t),t),False)+when('nort',Rw('Computer',S_('computer','Computer',t),t)),when('nort',open_('CLI config sync',hole('syd') if LIVE else '3 changes','go_sync',t))+pd]
    f_=bind(inp('Search','',t,36,'live',lead=IK.ui('search'),label='Search capabilities'),'find','find');out=''
    for g_,rows in CAPS:
        L=''
        for k,nm,c,on,kids in rows:
            if ST.get('miss'): continue
            if on is None: x=Rw(nm,v_('Global only',t),t)
            elif kids:
                kd=''.join(f'<div style="height: 40px; padding: 0 12px 0 28px; display: flex; align-items: center; gap: 8px"><span style="flex: 1">{q}</span>{W_(f"{k}_{i}",True,q,t)}</div>' for i,q in enumerate(kids))
                ch=when('x0_'+k,act('ex_'+k,sbtn('down','Show '+nm.lower(),t)))+when('x1_'+k,act('ex_'+k,sbtn('upc','Hide '+nm.lower(),t)),False)
                x=f'<div>{Rw(nm,ch+W_(k,True,nm,t),t,gap=8)}{when("x1_"+k,f"""<div style="padding-bottom: 12px">{kd}</div>""",False)}</div>'
            else: x=Rw(nm,when('cu_'+k,act('un_'+k,sbtn('refresh','Reset '+nm,t)),False)+W_(k,on,nm,t),t,gap=8)
            L+=when('sh_'+(k or 'pdf'),x)
        if not ST.get('miss'): out+=when('gs_'+g_.split()[0],grp_(g_,[L],'',t))
    out+=when('nomatch',f'<div style="height: 220px">{K.empty(KT(t),"search","No matches")}</div>',bool(ST.get('miss')))
    if ST.get('miss'): f_=f_.replace('value=""','value="部署"',1)
    return shead('Capabilities',t,rfr('k',t)),grp_('',top_,t=t)+f'<div style="padding: 0 12px">{f_}</div>'+out
def pg_sync(t):
    if ST.get('empty'): return shead('CLI config sync',t,rfr('s',t,'Rescan'),back='capabilities'),f'<div style="flex: 1; display: grid">{K.empty(KT(t),"check","Everything is in sync")}</div>'
    def it(k,nm,a,b,on): return when('sy_'+k,Rw(nm,when('so_'+k,v_(hole('sd.'+k) if LIVE else '' if a.startswith('All synced') else a,t),on)+when('sf_'+k,v_(b,t),not on)+W_(k,on,nm,t),t,gap=16))
    ft_=lambda x,b: f'<div style="height: 68px; flex: none; box-sizing: border-box; padding: 0 28px; border-top: 1px solid {t["line"]}; display: flex; align-items: center; gap: 8px"><span style="flex: 1; min-width: 0">{x}</span>{b}</div>'
    n_=hole('syn') if LIVE else '3 changes'
    ft=when('f0',ft_('Everything is in sync',''),False)+when('f1',ft_(n_,act('sync',bx('Sync','pri',t))))+when('f2',ft_(hole('cutq') if LIVE else 'Remove old-search from 3 providers?',act('nosync',qb('Cancel',t))+act('dosync',bx('Remove and sync','dan',t))),False)+when('f3',ft_(n_,bx('Sync','pri',t,st='busy')),False)
    e=strp('Not synced, Cursor is running',t,act('sync',bx('Try again','sec',t,30))) if ST.get('fail') else ''
    return shead('CLI config sync',t,rfr('s',t,'Rescan'),back='capabilities')+e,grp_('MCP servers',[it(*x) for x in SYN[:3]],t=t)+grp_('Skills',[it(*x) for x in SYN[3:]],t=t)+grp_('Connectors',[Rw('Slack',v_('Can’t be synced',t),t)],t=t),ft
def pg_res(t):
    if ST.get('load'): return shead('Resources',t),f'<div style="flex: 1; display: grid; place-items: center; padding-bottom: 40px">{m_load(t["ink"],28)}</div>'
    if ST.get('fail'): return shead('Resources',t),grp_('',[Rw('Computer',v_('Tokyo Mini',t)+f'<span style="color: {t["soft"]}; display: flex">{IK.ui("down")}</span>',t,gap=6)],t=t)+f'<div style="flex: 1; display: grid">{K.empty(KT(t),"","Can’t reach Tokyo Mini",act("rf",bx("Try again","sec",t)),"ink")}</div>'
    hl=lambda k,v: hole('st.'+k) if LIVE else v
    I=[('r1','fix/retry-cache','1.2 GB'),('r2','node server.js','Still running')]
    rv=[when(k,link_(Rw(a,go__(t,b),t),'del_'+k)) for k,a,b in I]
    rev=when('due',grp_('Needs review',rv,'',t))
    cl_=lambda b: Rw('Can be freed',b,t)
    cl=when('cl0',cl_(v_('1.8 GB',t)+act('clean',qb('Clean up',t))))+when('cl1',cl_(ld_(t)),False)+when('cl2',cl_(v_('Nothing left',t)),False)
    bk=[('Worker workspaces',hl('w','3.1 GB')),('Delivered files','620 MB'),('Uploads','410 MB'),('Database','320 MB'),('Daemon logs','70 MB')]
    return shead('Resources',t,rfr('r',t)),grp_('',[Rw('Computer',S_('computer','Computer',t),t)],t=t)+rev+grp_('Storage',[cl]+[Rw(a,v_(b,t),t,h=48) for a,b in bk],f'<span style="font-variant-numeric: tabular-nums">{hl("t","4.5 GB")}</span>',t)
def rnm_(k,v,t):
    f_=bind(inp('Name',v,t,32,'live',label='Computer name'),'draft','draft')
    return f'<div style="min-height: 56px; box-sizing: border-box; padding: 8px 12px 8px 0; display: flex; align-items: center; gap: 8px"><div style="flex: 1; min-width: 0">{f_}</div>{act("noname",qb("Cancel",t))}{act("name",bx("Save","pri",t))}</div>'
def pg_comp(t):
    jn=when('join',grp_('Waiting to join',[when('join0',Rw('Office iMac',act('verify',bx('Verify','pri',t)),t))+when('join1',Rw('Is Office iMac showing 482 913?',act('nojoin',qb('No',t))+act('dojoin',bx('Yes','pri',t)),t,gap=8),False)],'',t))
    def pc(k,nm,d,rm=True,rn=True):
        n_=hole('nm.'+k) if LIVE else nm;its=([('Rename','ren_'+k)] if rn else [])+([('Remove','ask_'+k)] if rm else [])
        row=Rw(n_,(v_(d,t) if d else '')+dots(k,its,t,nm),t,gap=6)
        x=ask(k,row,f'Remove {n_}?','Remove',t) if rm else row
        return when('pc_'+k,when('ed0_'+k,x)+when('ed1_'+k,rnm_(k,nm,t),False)) if rn else when('pc_'+k,x)
    gh=when('gh0',ask('gh',Rw('GitHub',v_('linyi',t)+dots('gh',[('Sign out','ask_gh')],t,'GitHub'),t,gap=6),'Sign out? Your other computers disappear from here.','Sign out',t))
    gh+=when('gh1',Rw('GitHub',act('login',bx('Sign in','pri',t)),t)+when('rl0',link_(Rw('Use my own relay',go__(t),t),'relay'))+when('rl1',fl9('Relay',inp('https://relay.example.com','',t,32,'live',label='Relay URL'),act('norelay',sbtn('x','Use default',t)),t),False),False)
    gh+=when('gh2',Rw(f'<span>Enter <span style="font-family: {MONO}">WDJB-MJHT</span> on GitHub</span>',act('nologin',qb('Cancel',t))+bx('Open page','pri',t),t,lead=ld_(t),gap=8),False)
    e=strp('Can’t see your other computers right now',t,act('rf',bx('Try again','sec',t,30))) if ST.get('fail') else ''
    return shead('Computers',t)+e,jn+grp_('Account',[gh],t=t)+grp_('Your computers',[pc('mb','MacBook Pro','This computer',False),pc('st','Studio Mac',''),pc('im','Office iMac','') if LIVE else '',pc('ty','Tokyo Mini','Offline',True,False)] if not ST.get('fail') else [pc('mb','MacBook Pro','This computer',False)],t=t)
def pg_sec(t):
    lk=when('all0',act('all',f'<button type="button" class="tl" style="{BASE} padding: 0; height: 32px; {TXT}; color: inherit">Sign out all</button>'))+when('all1',act('doall',f'<button type="button" class="tl" style="{BASE} padding: 0; height: 32px; {TXT}; color: {t["ink"]}">Sign out all?</button>'),False)
    qr=f'<div style="padding: 4px 12px 24px; display: flex; flex-direction: column; align-items: center; gap: 12px"><div style="padding: 12px; border-radius: 16px; background: #ffffff; box-shadow: inset 0 0 0 1px {A["line"]}">{qr_(A["ink"],144)}</div>{v_((hole("left") if LIVE else "4:32")+" left",t)}</div>'
    dn=lambda k: f'<span style="color: {t["soft"]}; display: flex">{IK.ui(k)}</span>'
    q0=when('qr0',link_(Rw('Sign in on another device',dn('down'),t),'qr'))+when('qr1',link_(Rw('Sign in on another device',dn('upc'),t),'qr'),False)
    br=lambda k,n,w: Rw(n,v_(w,t)+dots(k,[('Sign out',('ask_' if k=='me' else 'out_')+k)],t,n),t,gap=6)
    return shead('Security &amp; Access',t),grp_('',[f'<div>{q0}{when("qr1",qr,False)}</div>'],t=t)+grp_('Signed-in browsers',[ask('me',br('me','Chrome on Mac','This browser'),'Sign out of this browser?','Sign out',t),when('b_sf',br('sf','Safari on iPhone','2h ago')),when('b_ed',br('ed','Edge on Windows','Dec 19'))],when('others',lk),t)
PAGES=[('general','general',pg_general,'General'),('providers','providers',pg_providers,'Providers'),('claude','providers',pg_claude,'Claude Code'),('codex','providers',pg_signin,'登录 Codex'),('channels','channels',pg_channels,'Channels'),('capabilities','capabilities',pg_cap,'Capabilities'),('sync','capabilities',pg_sync,'CLI config sync'),('resources','resources',pg_res,'Resources'),('computers','computers',pg_comp,'Computers'),('security','security',pg_sec,'Security &amp; Access')]
def sect_(pg,h=FLOW):
    hd,body,ft=(list(pg)+[''])[:3]
    return f'<section style="flex: 1; min-width: 0; display: flex; flex-direction: column">{hd}<div class="sc" style="{h} padding: 4px 16px {8 if ft else 24}px; display: flex; flex-direction: column; gap: 24px">{body}</div>{ft}</section>'
def dlg(x,acts,t=A,w=400,**k): return f'<div role="alertdialog" aria-label="{x}" style="width: {w}px; max-width: 100%; box-sizing: border-box; padding: 24px; border-radius: 24px; background: {t["base"]}; color: {t["ink"]}; box-shadow: {FSH(t)}; display: flex; flex-direction: column; gap: 24px; {TXT}; text-align: left"><p style="margin: 0; line-height: 24px; text-wrap: pretty; overflow-wrap: anywhere">{x}</p><div style="display: flex; justify-content: flex-end; gap: 8px">{"".join(acts)}</div></div>'

_sh0=shead
def shead(*a,**k): return _sh0(*a,**k).replace('padding: 0 16px 0 28px','padding: 0 20px 0 28px',1).replace('padding: 0 16px 0 16px','padding: 0 20px 0 16px',1)
