import json,re,collections,colorsys
src=open('gen.py').read(); src=src[:src.rindex('S="{ tokyo')]
exec(src)
G=globals()
# ---- proposed tokens (every value already exists in the project) ----
NL=dict(base='#ffffff',side='#f9f9f9',sunken='#f4f4f4',hover='#efefef',sel='#e8e8e8',press='#e0e0e0',edge='#bbbbbb',dis='#777777',soft='#626262',ink='#171717',
  blue='#2468d4',blueink='#1c59bb',bluesoft='#eaf4fc',purple='#7540af',purplesoft='#f1ecf7',green='#207050',greensoft='#e6f2ec',red='#ce1426',redink='#b51020',redsoft='#f6ebe7',amber='#8a4b00',ambersoft='#fff4e0',shadow=LIGHT['shadow'])
ND=dict(base='#212121',side='#181818',sunken='#262626',hover='#2a2a2a',sel='#333333',press='#3b3b3b',edge='#616161',dis='#888888',soft='#b4b4b4',ink='#ececec',
  blue='#70afff',blueink='#70afff',bluesoft='#142c42',purple='#c6a1fe',purplesoft='#302442',green='#79d9b1',greensoft='#142c25',red='#ff9787',redink='#ff9787',redsoft='#39221f',amber='#e2a336',ambersoft='#332718',shadow=DARK['shadow'])
P['flag']='<path d="M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528"></path>'
P['check']='<path d="M20 6 9 17l-5-5"></path>'
P['sliders']='<path d="M10 5H3M12 19H3M14 3v4M16 17v4M21 12h-9M21 19h-5M21 5h-7M8 10v4M8 12H3"></path>'
P['plug']='<path d="M12 22v-5M15 8V2M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1zM9 8V2"></path>'
P['drive']='<path d="M22 12H2M5.450 5.110 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.450-6.890A2 2 0 0 0 16.760 4H7.240a2 2 0 0 0-1.790 1.110zM6 16h.01M10 16h.01"></path>'
n=NL
def sv(inner,color,s=16): return f'<svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="color: {color}; width: {s}px; height: {s}px; flex: none; display: block">{inner}</svg>'
CIR='<circle cx="8" cy="8" r="6.2"></circle>'
def glyph(k,t):
    if k=='run': return ring(t['edge']).replace('style="width',f'style="color: {t["ink"]}; width')
    if k=='you': return f'<span aria-hidden="true" style="width: 16px; height: 16px; flex: none; display: grid; place-items: center"><span style="width: 8px; height: 8px; border-radius: 9999px; background: {t["blue"]}"></span></span>'
    if k=='turn': return f'<span aria-hidden="true" style="width: 16px; height: 16px; flex: none; display: grid; place-items: center"><span style="width: 8px; height: 8px; box-sizing: border-box; border-radius: 9999px; border: 2px solid {t["blue"]}"></span></span>'
    if k=='pm': return sv(CIR+'<path d="M8 4.650v3.600l2.400 1.400"></path>',t['purple'])
    if k=='flag': return ic('flag',16,t['purple'])
    if k=='queue': return sv(CIR,t['dis'])
    if k=='done': return sv(CIR+'<path d="M5.300 8.200 7.200 10l3.500-3.800"></path>',t['green'])
    if k=='fail': return sv(CIR+'<path d="M8 4.900v3.600M8 10.900h.01"></path>',t['red'])
    if k=='skip': return sv(CIR+'<path d="M12.200 3.800 3.800 12.200"></path>',t['dis'])
