# ---- 10 file preview, image viewer, terminal ----
def fpan(name,body,note='',t=A,h=320,tools=True): 
    tl=(icb('code','Show source',t)+icb('copy','Copy',t)+icb('more','File actions',t)) if tools else icb('more','File actions',t)
    nt=f'<div role="status" style="margin: 0 20px 8px; padding: 8px 12px; border-radius: 12px; background: {t["sunken"]}; font-size: 12px; line-height: 16px; color: {t["soft"]}">{note}</div>' if note else ''
    return f'<div style="height: {h}px; border-radius: 16px; box-shadow: inset 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; overflow: hidden; display: flex; flex-direction: column"><div style="height: 44px; flex: none; box-sizing: border-box; padding: 0 12px 0 20px; display: flex; align-items: center; gap: 4px"><h4 style="margin: 0; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 15px; font-weight: 600; line-height: 20px">{name}</h4>{tl}{icb("x","Close",t)}</div>{nt}<div style="flex: 1; min-height: 0; padding: 4px 20px 20px; overflow: hidden">{body}</div></div>'
md_=f'<div style="display: flex; flex-direction: column; gap: 12px"><h5 style="margin: 0; font-size: 22px; font-weight: 600; line-height: 28px">限流方案</h5>{CT(A,"失败结果只缓存 60 秒。探活恢复以后，主动清掉旧缓存。")}<h6 style="margin: 4px 0 0; font-size: 15px; font-weight: 600; line-height: 24px">为什么</h6>{CT(A,"网络闪断时，10 分钟的旧缓存会一直挡住重试，恢复得比上游还慢。")}</div>'
log_='<br>'.join(['09:00:01 callback refund=88213 ok','09:00:01 callback refund=88213 dup','09:00:04 callback refund=88240 ok','09:00:09 callback refund=88251 ok','09:00:12 gateway timeout, retry 1','09:00:13 callback refund=88260 ok','09:00:15 callback refund=88262 ok','09:00:16 callback refund=88270 ok'])
lgb=f'<div style="font-family: {MONO}; font-size: 12px; line-height: 20px; white-space: nowrap; color: {A["ink"]}">{log_}</div>'
FV=[('看文档',fpan('限流方案.md',md_),'右上角三个：看源码、复制、更多。'),
 ('文件太大',fpan('回调日志.txt',lgb,'Large file, showing the first 1 MB'),'灰色一条，写明只显示了多少。'),
 ('原文件没了',fpan('限流方案.md',md_,'The original file is gone. Showing the copy saved when it was sent'),'还能看当时发出来的那一份。'),
 ('正在读取',fpan('限流方案.md',f'<div style="height: 24px; display: flex; align-items: center">{spn(A)}</div>'),'标题先出来，正文第一行的位置转圈。'),
 ('读不了',fpan('限流方案.md',er('Can’t read this file').replace('min-height: 32px; padding: 0 12px','min-height: 32px; padding: 0')),'写在第一行，右边 Retry。'),
 ('不能预览的类型',fpan('回调数据.sqlite',f'<div style="display: flex; flex-direction: column; gap: 16px; align-items: flex-start">{fcd("回调数据.sqlite","48 MB")}<div style="display: flex; gap: 8px">{bx("Download","pri")}{bx("Show in Finder")}</div></div>',tools=False),'给出能做的两件事。')]
