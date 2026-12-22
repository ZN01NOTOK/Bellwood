# ---- 7 composer ----
PH='Message 星桥支付…'
def fch(nm,sz='',t=A,k='file',bad=''):
    c=t['t']['red'] if bad else t['ink']
    return f'<span style="height: 32px; max-width: 100%; box-sizing: border-box; padding: 0 4px 0 12px; border-radius: 9999px; background: {t["s"]["red"] if bad else t["sunken"]}; color: {c}; display: inline-flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px">{IK.ui("imageoff" if bad else k)}<span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{nm}</span><span style="flex: none; font-size: 12px; line-height: 16px; color: {c if bad else t["soft"]}">{bad or sz}</span>{icb("x","Remove "+nm,t,24,color=c if bad else t["soft"])}</span>'
def pth(t=A,v=0):
    return f'<span style="position: relative; flex: none">{thumb(56,56,t,v)}<button type="button" aria-label="Remove image" style="{BASE} position: absolute; top: -4px; right: -4px; padding: 0; width: 20px; height: 20px; border-radius: 9999px; background: {t["ink"]}; color: {t["base"]}; box-shadow: 0 0 0 2px {t["base"]}; display: grid; place-items: center"><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="width: 12px; height: 12px; display: block"><path d="m4.500 4.500 7 7M11.500 4.500l-7 7"></path></svg></button></span>'
trayf=lambda *x: f'<div style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 4px 4px 0">{"".join(x)}</div>'
mdl_=lambda t=A: trg(t=t)
mst=lambda x,k='',t=A,cl=False: f'<span role="{"alert" if k=="fail" else "status"}" style="display: flex; align-items: center; gap: 8px; min-width: 0; color: {t["t"]["red"] if k=="fail" else t["soft"]}">{g("fail",t) if k=="fail" else SPIN(t["soft"]) if k=="busy" else IK.ui("info") if k=="info" else ""}<span style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{x}</span>{icb("x","Dismiss",t,24,color=t["soft"]) if cl else ""}</span>'
def noplus(x): 
    a=x.index('<button type="button" aria-label="Add files"');b=x.index('</button>',a)+9
    return x[:a]+x[b:]
LV='先看退款页，再看对账页：\n1. 金额要右对齐\n2. 失败原因写全，不要省略号'
cmdv=f'<div style="padding: 4px 8px; font-size: 15px; line-height: 24px"><span style="color: {T["blue"]}">/hub:worker codex</span></div>'
def cmprc(html,**k):
    x=cmpr(PH,**k);a=x.index('<textarea');b=x.index('</textarea>')+11
    return x[:a]+f'<div role="textbox" aria-label="Message" tabindex="0" style="min-height: 32px; box-sizing: border-box; padding: 4px 8px; font-size: 15px; line-height: 24px">{html}</div>'+x[b:]
tgt=lambda nm,dev,t=A: f'<span style="height: 32px; box-sizing: border-box; padding: 0 4px 0 12px; border-radius: 9999px; background: {t["sunken"]}; display: inline-flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px"><span>{nm}</span><span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">{dev}</span>{icb("x","Remove target "+nm,t,24,color=t["soft"])}</span>'
CS1=[('空着',cmpr(PH,right=mdl_()),'发送是灰的，点不了。'),
 ('正在写',cmpr(PH,v=LV,lines=3,right=mdl_(),send='on',st='type'),'边线深一点，发送变蓝。最高 180，再多就在里面滚动。'),
 ('PM 在干活，没写字',cmpr(PH,right=mdl_(),send='stop'),'右边变成停止，用黑色，和蓝色的发送分开。'),
 ('PM 在干活，写了字',cmpr(PH,v='顺便把测试也补上',right=mdl_(),send='on',st='type'),'一写字就变回发送。'),
 ('正在停',cmpr(PH,right=mdl_(),send='busy'),'原来的停止按钮变成转圈，停下来之前不能再点。'),
 ('没停下来',cmpr(PH,mid=mst('Couldn’t stop','fail'),right=mdl_(),send='stop'),'错误写在加号旁边，停止还能再点。'),
 ('用了命令',cmprc(f'<span style="color: {T["blue"]}">/hub:worker</span> codex high',right=mdl_(),send='on',st='type'),'认得的命令变蓝，不认得的保持黑色。'),
 ('用键盘走到这里',cmpr(PH,right=mdl_(),st='focus'),'只有按 Tab 过来才显示粗边。')]
