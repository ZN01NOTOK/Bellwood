# ==== ICONS ====
def gridart(inner,color=None,Z=11,live=True):
    w=16*Z; col=color or n['ink']
    ln=''.join(f'<path d="M{i} 0v16M0 {i}h16" stroke="{n["sel"]}" stroke-width="{0.06}"></path>' for i in range(0,17))
    lv=f'<rect x="1" y="1" width="14" height="14" stroke="{I["blue"]}" stroke-width="0.09" stroke-dasharray="0.35 0.25"></rect>'
    return f'<svg aria-hidden="true" viewBox="-0.05 -0.05 16.1 16.1" fill="none" stroke-linecap="round" stroke-linejoin="round" style="width: {w}px; height: {w}px; display: block; color: {col}">{ln}<g stroke="currentColor" stroke-width="1.5">{inner}</g>{lv}</svg>'
def stat_inner(k):
    import re as _r
    v=IK.mark(k,dict(I,sym='#ffffff',ink=n['ink'],track=n['edge']),16); return _r.search(r'<svg[^>]*>(.*)</svg>',v,_r.S).group(1),{'you':I['blue'],'fail':I['red'],'done':I['green'],'run':n['ink']}[k]
con=lambda art,l: f'<div style="display: flex; flex-direction: column; gap: 12px">{art}{small(l)}</div>'
i0=sec3('一套画法',f'<div style="display: grid; grid-template-columns: repeat(6, 176px); justify-content: space-between">'+''.join([con(gridart(*stat_inner('you')),'圆，直径 14'),con(gridart(*stat_inner('done')),'同一个圆，改成线框'),con(gridart(IK.UI['search']),'线宽 1.5，端点圆头'),con(gridart(IK.UI['monitor']),'方形，圆角 2'),con(gridart(IK.UI['file']),'竖形，高 14'),con(gridart(IK.UI['down']),'箭头画小，不缩小')])+'</div>','每个图标都画在 16 的格子里，内容不超出 14 的蓝框，按原大小使用。')
SN=[('you','需要你'),('fail','失败'),('run','进行中'),('done','完成')]
def stl(t,k,zh): return f'<div style="display: flex; align-items: center; gap: 20px"><span style="width: 56px; flex: none">{g(k,t,56,spin=False)}</span><span style="display: flex; flex-direction: column; gap: 8px"><span style="font-weight: 500">{zh}</span>{g(k,t)}</span></div>'
pan=lambda t,x: f'<div style="padding: 28px 32px; border-radius: 16px; background: {t["side"]}; color: {t["ink"]}; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px">{x}</div>'
i1=sec3('状态图标 4 个',f'<div style="display: flex; flex-direction: column; gap: 16px">{pan(A,"".join(stl(A,k,z) for k,z in SN))}{pan(B,"".join(stl(B,k,z) for k,z in SN))}</div>','实心的要看，线框的不用管。四个图标大小一样，蓝、红、绿深浅也一样。')
NAMES=[('bell','Router'),('search','搜索'),('user','账号'),('gear','设置'),('glass','用量'),('monitor','电脑'),('pin','置顶'),('pinfill','已置顶'),('archive','归档'),
('plus','新建'),('minus','减少'),('x','关闭'),('check','选中'),('more','更多'),('edit','编辑'),('copy','复制'),('trash','删除'),('refresh','刷新'),
('back','返回'),('up','发送'),('stop','停止'),('play','开始'),('download','下载'),('external','打开链接'),('expand','放大'),('panelleft','左栏'),('panel','右栏'),
('up_','收起'),('down','展开'),('left','上一个'),('right','下一级'),('info','说明'),('alert','提醒'),('error','出错'),('clock','时间'),('message','对话'),
('file','文件'),('imageoff','图片失效'),('folder','文件夹'),('foldersearch','找文件夹'),('code','代码'),('terminal','终端'),('pr','合并请求'),('layers','任务图'),('bot','Agent'),
('blocks','扩展'),('plug','服务商'),('drive','资源'),('sliders','通用'),('eye','显示'),('eyeoff','隐藏'),('qr','扫码'),('wifioff','断开连接')]
IK.UI['up_']=IK.UI['upc']
assert len({k for k,_ in NAMES})==len(NAMES)==53,len(NAMES)
i2=sec3(f'界面图标 {len(NAMES)} 个','<div style="display: grid; grid-template-columns: repeat(9, minmax(0, 1fr)); gap: 32px 8px">'+''.join(f'<div style="display: flex; flex-direction: column; align-items: center; gap: 12px"><span style="display: flex; align-items: center; gap: 12px">{IK.ui(k,32)}{IK.ui(k,16)}</span>{small(z)}</div>' for k,z in NAMES)+'</div>','左边放大一倍方便看，右边是实际大小。')
def ib(k,t,bg='',sh=False,label=''): return f'<button type="button" aria-label="{label or k}" style="{BASE} padding: 0; width: 32px; height: 32px; border-radius: 9999px; display: grid; place-items: center;{" background: "+bg+";" if bg else ""}">{ic(k)}</button>'
def scene(t):
    bar=f'<div style="display: flex; align-items: center; gap: 4px; padding: 0 0 0 12px">{f"""<span style="flex: 1; font-size: 15px; font-weight: 600">星桥支付</span>"""}{ib("message",t,label="Side chat")}{ib("terminal",t,label="Terminal")}{ib("folder",t,label="Browse project files")}{ib("panel",t,t["hover"],label="Hide work panel")}</div>'
    lf=[r('Router',t,lead=ic('bell'),trc=t['ink'],tr=''),r('星桥支付',t,t['sel'],lead=g('run',t),sh=True,act='pinfill'),r('家庭影音库',t,lead=g('you',t),w=500),r('论文排版模板',t)]
    rt_=[r('排查探活超时',t,lead=g('fail',t),chev='right'),r('按厂商拆分额度窗口',t,lead=g('done',t),chev='right'),r('限流方案.md',t,lead=ic('file'),chev='external'),r('#813 合并窗口',t,lead=ic('pr'),chev='external')]
    col=lambda x: f'<div style="display: flex; flex-direction: column; gap: 4px">{"".join(x)}</div>'
    return f'<div style="padding: 20px; border-radius: 16px; background: {t["side"]}; color: {t["ink"]}; display: flex; flex-direction: column; gap: 16px">{bar}<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px">{col(lf)}{col(rt_)}</div></div>'
