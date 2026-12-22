import json,os
s2=open('gen2.py').read(); exec(s2[:s2.index('# ---- 1 status ----')])
from lab import *
import icons as IK
F=dict(blue='#2468d4',red='#ce1426')
I=dict(blue='#3073e0',green='#248655',red='#d83c3d')
T=dict(blue='#0058bd',green='#006a43',red='#bb001e')
SO=dict(blue='#ebf3fe',green='#e5f6ec',red='#ffefec')
DI=dict(blue='#7ba5f7',green='#51b980',red='#f8847a')
D=dict(blue='#86b8ff',green='#66c8a0',red='#fe9c8c')
DS=dict(blue='#262b42',green='#193124',red='#44231f')
oic=ic
def nic(n_,s_=16,color=None,extra=''):
    if 'fill: currentColor' in extra: n_,extra='pinfill',''
    return IK.svg(IK.UI[n_],color,16,extra=extra)
ic=nic
def glass(sand): return IK.svg(IK.UI['glass'],None,16)
A=dict(base='#ffffff',side='#f9f9f9',sunken='#f5f5f5',hover='#f1f1f1',sel='#e8e8e8',press='#dfdfdf',edge='#bbbbbb',dis='#777777',soft='#626262',ink='#171717',on='#ffffff',c=I,t=T,s=SO,shadow=LIGHT['shadow'],scheme='light')
B=dict(base='#212121',side='#181818',sunken='#262626',hover='#2a2a2a',sel='#323232',press='#3b3b3b',edge='#616161',dis='#888888',soft='#b4b4b4',ink='#ececec',on='#181818',c=DI,t=D,s=DS,shadow=DARK['shadow'],scheme='dark')
n=NL=A
MONO="'SF Mono', ui-monospace, Menlo, monospace"
# ---- glyphs ----
def g(k,t,s=16,m=lambda x:x,spin=True):
    if k=='none': return f'<span aria-hidden="true" style="display: block; width: {s}px; height: {s}px; flex: none"></span>'
    return IK.mark(k,dict(t['c'],sym=t['on'],ink=t['ink'],track=t['edge']),s,spin,m)
from gr import tgraph,G5
# graph nodes: one opaque fill, no border, no tint, no symbol
def NC(t): return dict(you=t['c']['blue'],fail=t['c']['red'],run=t['soft'],done=DI['green'] if t['scheme']=='light' else I['green'],none=t['edge'])
def nd(k,t,m=lambda x:x,w=36,h=16): return f'<span aria-hidden="true" style="display: block; width: {w}px; height: {h}px; flex: none; border-radius: 4px; background: {m(NC(t)[k])}"></span>'
def tg(t): return tgraph(t['sunken'],t['dis'],NC(t))
def tg5(t): return tgraph(t['sunken'],t['dis'],NC(t),G=G5)
ST=[('you','需要你','Needs you','blue','等你决定、等你回复','Needs you、Your turn'),('fail','失败','Failed','red','步骤出错，或审查没通过','Failed、Review failed'),('run','进行中','Working',None,'自动推进，包括等 PM 处理','Working、Waiting on PM、Flagged for PM'),('done','完成','Done','green','结果可以查看','Done'),('none','未进行','',None,'还没开始，或不再执行','Not started、Skipped、Cancelled')]
tc=lambda t,c: t['t'][c] if c else t['soft']
# ---- frame helpers ----
def h3(t): return f'<h2 style="margin: 0; font-size: 18px; font-weight: 600; line-height: 24px">{t}</h2>'
def sec3(t,body,note=''): return f'<section style="display: flex; flex-direction: column; gap: 20px"><div style="display: flex; flex-direction: column; gap: 4px">{h3(t)}{f"""<p style="margin: 0; color: {n["soft"]}; line-height: 22px">{note}</p>""" if note else ""}</div>{body}</section>'
def bd(title,secs,h):
    css=TCSS(n)+'\n.t.mid th,.t.mid td{height:40px}\ninput::placeholder,textarea::placeholder{color:var(--ph,#626262);opacity:1}'
    body=f'<main style="width: 1280px; height: {h}px; box-sizing: border-box; padding: 60px; display: flex; flex-direction: column; gap: 56px; background: {n["base"]}; color: {n["ink"]}; font-family: {FONT}; font-size: 14px; line-height: 20px">\n<h1 style="margin: 0; font-size: 22px; font-weight: 600; line-height: 28px">{title}</h1>\n{"".join(secs)}\n</main>'
    return page(title,css,body,'class Component extends DCLogic {\nrenderVals() { return {}; }\n}').replace('<html lang="en">','<html lang="zh-CN">').replace('"width":260,"height":900',f'"width":1280,"height":{h}')
cols=lambda k,xs,gap=24: f'<div style="display: grid; grid-template-columns: repeat({k}, minmax(0, 1fr)); gap: {gap}px">{"".join(xs)}</div>'
small=lambda t,c=None: f'<span style="font-size: 12px; line-height: 16px; color: {c or n["soft"]}">{t}</span>'
b5=lambda t: f'<span style="font-weight: 500">{t}</span>'
# ==== STATUS ====
def tile(k,zh,en,c,why,words):
    pic=g(k,n,56,spin=False) if k!='none' else f'<span style="height: 56px; display: grid; place-items: center; color: {n["dis"]}">留空</span>'
    return f'<div style="display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 28px 12px 24px; border-radius: 16px; background: {n["side"]}; text-align: center">{pic}<div style="display: flex; flex-direction: column; align-items: center; gap: 4px"><h3 style="margin: 0; font-size: 15px; font-weight: 600; line-height: 20px">{zh}</h3><span style="color: {n["soft"]}">{why}</span></div></div>'