b1=sec3('文件预览','<div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in FV)+'</div>')
DK='#323232'
def dk_(*x): return f'<div style="height: 44px; padding: 6px; box-sizing: border-box; border-radius: 9999px; background: {DK}; color: {B["ink"]}; display: flex; align-items: center; gap: 0">{"".join(x)}</div>'
dbt=lambda x,on=False: f'<button type="button" style="{BASE} height: 32px; padding: 0 12px; border-radius: 9999px; font-size: 14px; line-height: 20px; color: {B["ink"]};{" background: "+B["edge"]+";" if on else ""}">{x}</button>'
def lbx(img,pct='Fit',act='fit',ctl=True):
    z=dk_(icb('minus','Zoom out',B),f'<span style="width: 48px; text-align: center; font-size: 14px; line-height: 20px; font-variant-numeric: tabular-nums">{pct}</span>',icb('plus','Zoom in',B),dbt('Fit',act=='fit'),dbt('1:1',act=='one')) if ctl else ''
    a=dk_(icb('download','Download',B),icb('foldersearch','Show in Finder',B),icb('external','Open',B))
    return f'<div style="height: 336px; border-radius: 16px; background: {B["side"]}; color: {B["ink"]}; position: relative; overflow: hidden; display: grid; place-items: center">{img}<div style="position: absolute; left: 12px; top: 12px; height: 32px; padding: 0 12px; border-radius: 9999px; background: {DK}; display: flex; align-items: center; gap: 8px"><span style="font-size: 14px; line-height: 20px; font-weight: 600">退款页.png</span>{small("240 KB",B["soft"])}</div><div style="position: absolute; right: 12px; top: 12px">{icb("x","Close",B,bg=DK)}</div><div style="position: absolute; left: 0; right: 0; bottom: 16px; display: flex; justify-content: center; gap: 8px">{z}{a}</div></div>'
def pic(w,h): 
    return f'<svg role="img" aria-label="退款页截图" viewBox="0 0 320 180" style="display: block; width: {w}px; height: {h}px; border-radius: {12 if w<500 else 0}px; background: #ffffff"><rect width="320" height="180" fill="#ffffff"></rect><rect x="20" y="18" width="96" height="12" rx="6" fill="#171717"></rect><rect x="20" y="46" width="280" height="24" rx="8" fill="#f1f1f1"></rect><rect x="20" y="78" width="280" height="24" rx="8" fill="#f1f1f1"></rect><rect x="20" y="110" width="280" height="24" rx="8" fill="#f1f1f1"></rect><rect x="228" y="148" width="72" height="18" rx="9" fill="#2468d4"></rect></svg>'
IM=[('看图',lbx(pic(320,180),'86%'),'左边缩放，右边对文件的操作。都用不透明的深灰底。'),
 ('放大',lbx(pic(900,506),'240%',''),'可以拖着看。名字和按钮都有自己的底，图再亮也看得清。'),
 ('正在读取',lbx(f'<div style="display: flex; align-items: center; gap: 8px; color: {B["soft"]}">{spn(B,"Loading image")}</div>',ctl=False),'读到以后才出现缩放。'),
 ('打不开',lbx(f'<div style="display: flex; flex-direction: column; align-items: center; gap: 16px"><span>Can’t preview this image</span>{bx("Retry","sec",B,36)}</div>',ctl=False),'还可以下载，或在 Finder 里打开。')]
b2=sec3('看图片','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in IM)+'</div>')
def term(lines,t=A,phase='',bar='',folder='pay-gateway',ask='',h=248,run=True):
    st_=spn(t,'Connecting') if phase=='con' else ''
    tools=(icb('eraser','Clear',t)+(icb('stop','End',t) if run else '')+icb('x','Hide terminal',t))
    tx_=f'<div style="font-family: {MONO}; font-size: 12px; line-height: 20px; white-space: pre; color: {t["ink"]}">{"<br>".join(lines)}</div>'
    ov=f'<div role="alertdialog" style="margin: 0 12px 8px">{ask}</div>' if ask else ''
    return f'<div style="height: {h}px; border-radius: 16px; box-shadow: inset 0 0 0 1px {t["sel"]}; background: {t["base"]}; color: {t["ink"]}; overflow: hidden; display: flex; flex-direction: column"><div style="height: 44px; flex: none; box-sizing: border-box; padding: 0 12px 0 20px; display: flex; align-items: center; gap: 4px"><span style="display: grid; place-items: center">{IK.ui("terminal")}</span><button type="button" aria-label="Project folder" aria-haspopup="listbox" style="{BASE} height: 32px; padding: 0 8px; border-radius: 9999px; display: flex; align-items: center; gap: 4px; font-size: 14px; line-height: 20px; font-weight: 500; color: {t["ink"]}">{folder}<span style="color: {t["soft"]}">{IK.ui("down")}</span></button>{st_}<span style="flex: 1"></span>{tools}</div>{ov}<div style="flex: 1; min-height: 0; padding: 0 20px 8px; overflow: hidden">{tx_}</div>{f"""<div style="padding: 0 12px 12px">{bar}</div>""" if bar else ""}</div>'
def cur(t): return f'<span style="display: inline-block; width: 7px; height: 14px; vertical-align: -2px; background: {t["ink"]}"></span>'
def tl_(t): return [f'<span style="color: {t["t"]["green"]}">~/code/pay-gateway</span> pnpm test:related src/pay/retry.ts','','  retry.test.ts  3 passed','  settle.test.ts 8 passed','',f'<span style="color: {t["t"]["green"]}">~/code/pay-gateway</span> {cur(t)}']
qbar=lambda k,x,a,t=A: f'<div role="status" style="min-height: 48px; box-sizing: border-box; padding: 6px 8px 6px 20px; border-radius: 24px; background: {t["sunken"]}; display: flex; align-items: center; gap: 8px">{g("fail",t) if k=="fail" else ""}<span style="flex: 1; font-weight: 500">{x}</span>{a}</div>'
TM=[('平时',term(tl_(A)),'清空用橡皮，结束用方块，收起用叉。'),
 ('深色',term(tl_(B),B),'底色和对话区一样，不再单独用黑。'),
 ('正在连接',term([cur(A)],phase='con',run=False),'可以先打字，连上后一起发。'),
 ('正常退出',term(tl_(A)[:4],bar=qbar('','Shell exited with code 0',bx('Restart','wht')),run=False),'和收工框同一个样子。'),
 ('出错退出',term(tl_(A)[:2]+['  retry.test.ts  1 failed'],bar=qbar('fail','Shell exited with code 1',bx('Restart','wht')),run=False),'多一个红色图标。'),
 ('换文件夹要先结束',term(tl_(A)[:4],ask=qbar('','End this shell to switch folders?',bx('Cancel','wht')+bx('End and switch','dan'))),'问在标题下面，不盖住输出。')]
b3=sec3('终端','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 24px; align-items: start">'+''.join(spec(l,x,nt) for l,x,nt in TM)+'</div>')
DET['DtFile']=lambda h: bd('文件、图片和终端',[b1,b2,b3],h)