def node(color,border=None): return f'<span aria-hidden="true" style="display: block; width: 36px; height: 16px; box-sizing: border-box; border-radius: 4px; background: {color};{f" border: 1.5px solid {border};" if border else ""}"></span>'
NODE={'run':lambda t:node(t['ink']),'you':lambda t:node(t['blue']),'turn':lambda t:node(t['base'],t['blue']),'pm':lambda t:node(t['purple']),'flag':lambda t:node(t['purple']),'queue':lambda t:node(t['base'],t['edge']),'done':lambda t:node(t['green']),'fail':lambda t:node(t['red']),'skip':lambda t:node(t['edge'])}
TCSS=lambda t:f'''.t{{border-collapse:separate;border-spacing:0;overflow:clip;width:100%}}
.t th,.t td{{padding:0 12px 0 0;height:44px;text-align:left;vertical-align:middle;border-bottom:1px solid {t['sel']};font-size:14px;line-height:20px;font-weight:400}}
.t thead th{{height:32px;font-size:12px;line-height:16px;font-weight:500;color:{t['soft']}}}
.t tbody tr:last-child th,.t tbody tr:last-child td{{border-bottom:0}}
.t.tight th,.t.tight td{{height:36px}}'''
def table(heads,rows,widths,cls='t'):
    h=''.join(f'<th scope="col" style="width: {w}%">{x}</th>' for x,w in zip(heads,widths))
    b=''.join('<tr>'+f'<th scope="row">{r[0]}</th>'+''.join(f'<td>{c}</td>' for c in r[1:])+'</tr>' for r in rows)
    return f'<table class="{cls}"><thead><tr>{h}</tr></thead><tbody>{b}</tbody></table>'
def board(title,left,right,h,extra=''):
    body=f'''<main style="width: 1280px; height: {h}px; box-sizing: border-box; padding: 60px; display: flex; flex-direction: column; gap: 40px; background: {n['base']}; color: {n['ink']}; font-family: {FONT}; font-size: 14px; line-height: 20px">
<h1 style="margin: 0; font-size: 22px; font-weight: 700; line-height: 28px">{title}</h1>
<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 80px">
<section style="display: flex; flex-direction: column; gap: 32px"><h2 style="margin: 0; font-size: 18px; font-weight: 600; line-height: 24px">现状</h2>{left}</section>
<section style="display: flex; flex-direction: column; gap: 32px"><h2 style="margin: 0; font-size: 18px; font-weight: 600; line-height: 24px">建议</h2>{right}</section>
</div>
</main>'''
    return page(title,TCSS(n)+extra,body,'class Component extends DCLogic {\nrenderVals() { return {}; }\n}').replace('<html lang="en">','<html lang="zh-CN">').replace('"width":260,"height":900',f'"width":1280,"height":{h}')
def sub(t,body): return f'<div style="display: flex; flex-direction: column; gap: 12px"><h3 style="margin: 0; font-size: 15px; font-weight: 600; line-height: 20px">{t}</h3>{body}</div>'
def cap(t,c=None): return f'<p style="margin: 0; font-size: 12px; line-height: 16px; color: {c or n["soft"]}">{t}</p>'
def inl(*x,gap=8): return f'<span style="display: flex; align-items: center; gap: {gap}px">{"".join(x)}</span>'
# ---- 1 status ----
def oldclock(stroke,fill): return sv(f'<circle cx="8" cy="8" r="6.200" fill="{fill}" stroke-width="1.350"></circle><path d="M8 4.650v3.600l2.400 1.400"></path>',stroke)
odone=sv('<circle cx="8" cy="8" r="6.200" fill="#e6f2ec" stroke="#34785c" stroke-width="1.350"></circle><path d="M5.300 8.200 7.200 10l3.500-3.800"></path>','#2a6a50')
w_run=f'<svg class="spin" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="#207050" stroke-width="1.7" stroke-linecap="round" style="width: 16px; height: 16px; flex: none; display: block"><path d="M21 12a9 9 0 1 1-6.219-8.560"></path></svg>'
w_clk='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="#7540af" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="width: 16px; height: 16px; flex: none; display: block"><circle cx="12" cy="12" r="10"></circle><path d="M12 6v6h4"></path></svg>'
no='<span style="color: #626262">仅文字</span>'
same='<span style="color: #626262">同左</span>'
old=[('运行中',ring('#d4d4d4'),w_run,node('#3b82f6')),('等你',oldclock('#2868a6','#eaf4fc'),w_clk,node('#dd9a1f')),('等 PM',oldclock('#5e3d86','#f1ecf7'),w_clk,node('#bf8421')),('标记给 PM',oldclock('#5e3d86','#f1ecf7'),same,node('#5e3d86')),
 ('排队',oldclock('#626262','none'),same,node('#d6d6d6')),('完成',odone,same,node('#30a46c')),('失败',no,same,node('#9c3b2e')),('跳过、取消',no,same,node('#bdbdbd'))]