s1=sec3('只有 4 种图形',cols(5,[tile(*x) for x in ST],16),'实心的要看，线框的不用管，没有图形就是没在进行。')
def darkc(k): return f'<span style="display: inline-flex; align-items: center; gap: 12px; padding: 6px 12px; border-radius: 8px; background: {B["base"]}">{g(k,B)}{nd(k,B)}</span>'
s2_=sec3('原来的状态怎么归并',table(['状态','图形','任务图节点','深色','包含哪些'],[(b5(zh),g(k,n) if k!='none' else small('留空',n['dis']),nd(k,n),darkc(k),f'<span style="color: {n["soft"]}">{w}</span>') for k,zh,en,c,why,w in ST],[14,12,16,18,40]))
def lrow(k,t,sub_,tr=None): return f'<div style="display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px">{g(k,n)}<span style="flex: 1">{t}</span>{small(sub_,tr)}</div>'
lst=f'<div style="display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 16px; background: {n["side"]}">'+''.join([lrow('you','上游失败缓存设多久','Needs you',n['t']['blue']),lrow('fail','排查探活超时','Failed',n['t']['red']),lrow('run','修复回调重复扣款','Working'),lrow('run','Webhook 验签加固','Waiting on PM'),lrow('none','补故障切换测试','Not started'),lrow('done','按厂商拆分额度窗口','Done')])+'</div>'
mm=lambda M_: (lambda h: sim(h,M_))
def cvd(name,m): return f'<div style="display: flex; align-items: center; gap: 16px; height: 40px"><span style="width: 72px; flex: none; white-space: nowrap">{name}</span><div style="display: flex; gap: 16px">{"".join(g(k,n,16,m,False) for k,*_ in ST if k!="none")}</div><div style="display: flex; gap: 6px; margin-left: 40px">{"".join(nd(k,n,m,36,16) for k,*_ in ST)}</div></div>'
s3=cols(2,[sec3('细节写在文字里',lst,'等 PM、跳过这类差别只用灰色文字说明。'),sec3('看不清颜色时也能分辨','<div>'+cvd('正常',lambda x:x)+cvd('红色盲',mm(PRO))+cvd('绿色盲',mm(DEU))+cvd('只有灰度',gry)+'</div>','图标靠圆里的符号认。节点靠深浅区分，只剩灰度时蓝和红要靠悬停文字。')],56)
lg=lambda k,zh: f'<div style="display: flex; align-items: center; gap: 10px">{nd(k,A)}<span>{zh}</span>{small(NC(A)[k][1:]+" / "+NC(B)[k][1:])}</div>'
sg=sec3('任务图只用实心色块',cols(2,[tg(A),tg(B)])+f'<div style="display: flex; justify-content: space-between">{"".join(lg(k,zh) for k,zh,*_ in ST)}</div>','一个节点一种不透明的颜色，没有描边、浅底和符号。悬停时显示名字和状态。')
status=lambda h: bd('状态',[s1,s2_,sg,s3],h)
# ==== COLOR ====
RO=[('base','底色','对话区、弹层'),('side','侧栏','左栏、设置分类'),('sunken','凹陷','输入框、气泡'),('hover','悬停','所有行和按钮'),('sel','选中、分隔线','选中另加阴影'),('press','按下','所有行和按钮'),('edge','辅助线条','转圈底环、灰色节点'),('dis','禁用','离线文字、任务图连线'),('soft','次要文字','时间、说明'),('ink','主要文字','标题、正文')]
def ramp(t,dark):
    fg=lambda h: '#ffffff' if lab(h)[0]<60 else '#171717'
    return f'<div style="display: flex; border-radius: 16px; overflow: hidden; border: 1px solid {n["sel"]}">'+''.join(f'<div style="flex: 1; height: 88px; box-sizing: border-box; padding: 12px 10px; background: {t[k]}; color: {fg(t[k])}; display: flex; flex-direction: column; justify-content: space-between; font-size: 12px; line-height: 16px"><span style="font-weight: 500">{zh.split("、")[0]}</span><span>{t[k][1:]}<br>{lab(t[k])[0]:.0f}</span></div>' for k,zh,_ in RO)+'</div>'
def fills(t,lbl):
    p=lambda bg,x,sh='': f'<div style="flex: 1; height: 32px; border-radius: 9999px; background: {bg};{" box-shadow: "+sh+";" if sh else ""} display: flex; align-items: center; justify-content: center; font-size: 12px; color: {t["ink"]}">{x}</div>'
    return f'<div style="display: flex; flex-direction: column; gap: 12px; padding: 20px; border-radius: 16px; background: {t["side"]}; box-shadow: inset 0 0 0 1px {t["sel"]}"><span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">{lbl}</span><div style="display: flex; gap: 12px">{p(t["hover"],"悬停")}{p(t["sel"],"选中",t["shadow"])}{p(t["press"],"按下")}</div></div>'