CS2=[('图片和文件',cmpr(PH,v='按这两张图改',extra=trayf(pth(),pth(v=1),fch('退款规则.md','12 KB'),fch('录屏.mov','8.2 MB',k='video')),right=mdl_(),send='on',st='type'),'图片显示缩略图，其他显示名字和大小。'),
 ('图片打不开',cmpr(PH,extra=trayf(pth(),fch('IMG_2041.heic',bad='Can’t preview')),right=mdl_(),send='on'),'还是可以发，只是看不到预览。'),
 ('正在上传',noplus(cmpr(PH,v='按这两张图改',extra=trayf(pth(),pth(v=1)),mid='<span style="display: block; padding-left: 8px">'+spn(A,'Uploading')+'</span>',right=mdl_(),send='off')),'加号的位置转圈，传完再变回来。'),
 ('没传上去',cmpr(PH,v='按这两张图改',extra=trayf(pth(),pth(v=1)),mid=mst('Upload failed','fail',cl=True),right=mdl_(),send='on'),'字和图都还在，可以再发。'),
 ('有的文件被跳过',cmpr(PH,extra=trayf(fch('退款规则.md','12 KB')),mid=mst('Folder “素材” is empty, skipped','info',cl=True),right=mdl_(),send='on'),'几秒后自己消失。'),
 ('字太多',cmpr(PH,v='下面是昨天全部的回调日志，帮我找出失败的那几条：\n2026-12-21 09:00:01 callback refund=88213 …',lines=2,mid=mst('Message too long','fail'),right=mdl_(),st='type'),'发送变灰，说明原因。')]
drop=f'<div style="height: 168px; padding: 8px; box-sizing: border-box; border-radius: 16px; box-shadow: inset 0 0 0 1px {A["sel"]}"><div style="height: 100%; box-sizing: border-box; border-radius: 12px; border: 2px dashed {F["blue"]}; background: {SO["blue"]}; display: grid; place-items: center; font-size: 15px; line-height: 24px; font-weight: 600; color: {T["blue"]}">Drop to add files</div></div>'
CS3=[('把文件拖进来',drop,'整个对话区都能接，不用对准输入框。'),
 ('Router 里指定了项目',cmpr('Tell Router…',v='今天能上线吗？',extra=trayf(tgt('星桥支付','MacBook Pro')),send='on',st='type'),'标签在上面，一条消息可以带好几个。'),
 ('电脑离线',cmpr('Studio Mac is offline. Can’t send messages right now',st='off'),'整个变灰，把原因写在输入的位置。'),
 ('Worker 还没准备好',cmpr('Message 修复回调重复扣款…',st='off',send='busy'),'发送的位置转圈，准备好才能写。'),
 ('PM 已经归档',endb('','Archived','Deletes in 6d','Restore'),'和 Worker 收工用同一个框。'),
 ('正在恢复',endb('','Archived','Deletes in 6d','').replace('</div></div></div>','</div>'+bx('Restore','wht',A,st='busy')+'</div></div>',1),''),
 ('只剩很窄一条',f'<div style="width: 296px">{cmpr("Message…",right=trg(e="",w=112))}</div>','强度收起来，只留模型。'),
 ('深色',f'<div style="padding: 16px; border-radius: 20px; background: {B["base"]}">{cmpr(PH,B,v="按这两张图改",extra=trayf(pth(B),fch("退款规则.md","12 KB",B)),right=mdl_(B),send="on",st="type")}</div>','')]
g2=lambda L,al='end': '<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px; align-items: '+al+'">'+''.join(spec(l,x,nt) for l,x,nt in L)+'</div>'
def g2r(L):
    o=''
    for i in range(0,len(L),2):
        pr_2=L[i:i+2]
        o+='<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 24px">'+''.join(f'<div style="display: flex; flex-direction: column; justify-content: flex-end; min-width: 0">{x}</div>' for l,x,nt in pr_2)+('<span></span>' if len(pr_2)==1 else '')+''.join(f'<div style="display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 500">{l}</span>{f"""<span style="color: {n["soft"]}">{nt}</span>""" if nt else ""}</div>' for l,x,nt in pr_2)+'</div>'
    return f'<div style="display: flex; flex-direction: column; gap: 32px">{o}</div>'
v1=sec3('写和发',g2r(CS1));v2=sec3('带文件',g2r(CS2));v3=sec3('不能写的时候，和别的地方',g2r(CS3))
DET['DtComposer']=lambda h: bd('输入区',[v1,v2,v3],h)