clash=lambda a,b,t: f'<div style="display: flex; align-items: center; gap: 12px; height: 36px">{a}{b}<span>{t}</span></div>'
left1=table(['状态','一般列表','Worker 行','任务图缩略图'],old,[25,25,25,25])+sub('容易误读的地方',clash(w_run,odone,'同样是绿色：运行中、完成')+clash(w_clk,w_clk,'同样是紫色：等你、等 PM')+clash(node('#dd9a1f'),node('#bf8421'),'同样是琥珀色：等你、等 PM'))
S9=[('run','运行中','Working','ink'),('you','等你决定','Needs you','blueink'),('turn','轮到你回复','Your turn','blueink'),('pm','等 PM','Waiting on PM','purple'),('flag','标记给 PM','Flagged for PM','purple'),('queue','排队','Not started','soft'),('done','完成','Done','green'),('fail','失败','Failed','redink'),('skip','跳过、取消','Skipped','soft')]
dk=lambda k: f'<span style="display: inline-flex; align-items: center; gap: 12px; padding: 6px 12px; border-radius: 8px; background: {ND["base"]}">{glyph(k,ND)}{NODE[k](ND)}</span>'
new=[(z,glyph(k,n),f'<span style="color: {n[c]}">{en}</span>',NODE[k](n),dk(k)) for k,z,en,c in S9]
def key(c,t,d): return f'<div style="display: flex; align-items: center; gap: 12px; height: 28px"><span aria-hidden="true" style="width: 16px; height: 16px; flex: none; border-radius: 4px; background: {c}"></span><span style="width: 48px; font-weight: 500">{t}</span><span style="color: {n["soft"]}">{d}</span></div>'
right1=table(['状态','图形','文字','任务图缩略图','深色'],new,[24,12,26,17,21])+sub('一种颜色只说一件事',''.join([key(n['blue'],'蓝','需要你动手'),key(n['purple'],'紫','PM 在处理'),key(n['green'],'绿','已完成'),key(n['red'],'红','失败、删除'),key(n['ink'],'黑灰','自动进行，不用管')]))
# ---- 2 color ----
css=open('/mnt/user-data/uploads/agent-hub/src/web/styles.css').read()
i=css.index(':root {');di=css.index('&[data-ui-theme="dark"]')
Lt=dict(re.findall(r'(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{6});',css[i:di]))
neu=collections.Counter();chro=collections.Counter()
for k,v in Lt.items():
    r,g,b=[int(v[x:x+2],16) for x in (1,3,5)]
    (neu if max(r,g,b)-min(r,g,b)<=4 else chro)[v.lower()]+=1
lum=lambda v:-sum(int(v[x:x+2],16) for x in (1,3,5))
def hue(v):
    r,g,b=[int(v[x:x+2],16)/255 for x in (1,3,5)];h,l,s=colorsys.rgb_to_hls(r,g,b);return ((h*360+10)%360,-l)