c1=sec3('灰色 10 档，每一档都看得出差别',f'<div style="display: flex; flex-direction: column; gap: 12px">{ramp(A,0)}{ramp(B,1)}</div>'+cols(2,[fills(A,'浅色：每级亮度差 3'),fills(B,'深色：每级亮度差 4')]),'每格第二行是人眼感知的亮度，100 最亮。')
def bt(bg,x='按钮',c='#ffffff'): return f'<span style="display: inline-flex; align-items: center; height: 28px; padding: 0 12px; border-radius: 9999px; background: {bg}; color: {c}; font-size: 12px; font-weight: 500">{x}</span>'
nm=dict(blue=('蓝','需要你'),green=('绿','已完成'),red=('红','失败、删除'))
KEY=dict(blue='you',green='done',red='fail')
code=lambda x: small(x[1:])
dkc=lambda x: f'<span style="display: inline-flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 8px; background: {B["base"]}; color: {B["soft"]}; font-size: 12px; line-height: 16px">{x}</span>'
rows=[(b5(nm[k][0]),f'<span style="color: {n["soft"]}">{nm[k][1]}</span>',inl(g(KEY[k],A),code(I[k])),inl(bt(F[k],'按钮'),code(F[k])) if k in F else small('没有绿色按钮'),inl(bt(SO[k],'文字',T[k]),code(T[k])),dkc(g(KEY[k],B)+DI[k][1:]),dkc(f'<span style="color: {D[k]}">文字</span>'+D[k][1:])) for k in I]
c2=sec3('强调色只有 3 种，没有黄色',table(['颜色','意思','图标和计数','按钮','文字与浅底','深色图标','深色文字'],rows,[8,13,14,18,18,15,14])+f'<div style="display: flex; align-items: center; gap: 24px">{small("去掉颜色后三个图标一样深，没有哪一个天生更抢眼")}<div style="display: flex; gap: 12px">{"".join(g(KEY[k],A,16,gry) for k in I)}</div></div>'+f'<div style="display: flex; flex-wrap: wrap; gap: 8px 40px; padding: 16px 20px; border-radius: 16px; background: {n["side"]}"><span style="display: flex; align-items: center; gap: 8px">{ic("alert")}Update Bellwood on Mac Studio to share Router</span><span style="display: flex; align-items: center; gap: 8px">{ic("wifioff")}Connection lost</span><span style="display: flex; align-items: center; gap: 8px; color: {T["red"]}">{g("fail",A)}Provider sign-in expired</span></div>','提醒用黑灰图标加文字，真的失败才用红色。')
hx=lambda k,L: hexlch(L,lch(F[k])[1],lch(F[k])[2])[0]
def btn(bg,c,x): return f'<button type="button" style="{BASE} height: 32px; padding: 0 12px; border-radius: 9999px; background: {bg}; color: {c}; font-size: 14px; font-weight: 500">{x}</button>'
def brow(lbl,a): return f'<div style="display: flex; align-items: center; gap: 12px"><span style="width: 72px; color: {n["soft"]}">{lbl}</span>{"".join(a)}</div>'
P_=dict(blue=[F['blue'],T['blue'],hx('blue',33)],red=[F['red'],T['red'],hx('red',33)])
print('press',P_)
c3=sec3('按钮用同一套规则',f'<div style="display: grid; grid-template-columns: repeat(3, max-content); gap: 12px 56px">'+''.join([brow('主要',[btn(P_['blue'][0],'#ffffff','默认'),btn(P_['blue'][1],'#ffffff','悬停'),btn(P_['blue'][2],'#ffffff','按下')]),brow('危险',[btn(P_['red'][0],'#ffffff','默认'),btn(P_['red'][1],'#ffffff','悬停'),btn(P_['red'][2],'#ffffff','按下')]),brow('普通',[btn(n['sunken'],n['ink'],'默认'),btn(n['sel'],n['ink'],'悬停'),btn(n['press'],n['ink'],'按下')])])+'</div>')
color=lambda h: bd('颜色',[c1,c2,c3],h)
# ==== TYPE ====
big=lambda s,l,w,x: f'<div style="display: flex; align-items: baseline; gap: 24px"><span style="width: 56px; flex: none; color: {n["soft"]}; font-variant-numeric: tabular-nums">{s}</span><span style="font-size: {s}px; line-height: {l}px; font-weight: {w}">{x}</span></div>'
t1=sec3('5 档字号',f'<div style="display: flex; flex-direction: column; gap: 16px">{big(22,28,600,"限流方案 Rate limit plan")}{big(16,24,600,"归档星桥支付？Archive 星桥支付?")}{big(15,24,400,"已建好 3 张互不冲突的 Task Graph，正在并行推进")}{big(14,20,400,"按厂商拆分额度窗口 Split quota window")}{big(12,16,400,"6 天后删除 Deletes in 6d")}</div>')
RR=[('大标题',22,28,600,'文档标题、数字','限流方案'),('弹窗标题',16,24,600,'弹窗、整页提示','Archive 星桥支付?'),('页头标题',15,20,600,'所有页头、卡片','Work'),('行标题',14,20,400,'所有列表和菜单','按厂商拆分额度窗口'),('按钮',14,20,500,'按钮、标签页','Send'),('分组标题',12,16,500,'列表分组','In progress'),('辅助信息',12,16,400,'时间、状态','2/5'),('计数',12,18,600,'待处理数量','2')]
MR=[('正文',15,24,400,'对话、报告、草稿','已建好 3 张任务图'),('卡片说明',14,22,400,'PM 写的说明','抖动后会长时间挡住重试'),('界面说明',14,20,400,'弹窗、提示，英文','You can restore it'),('代码',14,22,400,'代码块','pnpm test:quiet')]
def samp(r):
    a,s,l,w,u,x=r
    if a=='计数': return f'<span style="display: inline-block; min-width: 18px; box-sizing: border-box; padding: 0 5px; border-radius: 9999px; background: {I["blue"]}; color: #ffffff; font-size: 12px; font-weight: 600; line-height: 18px; text-align: center">2</span>'
    return f'<span style="font-size: {s}px; font-weight: {w}; line-height: {l}px;{" font-family: "+MONO+";" if a=="代码" else ""}">{x}</span>'