i3=lambda: sec3('放到界面里',cols(2,[scene(A),scene(B)]))
icon=lambda h: bd('图标',[i0,i1,i2,i3()],h)
# ---- alternatives ----
def pal(t): 
    c=t['c'];s_={'blues':hexlch(91,14,265)[0],'reds':hexlch(91,16,29)[0],'greens':hexlch(91.500,16,155)[0]} if t is A else {'blues':hexlch(27,24,280)[0],'reds':hexlch(27,24,29)[0],'greens':hexlch(27,20,155)[0]}
    return dict(c,ink=t['ink'],track=t['edge'],on=t['on'],**s_)
def gx(sty,k,t,s=16): return g(k,t,s,spin=False) if sty=='R' else IK.st(sty,k,pal(t),s)
def altcol(sty,name,why,rec=False):
    lst_=lambda t: f'<div style="padding: 8px; border-radius: 16px; background: {t["side"]}; display: flex; flex-direction: column; gap: 4px">'+''.join([r('星桥支付',t,t['sel'],lead=gx(sty,'run',t),sh=True),r('家庭影音库',t,lead=gx(sty,'you',t),w=500),r('排查探活超时',t,lead=gx(sty,'fail',t)),r('拆分额度窗口',t,lead=gx(sty,'done',t))])+'</div>'
    return f'<section style="display: flex; flex-direction: column; gap: 20px"><div style="display: flex; flex-direction: column; gap: 4px"><h2 style="margin: 0; font-size: 18px; font-weight: 600; line-height: 24px">{name}</h2><p style="margin: 0; color: {n["soft"]}; line-height: 22px">{why}</p></div><div style="display: flex; justify-content: space-between; padding: 24px 20px; border-radius: 16px; background: {n["side"]}">{"".join(gx(sty,k,A,40) for k in ("you","fail","run","done"))}</div>{lst_(A)}{lst_(B)}</section>'
alt=lambda h: bd('状态图标的四种画法',[cols(4,[altcol('R','实心加线框，推荐','需要处理的最显眼，完成的安静'),altcol('A','全部实心','完成也很显眼，列表长了会花'),altcol('D','淡底色','柔和，但小图标看不太清'),altcol('C','全部线框','最轻，需要你时不够显眼')],28)],h)