print('neutral',len(neu),sum(neu.values()),'chromatic',len(chro))
def sw(v): return f'<div style="display: flex; flex-direction: column; gap: 4px"><span aria-hidden="true" style="height: 32px; box-sizing: border-box; border-radius: 8px; background: {v}; border: 1px solid {n["sel"]}"></span><span style="font-size: 12px; line-height: 16px; color: {n["soft"]}">{v[1:]}</span></div>'
grid=lambda xs: f'<div style="display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); gap: 8px">{"".join(map(sw,xs))}</div>'
def pill(bg,t,sh=''): return f'<div style="flex: 1; height: 36px; border-radius: 9999px; background: {bg};{" box-shadow: "+sh+";" if sh else ""} display: flex; align-items: center; justify-content: center; font-size: 12px">{t}</div>'
strip=lambda a,b,c: f'<div style="display: flex; gap: 12px; padding: 16px; border-radius: 16px; background: {n["side"]}">{pill(*a)}{pill(*b)}{pill(*c)}</div>'
left2=sub(f'灰色 {len(neu)} 种，{sum(neu.values())} 个变量',grid(sorted(neu,key=lum)))+sub(f'强调色 {len(chro)} 种',grid(sorted(chro,key=hue)))+sub('悬停、选中、加强悬停',strip(('#f2f2f2','悬停 f2f2f2'),('#ededed','选中 ededed'),('#ebebeb','加强悬停 ebebeb')))
def chip(v,b=True): return inl(f'<span aria-hidden="true" style="width: 40px; height: 24px; flex: none; box-sizing: border-box; border-radius: 8px; background: {v}; border: 1px solid {n["press"]}"></span>',f'<span style="font-size: 12px; color: {n["soft"]}">{v[1:]}</span>')
roles=[('base','底色','对话区、弹层'),('side','侧栏','左栏、设置分类'),('sunken','凹陷','输入框、气泡'),('hover','悬停','所有行和按钮'),('sel','选中、分隔线','选中另加阴影'),('press','按下','所有行和按钮'),('edge','强边线','转圈底环、排队'),('dis','禁用文字','离线、不可用'),('soft','次要文字','时间、说明'),('ink','主要文字','标题、正文')]
r2=[(f'<span style="font-weight: 500">{a}</span>',f'<span style="color: {n["soft"]}">{b}</span>',chip(NL[k]),chip(ND[k])) for k,a,b in roles]
def dot(v): return f'<span aria-hidden="true" style="display: block; width: 40px; height: 24px; border-radius: 8px; background: {v}"></span>' if v else '<span style="width: 40px"></span>'
hues=[('蓝',n['blue'],n['blueink'],n['bluesoft'],ND['blue']),('紫',n['purple'],n['purple'],n['purplesoft'],ND['purple']),('绿',n['green'],n['green'],n['greensoft'],ND['green']),('红',n['red'],n['redink'],n['redsoft'],ND['red']),('琥珀，仅警告',n['amber'],n['amber'],n['ambersoft'],ND['amber'])]
txt=lambda ink,bg,t='文字': f'<span style="display: inline-block; padding: 2px 10px; border-radius: 9999px; background: {bg}; color: {ink}; font-size: 12px; font-weight: 600">{t}</span>'
h2=[(f'<span style="font-weight: 500">{a}</span>',dot(f),txt(i_,s_),txt(d,ND['base'])) for a,f,i_,s_,d in hues]
used=len({n[k] for k in('blue','blueink','bluesoft','purple','purplesoft','green','greensoft','red','redink','redsoft','amber','ambersoft')}|{'#164b9f','#990d1a'})
print('accent count',used)
right2=sub('灰色 10 档，按用途命名',table(['角色','用在哪里','浅色','深色'],r2,[25,27,24,24],'t tight'))+sub('强调色 5 组',table(['颜色','图形和按钮','文字与浅底','深色主题'],h2,[31,23,23,23],'t tight'))+sub('悬停、选中、按下',strip((n['hover'],'悬停 efefef'),(n['sel'],'选中 e8e8e8',n['shadow']),(n['press'],'按下 e0e0e0')))
# ---- 3 type ----
tiers=[('24',24,0),('22',22,2),('20',20,1),('18',18,0),('17',17,0),('16',16,18),('15',15,11),('14',14,21),('13.5',13.5,150),('13',13,10),('12.8',12.8,0),('12',12,80),('11',11,0)]
t3=[(f'<span style="font-variant-numeric: tabular-nums">{a}px</span>',f'<span style="font-size: {s}px; line-height: 28px; white-space: nowrap">任务列表标题 Task</span>',f'<span style="font-variant-numeric: tabular-nums">{u} 处</span>' if u else f'<span style="color: {n["soft"]}">没人用</span>') for a,s,u in tiers]
def line(where,size,note): return f'<div style="display: flex; align-items: center; height: 36px; gap: 12px"><span style="width: 120px; font-size: 12px; color: {n["soft"]}">{where}</span><span style="flex: 1; font-size: {size}px">拆分额度窗口</span><span style="font-size: 12px; color: {n["soft"]}">{note}</span></div>'
left3=sub('字号 13 档',table(['字号','样子','使用'],t3,[20,58,22],'t tight'))+sub('同样是列表标题',line('左栏项目',13.5,'13.5px')+line('设置分类',14,'14px')+line('右栏任务',15,'15px')+line('对话里的报告',12,'12px'))
R=[('大数字',22,700,28,'用量、统计','62%'),('页标题',18,600,24,'设置页、Router','Providers'),('面板标题',15,600,20,'右栏、对话顶部','Work'),('正文',15,400,24,'对话、报告、草稿','已建好 3 张任务图'),('行标题',14,400,20,'所有列表和菜单','拆分额度窗口'),('按钮',14,500,20,'按钮、标签页','Send'),('代码',14,400,21,'代码块','pnpm build'),('分组标题',12,500,16,'列表分组','In progress'),('辅助信息',12,400,16,'时间、状态、说明','Deletes in 6d'),('计数',12,600,18,'待处理数量','2')]
CODE='"SF Mono", ui-monospace, monospace'.replace('"',"'")
def smp(r):
    a,s,w,l,u,x=r
    if a=='计数': return f'<span style="display: inline-block; min-width: 18px; box-sizing: border-box; padding: 0 5px; border-radius: 9999px; background: {n["blue"]}; color: #ffffff; font-size: 12px; font-weight: 600; line-height: 18px; text-align: center">2</span>'
    return f'<span style="font-size: {s}px; font-weight: {w}; line-height: {l}px;{" font-family: "+CODE+";" if a=="代码" else ""}">{x}</span>'