rt=lambda R: table(['角色','样子','字号 / 行高 / 字重','用在哪里'],[(b5(r[0]),samp(r),f'<span style="color: {n["soft"]}; font-variant-numeric: tabular-nums">{r[1]} / {r[2]} / {r[3]}</span>',f'<span style="color: {n["soft"]}">{r[4]}</span>') for r in R],[17,33,27,23],'t mid')
para='网络闪断目前复用了 10 分钟的正向缓存，抖动后会长时间挡住重试。建议把失败结果的缓存缩短到 60 秒，并在 Provider 恢复后立即重新探活。'
pcard=lambda l,lh,s,ok: f'<div style="display: flex; flex-direction: column; gap: 8px; padding: 20px; border-radius: 16px; background: {n["side"]}">{small(l,n["soft"])}<p style="margin: 0; font-size: {s}px; line-height: {lh}px; text-wrap: pretty">{para}</p></div>'
t2=cols(2,[sec3('单行，8 个角色',rt(RR)),f'<div style="display: flex; flex-direction: column; gap: 40px">{sec3("多行，4 个角色",rt(MR))}{sec3("中文多行要更松",f"""<div style="display: flex; flex-direction: column; gap: 12px">{pcard("14px 配 20px 行高，中文太挤，只用于英文",20,14,0)}{pcard("14px 配 22px 行高，用于中文",22,14,1)}</div>""")}</div>'],56)
tag=lambda x: f'<span style="flex: none; width: 112px; font-size: 12px; line-height: 16px; color: {T["blue"]}">{x}</span>'
an=lambda t,x,al='center': f'<div style="display: flex; align-items: {al}; gap: 16px">{tag(t)}{x}</div>'
left=f'<div style="display: flex; flex-direction: column; gap: 14px; padding: 24px; border-radius: 16px; box-shadow: inset 0 0 0 1px {n["sel"]}">'+an('页头标题 15/600','<span style="font-size: 15px; font-weight: 600">星桥支付</span>')+an('正文 15/24',f'<p style="margin: 0; font-size: 15px; line-height: 24px; text-wrap: pretty">限流重构和重复扣款修复在各自的工作区执行，Webhook 验签由 Codex 实现。</p>','flex-start')+an('代码 14 等宽',f'<span style="padding: 8px 12px; border-radius: 12px; background: {n["sunken"]}; font-family: {MONO}; font-size: 14px; line-height: 22px">pnpm test:related</span>')+an('辅助信息 12/16',small('Worked for 6s'))+'</div>'
right=f'<div style="display: flex; flex-direction: column; gap: 14px; padding: 24px; border-radius: 16px; box-shadow: inset 0 0 0 1px {n["sel"]}">'+an('页头标题 15/600','<span style="font-size: 15px; font-weight: 600">Work</span>')+an('分组标题 12/500',f'<span style="font-size: 12px; line-height: 16px; font-weight: 500; color: {n["soft"]}">In progress</span>')+an('行标题 14/20',f'<span style="display: flex; align-items: center; gap: 8px; flex: 1">{g("run",n)}<span style="flex: 1">按厂商拆分额度窗口</span>{small("2/5")}</span>')+an('按钮 14/500',btn(F['blue'],'#ffffff','Send'))+'</div>'
t3_=sec3('放到界面里',cols(2,[left,right],56))
typ=lambda h: bd('字号',[t1,t2,t3_],h)
# ==== ROW ====
def r(title,t=A,bg='',lead='',tr='',trc='',sub_='',focus=False,w=400,color='',sh=False,act='',chev='',menu=False,mask=False):
    H_=48 if sub_ else 32; rad=0 if menu else (16 if sub_ else 9999)
    st=f'{BASE} position: relative; width: 100%; height: {H_}px; padding: 0 {16 if menu else 12}px; border-radius: {rad}px; display: flex; align-items: {"flex-start" if sub_ else "center"}; gap: 8px; font-size: 14px; line-height: 20px; color: {color or t["ink"]};'
    if sub_: st+=' padding-top: 6px;'
    if bg: st+=f' background: {bg};'
    if sh: st+=f' box-shadow: {t["shadow"]};'
    if focus: st+=f' outline: 2px solid {t["ink"]}; outline-offset: -2px;'
    ld=f'<span style="width: 16px; height: 20px; flex: none; display: grid; place-items: center">{lead}</span>' if lead is not None else ''
    mk=' -webkit-mask-image: linear-gradient(to left, transparent 20px, #000 36px); mask-image: linear-gradient(to left, transparent 20px, #000 36px);' if mask else ''
    tx=f'<span style="flex: 1; min-width: 0; display: flex; flex-direction: column"><span style="overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: {w};{mk}">{title}</span>{f"""<span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">{sub_}</span>""" if sub_ else ""}</span>'
    tl=f'<span style="flex: none; font-size: 12px; line-height: 20px; color: {trc or t["soft"]}; font-variant-numeric: tabular-nums">{tr}</span>' if tr else ''
    ac=f'<span aria-hidden="true" style="position: absolute; top: 4px; right: 4px; width: 24px; height: 24px; border-radius: 9999px; display: grid; place-items: center; color: {t["soft"]}">{ic(act,14)}</span>' if act else ''
    ch=f'<span style="flex: none; height: 20px; display: grid; place-items: center; color: {t["soft"]}">{ic(chev,16)}</span>' if chev else ''
    return f'<button type="button" style="{st}">{ld}{tx}{tl}{ch}{ac}</button>'
