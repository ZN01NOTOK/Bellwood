import sys,re,json,os
_s=open('gen9.py').read();exec(_s[:_s.index("files={'SpecParts'")])
for f in ('det.py','det2.py','det3.py','det4.py','det5.py','det6.py','det7.py','det8.py','det9.py','det10.py','det11.py','set1.py','set2.py','nk.py','set9.py'): exec(open(f).read())
_h5=json.load(open('h6.json')) if os.path.exists('h6.json') else {}
H={k:max(SH,v) for k,v in _h5.items()}
SETP=[('SetGeneral','general',None),('SetProviders','providers',None),('SetInstalling','providers',{'ing':'K'}),('SetInstallFail','providers',{'fail':1}),('SetClaude','claude',None),('SetCodex','codex',None),('SetWaiting','codex',{'wait0':False,'wait1':True}),('SetCodeFail','codex',{'wait0':False,'wait1':True,'fail':1}),
 ('SetChannels','channels',None),('SetChannelsOff','channels',{'ch0':False,'ch2':True}),('SetChannelsNone','channels',{'empty':1}),('SetChannelsFail','channels',{'fail':1}),
 ('SetCapabilities','capabilities',None),('SetProject','capabilities',{'v_scope':2,'proj':True,'nort':False,'cus1':True,'s_c3':True,'cu_c3':True,'x1_c4':True,'x0_c4':False}),('SetCapMiss','capabilities',{'miss':1}),('SetSync','sync',None),('SetSyncDone','sync',{'empty':1,'f1':False}),('SetSyncFail','sync',{'fail':1}),
 ('SetResources','resources',None),('SetResLoad','resources',{'load':1}),('SetResFail','resources',{'fail':1}),('SetComputers','computers',None),('SetComputersOff','computers',{'join':False,'gh0':False,'gh1':True,'rl0':True,'pc_st':False,'pc_ty':False}),('SetComputersFail','computers',{'join':False,'fail':1}),('SetSecurity','security',None),('SetSecurityQr','security',{'qr0':False,'qr1':True})]
_js=open('set.js').read()
def set_live2(dark,pg):
    s=set_live(dark,pg)
    return s
OUT={}
if '--static' not in sys.argv: OUT={'Settings':set_live(False,'providers'),'SettingsDark':set_live(True,'general')}
for nm_,k_,st_ in SETP: OUT[nm_]=set_page(k_,nm_,A,st_)
for k in ('providers','channels','resources','codex'): OUT['Phone'+k.capitalize()]=set_phone(k)
for k,v in OUT.items(): open(f'project/{k}.dc.html','w').write(post(v))
print(len(OUT))