r3=[(f'<span style="font-weight: 500">{r[0]}</span>',smp(r),f'<span style="font-variant-numeric: tabular-nums; color: {n["soft"]}">{r[1]} / {r[2]}</span>',f'<span style="color: {n["soft"]}">{r[4]}</span>') for r in R]
right3=sub('字号 5 档：12、14、15、18、22',table(['角色','样子','字号 / 字重','用在哪里'],r3,[20,34,18,28]))+sub('同样是列表标题',line('左栏项目',14,'14px')+line('设置分类',14,'14px')+line('右栏任务',14,'14px')+line('对话里的报告',14,'14px'))
# ---- 4 row ----
def row4(title,h=36,r=9999,fs=14,bg='',shadow='',lead='',subt='',trail='',px=12,color='',ring_='',subfs=12,w=400,act=''):
    st=f'{BASE} position: relative; width: 100%; height: {h}px; padding: 0 {px}px; border-radius: {r}px; display: flex; align-items: center; gap: 8px; font-size: {fs}px; line-height: 20px;'
    if bg: st+=f' background: {bg};'
    if shadow: st+=f' box-shadow: {shadow};'
    if color: st+=f' color: {color};'
    if ring_: st+=ring_
    ld=f'<span style="width: 16px; height: 20px; flex: none; display: grid; place-items: center;{" align-self: flex-start; margin-top: 6px;" if subt else ""}">{lead}</span>' if lead is not None else ''
    tx=f'<span style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px"><span style="overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: {w}">{title}</span>{f"""<span style="font-size: {subfs}px; line-height: 18px; color: {n["soft"]}; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">{subt}</span>""" if subt else ""}</span>'
    tr=f'<span style="flex: none; font-size: {subfs}px; line-height: 20px; color: {n["soft"]}; font-variant-numeric: tabular-nums;{" align-self: flex-start; margin-top: 6px;" if subt else ""}">{trail}</span>' if trail else ''
    return f'<button type="button" style="{st}">{ld}{tx}{tr}{act}</button>'
def frame(label,note,rows,bg,menu=False,pad=8,gap=0):
    st=f'background: {bg}; border-radius: 16px; padding: {pad}px;' if not menu else f'background: {n["base"]}; border-radius: 20px; overflow: hidden; box-shadow: 0 0 0 1px rgb(0 0 0 / 0.05), 0 12px 32px rgb(0 0 0 / 0.14);'
    if bg==n['base'] and not menu: st+=f' box-shadow: inset 0 0 0 1px {n["sel"]};'
    return f'<div style="display: flex; flex-direction: column; gap: 8px"><p style="margin: 0; font-weight: 500">{label}</p>{cap(note)}<div style="{st} display: flex; flex-direction: column; gap: {gap}px">{"".join(rows)}</div></div>'