Z=3
dim=lambda x,w: f'<div style="width: {w*Z}px; flex: none; display: flex; flex-direction: column; align-items: center; gap: 4px"><span style="width: 100%; height: 6px; box-sizing: border-box; border: 1px solid {F["blue"]}; border-top: 0"></span><span style="font-size: 12px; line-height: 16px; color: {T["blue"]}; white-space: nowrap">{x}</span></div>'
an1=f'''<div style="padding: 32px 40px 24px; border-radius: 16px; background: {n["side"]}; display: flex; flex-direction: column; align-items: center; gap: 12px"><div style="display: flex; align-items: center; gap: 16px"><div style="width: {300*Z}px; height: {32*Z}px; border-radius: 9999px; background: {n["sel"]}; box-shadow: 0 3px 6px rgb(0 0 0 / 0.06), 0 6px 24px rgb(0 0 0 / 0.08); box-sizing: border-box; padding: 0 {12*Z}px; display: flex; align-items: center; gap: {8*Z}px">{g("run",n,16*Z,spin=False)}<span style="flex: 1; font-size: {14*Z}px; line-height: {20*Z}px">按厂商拆分额度</span><span style="font-size: {12*Z}px; line-height: {16*Z}px; color: {n["soft"]}">2/5</span></div><span style="font-size: 12px; line-height: 16px; color: {T["blue"]}; white-space: nowrap">高 32<br>行距 4</span></div>
<div style="width: {300*Z}px; margin-right: 52px; display: flex">{dim("12",12)}{dim("图形 16",16)}{dim("8",8)}{dim("标题 14，放不下时截断",207)}{dim("8",8)}{dim("信息或操作",37)}{dim("12",12)}</div></div>'''
w1=sec3('一行由四部分组成',an1,'图形表示状态，标题说是什么，右侧放进度或时间。操作只在悬停时出现，盖在右侧信息上，不推动其他内容。')
cell3=lambda l,x: f'<div style="display: flex; flex-direction: column; gap: 6px">{small(l)}{x}</div>'
def states(t):
    q=t['ink']
    X=[('默认',r('个人博客',t)),('悬停',r('个人博客',t,t['hover'],act='pin')),('按下',r('个人博客',t,t['press'],act='pin')),('选中',r('个人博客',t,t['sel'],sh=True)),
     ('键盘焦点',r('个人博客',t,focus=True)),('选中并有焦点',r('个人博客',t,t['sel'],sh=True,focus=True)),('需要你',r('家庭影音库',t,lead=g('you',t),w=500)),('运行中',r('播客剪辑工具',t,lead=g('run',t))),
     ('名字太长',r('checkout-backend-migration-and-review',t)),('名字太长，悬停',r('checkout-backend-migration-and-review',t,t['hover'],act='pin',mask=True)),('不可用，写明原因',r('数据标注平台',t,color=t['dis'],tr='Offline')),('双行',r('按厂商拆分额度窗口',t,lead=g('run',t),sub_='实现厂商级限流',tr='2/5'))]
    lab_=lambda l: f'<span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">{l}</span>'
    return f'<div style="padding: 24px; border-radius: 16px; background: {t["side"]}; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 20px 24px">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 6px">{lab_(l)}{x}</div>' for l,x in X)+'</div>'
w2=sec3('状态只定义一次',f'<div style="display: flex; flex-direction: column; gap: 16px">{states(A)}{states(B)}</div>')
def fr(lbl,rows,t,bg='side',menu=False):
    st=f'padding: 8px; border-radius: 16px; background: {t[bg]};' if not menu else f'border-radius: 20px; overflow: hidden; background: {t["base"]}; box-shadow: 0 0 0 1px rgb(0 0 0 / 0.05), 0 12px 32px rgb(0 0 0 / 0.14);'
    if bg=='base' and not menu: st+=f' box-shadow: inset 0 0 0 1px {t["sel"]};'
    return f'<div style="display: flex; flex-direction: column; gap: 8px"><span style="font-weight: 500">{lbl}</span><div style="{st} display: flex; flex-direction: column; gap: {0 if menu else 4}px">{"".join(rows)}</div></div>'
w3=sec3('同一个行，用在四处',cols(4,[
 fr('左栏',[r('星桥支付',lead=g('run',n),bg=n['sel'],sh=True),r('家庭影音库',lead=g('you',n),w=500),r('开源压测工具',lead=g('you',n),w=500),r('论文排版模板')],n),
 fr('右栏',[r('按厂商拆分额度窗口',lead=g('run',n),sub_='实现厂商级限流',tr='2/5',chev='down'),r('修复回调重复扣款',lead=g('run',n),chev='right',bg=n['hover']),r('补故障切换测试',chev='right')],n,'base'),
 fr('设置分类',[r('General',lead=ic('gear',16)),r('Providers',lead=ic('blocks',16),bg=n['sel'],sh=True),r('Resources',lead=ic('drive',16)),],n),
 fr('菜单，整行高亮',[r('System',lead=None,menu=True,chev='check'),r('Light',lead=None,menu=True,bg=n['hover']),r('Dark',lead=None,menu=True)],n,'base',True)]))
rowb=lambda h: bd('列表行',[w1,w2,w3],h)
# ==== sidebar ====
def nxt3(t):
    c=dict(bg=t['side'],ink=t['ink'],soft=t['soft'],field=t['sunken'],sel=t['sel'],hover=t['hover'],att=t['c']['blue'],attink=t['on'],track=t['edge'],sand=t['dis'],focus=t['ink'],strong=t['press'],shadow=t['shadow'],scheme=t['scheme'],warn=t['ink'])
    s=redesign(c,'Sidebar on the new foundation'+(', dark' if t is B else ''),"{ tokyo: true, bin: true }")
    def rep(a,b,cnt=None):
        nonlocal s
        assert a in s,a[:80]
        s=s.replace(a,b)
    rep('font-size: 13.5px','font-size: 14px')
    rep(f".row:not(.on):active{{background:{c['sel']}}}",f".row:not(.on):active{{background:{c['strong']}}}");rep(f".fill:active{{background:{c['sel']}}}",f".fill:active{{background:{c['strong']}}}\n.hit::before{{content:'';position:absolute;inset:-2px 0}}")
    rep('position: relative; height: 36px; border-radius: 9999px','position: relative; height: 32px; margin: 0 0 4px; border-radius: 9999px')
    rep('width: 100%; height: 36px; padding: 0 12px;','width: 100%; height: 32px; padding: 0 12px;')
    rep('<button type="button" aria-current=','<button type="button" class="hit" aria-current=')
    rep('position: absolute; top: 6px; right: 4px;','position: absolute; top: 4px; right: 4px;')
    rep('height: 36px; flex: none; padding: 0 12px;','height: 32px; margin: 2px 0; flex: none; padding: 0 12px;')
    rep('height: 36px; flex: none; box-sizing: border-box; padding: 0 6px 0 12px;','height: 32px; margin: 2px 0; flex: none; box-sizing: border-box; padding: 0 4px 0 12px;')
    rep(f'<span role="img" aria-label="Needs you" style="width: 8px; height: 8px; border-radius: 9999px; background: {c["att"]}"></span>',g('you',t).replace('aria-hidden="true"','role="img" aria-label="Needs you"'))
    rep(f'<span role="img" aria-label="Your turn" style="width: 8px; height: 8px; box-sizing: border-box; border-radius: 9999px; border: 2px solid {c["att"]}"></span>',g('you',t).replace('aria-hidden="true"','role="img" aria-label="Your turn"'))
    rep("p.st === 'asking' ? 500 : 400","p.st === 'asking' || p.st === 'waiting' ? 500 : 400")
    rep(ring(c['track']),g('run',t))
    rep(glass(''),sandglass(62,t))
    return s

H=json.load(open('h4.json')) if os.path.exists('h4.json') else {}
exec(open('ispec.py').read())
exec(open('iparts.py').read())
exec(open('iuse.py').read())
exec(open('rail.py').read())
files={'SpecParts':parts(H.get('SpecParts',1000)),'SpecUse':use(H.get('SpecUse',1000)),'SpecIconUse':iconuse(H.get('SpecIconUse',1000)),'SpecUsage':usage(H.get('SpecUsage',1000)),'SpecRhythm':rhy(H.get('SpecRhythm',1000)),'SpecIcon':icon(H.get('SpecIcon',1000)),'SpecIconAlt':alt(H.get('SpecIconAlt',1000)),'SpecStatus':status(H.get('SpecStatus',1000)),'SpecColor':color(H.get('SpecColor',1000)),'SpecType':typ(H.get('SpecType',1000)),'SpecRow':rowb(H.get('SpecRow',1000)),**RAIL}

# ==== compare ====
r_=r;_keep=dict(sel=sel,sec=sec,A_=A,pri=pri,txtb=txtb,dan=dan,icb=icb,card=card,upop=upop,UD=UD,srow=srow,head=head,chip_=chip);sw_=sw
seg=s2[s2.index('# ---- 1 status ----'):s2.index('# ---- 5 applied sidebar')]
assert "node('#d6d6d6')" in seg
seg=seg.replace("node('#d6d6d6')","node('#898989')")
FL=lambda t:dict(base=t['base'],side=t['side'],sunken=t['sunken'],hover=t['hover'],sel=t['sel'],press=t['press'],edge=t['edge'],dis=t['dis'],soft=t['soft'],ink=t['ink'],blue=t['c']['blue'],blueink=t['t']['blue'],bluesoft=t['s']['blue'],green=t['c']['green'],greensoft=t['s']['green'],red=t['c']['red'],redink=t['t']['red'],redsoft=t['s']['red'],purple='#000000',purplesoft='#000000',shadow=t['shadow'])
P['blocks']='<path d="M10 22V7a1 1 0 0 0-1-1H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5a1 1 0 0 0-1-1H2"></path><rect x="14" y="2" width="8" height="8" rx="1"></rect>'
P['server']='<rect width="20" height="8" x="2" y="2" rx="2"></rect><rect width="20" height="8" x="2" y="14" rx="2"></rect><path d="M6 6h.010M6 18h.010"></path>'
for a_,b_ in (("'General',h=40,lead=ic('sliders',16)","'General',h=40,lead=ic('gear',16)"),("'Providers',h=40,lead=ic('plug',16)","'Providers',h=40,lead=ic('blocks',16)"),("'Resources',h=40,lead=ic('drive',16)","'Resources',h=40,lead=ic('server',16)"),("'General',lead=ic('sliders',16)","'General',lead=ic('gear',16)"),("'Providers',lead=ic('plug',16)","'Providers',lead=ic('blocks',16)")):
    assert a_ in seg,a_
    seg=seg.replace(a_,b_)