two=lambda xs: f'<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px">{"".join(xs)}</div>'
sh=n['shadow']; oring=ring('#d4d4d4'); od='<span aria-hidden="true" style="width: 8px; height: 8px; margin: 0 4px; border-radius: 9999px; background: #2868a6; display: block"></span>'
act_o=lambda x:x
L4=two([
 frame('左栏','36px 高，胶囊，13.5px',[row4('论文排版模板',fs=13.5,lead=None,px=20),row4('家庭影音库',fs=13.5,lead=None,px=20,bg='#f2f2f2',act=od),row4('星桥支付',fs=13.5,lead=None,px=20,bg='#ededed',shadow=sh,act=oring)],n['side']),
 frame('右栏','32 或 52px 高，8px 圆角，15px',[row4('拆分额度窗口',h=52,r=8,fs=15,px=8,lead=oring,subt='Working',trail='2/5',subfs=13,act=ic('down',16,'#626262')),row4('修复重复扣款',h=32,r=8,fs=15,px=8,lead=w_run,bg='#efefef',act=ic('right',16,'#626262'))],n['base'],gap=2),
 frame('设置分类','40px 高，胶囊，14px',[row4('General',h=40,lead=ic('sliders',16),color='#505050'),row4('Providers',h=40,lead=ic('plug',16),bg='#f2f2f2'),row4('Resources',h=40,lead=ic('drive',16),bg='#ededed',shadow=sh)],n['side'],gap=4),
 frame('菜单','32px 高，整行直角，13.5px',[row4('System',h=32,r=0,fs=13.5,lead=None,px=16,act=ic('check',16)),row4('Light',h=32,r=0,fs=13.5,lead=None,px=16,bg='#ebebeb'),row4('Dark',h=32,r=0,fs=13.5,lead=None,px=16)],n['base'],menu=True)])
R4=two([
 frame('左栏','36px 高，胶囊，14px',[row4('论文排版模板'),row4('家庭影音库',lead=glyph('you',n),bg=n['hover'],w=500),row4('星桥支付',lead=glyph('run',n),bg=n['sel'],shadow=sh)],n['side']),
 frame('右栏','单行 36，双行 52px 高，14px',[row4('拆分额度窗口',h=52,r=16,lead=glyph('run',n),subt='Working',trail='2/5',act=ic('down',16,'#626262')),row4('修复重复扣款',lead=glyph('run',n),bg=n['hover'],act=ic('right',16,'#626262'))],n['base']),
 frame('设置分类','36px 高，胶囊，14px',[row4('General',lead=ic('sliders',16)),row4('Providers',lead=ic('plug',16),bg=n['hover']),row4('Resources',lead=ic('drive',16),bg=n['sel'],shadow=sh)],n['side']),
 frame('菜单','36px 高，整行高亮，14px',[row4('System',r=0,lead=None,px=16,act=ic('check',16)),row4('Light',r=0,lead=None,px=16,bg=n['hover']),row4('Dark',r=0,lead=None,px=16)],n['base'],menu=True)])
ofocus=f' outline: 2px solid {n["ink"]}; outline-offset: '
def st4(label,r): return f'<div style="display: flex; flex-direction: column; gap: 8px">{cap(label)}{r}</div>'
box=lambda xs: f'<div style="padding: 20px; border-radius: 16px; background: {n["side"]}; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px 24px">{"".join(xs)}</div>'
ofoc=f'<div style="position: relative; height: 36px; border-radius: 9999px; padding: 0 12px"><button type="button" style="{BASE} width: 100%; height: 36px; padding: 0 8px; border-radius: 8px; outline: 2px solid {n["ink"]}; font-size: 13.5px">个人博客</button></div>'
L4b=box([st4('左栏悬停 f2f2f2',row4('个人博客',fs=13.5,lead=None,px=20,bg='#f2f2f2')),st4('左栏选中 ededed，有阴影',row4('个人博客',fs=13.5,lead=None,px=20,bg='#ededed',shadow=sh)),
 st4('右栏悬停 efefef',row4('拆分额度窗口',h=32,r=8,fs=15,px=8,lead=None,bg='#efefef')),st4('公共行选中 ebebeb，无阴影',row4('拆分额度窗口',h=32,r=8,fs=15,px=8,lead=None,bg='#ebebeb')),
 st4('左栏焦点，方框套胶囊',ofoc),st4('右栏焦点，8px 圆角内侧',row4('拆分额度窗口',h=32,r=8,fs=15,px=8,lead=None,ring_=ofocus+'-2px;')),
 st4('按下，左栏没有',row4('个人博客',fs=13.5,lead=None,px=20)),st4('按下，右栏 ebebeb',row4('拆分额度窗口',h=32,r=8,fs=15,px=8,lead=None,bg='#ebebeb'))])