def srep(a_,b_):
    global seg
    assert a_ in seg,a_[:80]
    seg=seg.replace(a_,b_)
x=seg.index("S9=[");y=seg.index("# ---- 2 color ----")
seg=seg[:x]+"""right1=table(['状态','图形','任务图节点','深色'],[(z,g_(k,A) if k!='none' else '<span style="color: #777777">留空</span>',nd(k,A),darkc(k)) for k,z,*_ in ST],[34,20,24,22])+sub('原来的状态怎么归并',table(['状态','包含哪些'],[(z,f'<span style="color: {n["soft"]}">{w}</span>') for k,z,_e,_c,_w,w in ST],[28,72],'t tight'))+sub('放到任务图里',tg(A)).replace('<div style="display: flex;','<div style="margin-top: auto; display: flex;',1)
left1+=sub('放到任务图里',tgraph('#f5f5f5','#757575',dict(you='#dd9a1f',fail='#9c3b2e',run='#3b82f6',done='#30a46c',none='#898989')))
"""+seg[y:]
srep("('紫',n['purple'],n['purple'],n['purplesoft'],ND['purple']),",'')
srep(",('琥珀，仅警告',n['amber'],n['amber'],n['ambersoft'],ND['amber'])]","]")
srep("n['blueink'],n['bluesoft'],ND['blue'])","n['blueink'],n['bluesoft'],D['blue'])");srep("n['greensoft'],ND['green'])","n['greensoft'],D['green'])");srep("n['redsoft'],ND['red'])","n['redsoft'],D['red'])")
srep("'强调色 5 组'","'强调色 3 种，没有黄色'");srep("'图形和按钮'","'图标'")
srep("n['green'],n['green'],n['greensoft']","n['green'],T['green'],n['greensoft']")
srep("'悬停 efefef'),(n['sel'],'选中 e8e8e8',n['shadow']),(n['press'],'按下 e0e0e0')","'悬停 f1f1f1'),(n['sel'],'选中 e8e8e8',n['shadow']),(n['press'],'按下 dfdfdf')")
srep("('edge','强边线','转圈底环、排队')","('edge','辅助线条','转圈底环、灰色节点')")
srep("('大数字',22,700,28,'用量、统计','62%')","('大标题',22,600,28,'文档标题、数字','限流方案')");srep("('页标题',18,600,24,'设置页、Router','Providers')","('弹窗标题',16,600,24,'弹窗、整页提示','Archive?')");srep('字号 5 档：12、14、15、18、22','字号 5 档：12、14、15、16、22');srep("('面板标题',15,600,20,'右栏、对话顶部','Work')","('页头标题',15,600,20,'所有页头、卡片','Work')")
srep("print('neutral'","0 and print('neutral'");srep("print('accent count',used)","0")
x=seg.index("R4=two([");y=seg.index("ofocus=");blk=seg[x:y]
blk=blk.replace("ic('","nic('").replace("row4(","row4n(").replace("36px 高","32px 高").replace("单行 36，双行 52px 高","单行 32，双行 48px 高").replace("h=52,","h=48,").replace("n['side'])","n['side'],gap=4)").replace("n['base']),\n","n['base'],gap=4),\n")
seg=seg[:x]+blk+seg[y:]
srep('{ic("pin",14)}','{nic("pin",16)}')
x=seg.index("R4b=box(");y=seg.index("left4=");seg=seg[:x]+seg[x:y].replace("row4(","row4n(").replace("ic('","nic('")+seg[y:]
g_=g
def glyph(k,t): return g_({'you':'you','run':'run','pm':'run'}.get(k,k),A if t is n else B)
def row4n(title,**k): k.setdefault('h',32); return row4(title,**k)
NL,ND=FL(A),FL(B); keep=n; n=NL
_used=lambda:0
ic=oic
seg=seg.replace("used=len({n[k] for k in","used=len({n.get(k) for k in")
exec(seg)
exec(open('icmp.py').read())
globals().update(_keep);n=A
left5=right5=left6=right6=''
n=NL
exec(open('cparts.py').read())
exec(open('cicon.py').read())
ic=nic
hh=json.load(open('h4.json')) if os.path.exists('h4.json') else {}
cmp={'BaseParts':board('组件：现状与建议',left5,right5,hh.get('BaseParts',1000)),'BaseRhythm':board('排版节奏：现状与建议',left6,right6,hh.get('BaseRhythm',1000)),'BaseUsage':board('额度：现状与建议',left7,right7,hh.get('BaseUsage',1000)),'BaseIcon':board('图标：现状与建议',left0,right0,hh.get('BaseIcon',1000)),'BaseStatus':board('状态：现状与建议',left1,right1,hh.get('BaseStatus',1000)),'BaseColor':board('颜色：现状与建议',left2,right2,hh.get('BaseColor',1000)),'BaseType':board('字号：现状与建议',left3,right3,hh.get('BaseType',1000)),'BaseRow':board('列表行：现状与建议',left4,right4,hh.get('BaseRow',1000))}
n=keep

files.update(cmp)
for k,v in files.items(): open(f'project/{k}.dc.html','w').write(v)
if H:
    idx=json.load(open('project/canvas.json'))
    idx['pages']=[{'id':'sidebar','name':'左栏'},{'id':'base','name':'统一基础'},{'id':'compare','name':'现状对比'}]
    idx['pages'].insert(1,{'id':'parts','name':'组件和节奏'}); idx['pages'].insert(1,{'id':'settings','name':'设置'}); idx['pages'].insert(3,{'id':'detail','name':'细节'}); idx['launch']={'view':'canvas','page':'settings'}
    DTS=[[('DtConfirm','确认弹窗'),('DtWorker','Worker 收工框'),('DtModel','选模型')],[('DtComposer','输入区'),('DtMessage','对话里的小零件'),('DtCard','需要你回应的卡片')],[('DtPanel','右栏里的每一行'),('DtSetting','设置里的每一行'),('DtForm','表单')],[('DtMenu','菜单、列表和提示'),('DtNotice','提示、等待和空状态'),('DtFile','文件、图片和终端')]]
    
    def put(page_,rows_):
        y=0
        for row_ in rows_:
            for i_,(k,t) in enumerate(row_): idx['boards'][k+'.dc.html']={'x':1360*i_,'y':y,'w':1280,'h':H.get(k,1000),'title':t,'page':page_}
            y+=max(H.get(k,1000) for k,_ in row_)+120
    put('base',[[('SpecIcon','图标'),('SpecStatus','状态')],[('SpecIconUse','图标怎么用'),('SpecColor','颜色')],[('SpecType','字号'),('SpecRow','列表行')],[('SpecIconAlt','状态图标备选')]])
    put('parts',[[('SpecParts','组件清单'),('SpecUse','哪里用什么'),('SpecRhythm','排版节奏')],[('SpecUsage','额度')]])
    put('compare',[[('BaseParts','组件'),('BaseRhythm','排版节奏')],[('BaseIcon','图标'),('BaseStatus','状态')],[('BaseColor','颜色'),('BaseRow','列表行')],[('BaseType','字号'),('BaseUsage','额度')]])
    put('detail',DTS)
    for k_,x_,t_ in (('States',0,'左栏的每种状态'),('StatesDark',1360,'左栏的每种状态，深色')): idx['boards'][k_+'.dc.html']={'x':x_,'y':1020,'w':1280,'h':H.get(k_,1400),'title':t_}
    for k_,t_ in (('Main','左栏'),('Collapsed','左栏，分组都收起'),('Dark','左栏，深色')): idx['boards'][k_+'.dc.html']['title']=t_
    # the clickable ones and the settings pages
    H5={k:max(620,v) for k,v in json.load(open('h5.json')).items()}
    def add(k,x,y,w,h,t,page_,**kw): idx['boards'][k+'.dc.html']={'x':x,'y':y,'w':w,'h':h,'title':t,'page':page_,**kw}
    add('TryModel',1360*3,0,1280,800,'选模型，可以点','detail',is_interactive=True)
    SR=[[('SetGeneral','General'),('SetProviders','Providers'),('SetChannels','Channels')],[('SetCapabilities','Capabilities'),('SetResources','Resources'),('SetComputers','Computers')],[('SetSecurity','Security & Access'),('SetClaude','Claude Code 的账号'),('SetCodex','登录 Codex')],[('SetSync','CLI config sync'),('SetProject','Capabilities，只改一个项目'),('SetChannelsOff','Channels，扫码连接')],[('SetWaiting','登录 Codex，等浏览器'),('SetComputersOff','Computers，没登录'),('SetSecurityQr','Security & Access，扫码和退出')]]
    add('Settings',0,0,1280,800,'整个设置，可以点','settings',is_interactive=True);add('SettingsDark',1360,0,1280,800,'整个设置，深色，可以点','settings',is_interactive=True)
    y=920
    for row_ in SR:
        for i_,(k,t) in enumerate(row_): add(k,960*i_,y,880,H5[k],t,'settings',radius=24)
        y+=max(H5[k] for k,_ in row_)+120
    PH=[('PhoneProviders','窄屏，Providers'),('PhoneChannels','窄屏，Channels'),('PhoneResources','窄屏，Resources'),('PhoneCodex','窄屏，登录 Codex')]
    for i_,(k,t) in enumerate(PH): add(k,470*i_,y,390,844,t,'settings',radius=24)
    SETN=['Settings','SettingsDark']+[k for R_ in SR for k,_ in R_]+[k for k,_ in PH]+['TryModel']
    for k in list(files)+[k for R_ in DTS for k,_ in R_]+SETN:
        if k+'.dc.html' not in idx['order']: idx['order'].append(k+'.dc.html')
    json.dump(idx,open('project/canvas.json','w'),ensure_ascii=False,indent=1)