pin=lambda hot=False: f'<span aria-hidden="true" style="width: 24px; height: 24px; margin-right: -8px; flex: none; border-radius: 9999px; display: grid; place-items: center; color: {n["soft"]}">{ic("pin",14)}</span>'
g=glyph('you',n)
R4b=box([st4('默认',row4('个人博客')),st4('悬停，出现操作',row4('个人博客',bg=n['hover'],act=pin())),st4('按下',row4('个人博客',bg=n['press'])),st4('选中',row4('个人博客',bg=n['sel'],shadow=sh)),
 st4('键盘焦点',row4('个人博客',ring_=ofocus+'-2px;')),st4('选中并有焦点',row4('个人博客',bg=n['sel'],shadow=sh,ring_=ofocus+'-2px;')),st4('离线、不可用',row4('数据标注平台',color=n['dis'],trail='Offline')),st4('待处理',row4('家庭影音库',lead=g,w=500))])
left4=sub('同一种东西，四种样子',L4)+sub('状态各写各的',L4b)
right4=sub('一个行组件，用在四处',R4)+sub('状态只定义一次',R4b)
# ---- 5 applied sidebar ----
def nxt(t,scheme,badgeink):
    c=dict(bg=t['side'],ink=t['ink'],soft=t['soft'],field=t['sunken'],sel=t['sel'],hover=t['hover'],att=t['blue'],attink=badgeink,track=t['edge'],sand=t['dis'],focus=t['ink'],strong=t['press'],shadow=t['shadow'],scheme=scheme,warn=t['amber'])
    s=redesign(c,'Sidebar on the new foundation'+(', dark' if scheme=='dark' else ''),"{ tokyo: true, bin: true }")
    s=s.replace('font-size: 13.5px','font-size: 14px').replace(f".row:not(.on):active{{background:{c['sel']}}}",f".row:not(.on):active{{background:{c['strong']}}}").replace(f".fill:active{{background:{c['sel']}}}",f".fill:active{{background:{c['strong']}}}")
    return s
import os
H=json.load(open('h2.json')) if os.path.exists('h2.json') else {}
files={'BaseStatus':board('状态：一个状态一种颜色、一种图形',left1,right1,H.get('BaseStatus',1000)),'BaseColor':board('颜色：灰色 10 档，强调色 5 组',left2,right2,H.get('BaseColor',1000)),'BaseType':board('字号：5 档，10 个角色',left3,right3,H.get('BaseType',1000)),'BaseRow':board('列表行：一个组件，用在所有列表',left4,right4,H.get('BaseRow',1000)),
 'SidebarNext':nxt(NL,'light','#ffffff'),'SidebarNextDark':nxt(ND,'dark','#181818')}
for k,v in files.items(): open(f'project/{k}.dc.html','w').write(v)
if H:
    idx=json.load(open('project/canvas.json'))
    idx['pages']=[{'id':'sidebar','name':'左栏'},{'id':'base','name':'统一基础'}]
    idx['launch']={'view':'canvas','page':'base'}
    r1=max(H['BaseStatus'],H['BaseColor'])
    pos={'BaseStatus':(0,0,'状态'),'BaseColor':(1360,0,'颜色'),'BaseType':(0,r1+120,'字号'),'BaseRow':(1360,r1+120,'列表行')}
    for k,(x,y,t) in pos.items(): idx['boards'][k+'.dc.html']={'x':x,'y':y,'w':1280,'h':H[k],'title':t,'page':'base'}
    for k,x,t in (('SidebarNext',2720,'套用到左栏'),('SidebarNextDark',3060,'套用到左栏（深色）')): idx['boards'][k+'.dc.html']={'x':x,'y':0,'w':260,'h':900,'title':t,'page':'base','is_interactive':True}
    for k in files:
        if k+'.dc.html' not in idx['order']: idx['order'].append(k+'.dc.html')
    json.dump(idx,open('project/canvas.json','w'),ensure_ascii=False,indent=1)
