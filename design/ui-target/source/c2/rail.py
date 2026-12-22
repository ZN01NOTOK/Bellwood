# ---- the left column: no search. Clickable ones, and every state ----
def rail_live(t,shut):
    s=nxt3(t)
    def rep(a,b):
        nonlocal s
        assert a in s,a[:90]
        s=s.replace(a,b)
    # the search row, its style, its empty line and its code
    i=s.index('<label class="fill find"');j=s.index('</label>',i)+len('</label>\n');s=s[:i]+s[j:]
    s=re.sub(r'\.find:focus-within\{[^}]*\}\n','',s);s=re.sub(r'input::placeholder\{[^}]*\}\n','',s)
    i=s.index('No matching conversations');a=s.rindex('<sc-if',0,i);b=s.index('</sc-if>',i)+len('</sc-if>\n');s=s[:a]+s[b:]
    rep("this.state = { q: '', sel: 1","this.state = { sel: 1")
    rep("const needle = s.q.trim().toLowerCase();\nconst hit = p => p.name.toLowerCase().includes(needle);\n",'')
    rep("const found = rows.filter(hit);\nif (needle && !found.length) return;\nconst open = !!needle || !s.shut[id];","const open = !s.shut[id];")
    rep('items.push(...found.map(row))','items.push(...rows.map(row))')
    i=s.index("return { items, query: s.q");j=s.index('routerCls:',i);s=s[:i]+'return { items, '+s[j:]
    rep("shut: { tokyo: true, bin: true }",'shut: '+shut)
    rep('height: 32px; margin: 2px 0; flex: none; padding: 0 12px;','height: 32px; margin: 2px 0 4px; flex: none; padding: 0 12px;')
    i=s.index('aria-label="New project manager"');j=s.index('style="',i)+7;s=s[:j]+f'color: {t["ink"]}; '+s[j:].replace('color: inherit; ','',1) if 'color: inherit' in s[j:j+200] else s[:j]+s[j:].replace('padding: 0;',f'padding: 0; color: {t["ink"]};',1)
    assert 'earch' not in s.split('<x-dc>')[1],re.findall(r'.{30}earch.{30}',s)[:3]
    return s
SHUT0='{ tokyo: true, bin: true }';SHUT1='{ mbp: true, studio: true, tokyo: true, bin: true }'
def railstates(t,title,h):
    fl={'rest':'','hover':t['hover'],'press':t['press'],'on':t['sel']}
    def rw(name,st='rest',**k): return r(name,t,fl[st],sh=st=='on',**k)
    def hot(x): return x.replace(f'place-items: center; color: {t["soft"]}">'+ic('pin',14),f'place-items: center; background: {t["press"]}; color: {t["ink"]}">'+ic('pin',14))
    def hd(name,icon_='monitor',open_=True,st='rest',focus=False,right='',add=True,addhot=False):
        bg=f' background: {fl[st]};' if fl[st] else '';ol=f' outline: 2px solid {t["ink"]}; outline-offset: -2px;' if focus else ''
        pl=icb('plus','New project manager',t,bg=t['hover'] if addhot else '') if add else ''
        return f'<div style="height: 32px; display: flex; align-items: center; color: {t["soft"]}; font-size: 12px; font-weight: 500; line-height: 16px"><button type="button" aria-expanded="{"true" if open_ else "false"}" style="{BASE} flex: 1; min-width: 0; height: 32px; padding: 0 12px; border-radius: 9999px; display: flex; align-items: center; gap: 8px;{bg}{ol}">{ic(icon_)}<span>{name}</span><span style="margin-left: -4px">{ic("down" if open_ else "right")}</span><span style="margin-left: auto; display: flex; font-weight: 400">{right}</span></button>{pl}</div>'
    def rt(st='rest',right=None,focus=False): return r('Router',t,fl[st],sh=st=='on',lead=ic('bell'),focus=focus).replace('</button>',(blue_n(2,t) if right is None else right)+'</button>')
    def ft(acc='',use_=False,dot=False):
        gr_=icb('gear','Settings',t)
        if dot: gr_=f'<span style="position: relative; display: flex">{gr_}<span aria-hidden="true" style="position: absolute; top: 4px; right: 4px; width: 8px; height: 8px; border-radius: 9999px; background: {t["c"]["blue"]}; box-shadow: 0 0 0 2px {t["side"]}"></span></span>'
        return f'<div style="height: 32px; display: flex; align-items: center; gap: 4px"><div style="flex: 1; min-width: 0">{r("Account",t,acc,lead=ic("user"))}</div>{usebtn(62,t,use_)}{gr_}</div>'
    cel=lambda l,x: f'<div style="display: flex; flex-direction: column; gap: 8px"><p style="margin: 0; font-size: 12px; line-height: 16px; color: {t["soft"]}">{l}</p>{x}</div>'
    gd=lambda L: '<div style="display: grid; grid-template-columns: repeat(4, 244px); justify-content: space-between; gap: 24px 0">'+''.join(cel(a,b) for a,b in L)+'</div>'
    sc=lambda hd_,x,note='': f'<section style="display: flex; flex-direction: column; gap: 20px"><div style="display: flex; flex-direction: column; gap: 4px"><h2 style="margin: 0; font-size: 18px; font-weight: 600; line-height: 24px">{hd_}</h2>{f"""<p style="margin: 0; line-height: 22px; color: {t["soft"]}">{note}</p>""" if note else ""}</div>{x}</section>'
    sh2=(LIGHT if t is A else DARK)['shadow2'];big=lambda hh,x,p: f'<div style="height: {hh}px; box-sizing: border-box; padding: 0 {p}px; border-radius: 9999px; background: {t["sel"]}; box-shadow: {sh2}; display: flex; align-items: center; gap: 16px; font-size: 28px; line-height: 40px">{x}</div>'
    cmp_=f'<div style="display: grid; grid-template-columns: repeat(2, 520px); justify-content: space-between">{cel("现在，左右两边的阴影被列表边缘裁掉",f"""<div style="padding: 12px 0 0"><div style="clip-path: inset(-32px 0)">{big(72,f"<span style=&quot;flex: 1&quot;>星桥支付</span>".replace("&quot;",chr(34))+g("run",t,32),40)}</div></div>""")}{cel("改完，四周的阴影完整",f"""<div style="padding: 16px 0 0">{big(64,g("run",t,32)+"<span>星桥支付</span>",24)}</div>""")}</div>'
    spin_=spn(t,'Connecting')
    R1=[('平时',rw('论文排版模板')),('鼠标移上去',rw('论文排版模板','hover',act='pin')),('按下',rw('论文排版模板','press',act='pin')),('选中',rw('论文排版模板','on')),
     ('选中，鼠标移上去',rw('论文排版模板','on',act='pin')),('选中，鼠标在图钉上',hot(rw('论文排版模板','on',act='pin'))),('键盘焦点',rw('论文排版模板',focus=True)),('选中，有键盘焦点',rw('论文排版模板','on',focus=True)),
     ('正在干活',rw('播客剪辑工具',lead=g('run',t))),('要你回应',rw('家庭影音库',lead=g('you',t),w=500)),('要你回应，鼠标移上去',rw('家庭影音库','hover',lead=g('you',t),w=500,act='pin')),('选中，正在干活',rw('星桥支付','on',lead=g('run',t))),
     ('已经置顶，鼠标移上去',rw('个人博客','hover',act='pinfill')),('名字太长',rw('checkout-backend-migration-and-review','hover',act='pin',mask=True)),('两台电脑上同名',rw('家庭影音库',tr='Studio Mac')),('已归档',rw('旧博客',tr='Deletes in 6d'))]
    R2=[('展开',hd('MacBook Pro')),('鼠标移上去',hd('MacBook Pro',st='hover')),('键盘焦点',hd('MacBook Pro',focus=True)),('鼠标在加号上',hd('MacBook Pro',addhot=True)),
     ('收起',hd('Studio Mac',open_=False)),('收起，里面有要你回应的',hd('MacBook Pro',open_=False,right=blue_n(1,t))),('离线',hd('Tokyo Mini',open_=False,right='Offline',add=False)),('还在连',hd('Studio Mac',open_=False,right=spin_,add=False))]
    R3=[('有 2 个要你回应',rt()),('鼠标移上去',rt('hover')),('选中',rt('on')),('键盘焦点',rt(focus=True)),('没有要你回应的',rt(right='')),('Router 正在干活',rt(right=g('run',t)))]
    R4_=[('平时',ft()),('鼠标在 Account 上',ft(t['hover'])),('用量打开着',ft(use_=True)),('设置里有事要处理',ft(dot=True))]
    body=f'''<main style="width: 1280px; height: {h}px; box-sizing: border-box; padding: 60px; display: flex; flex-direction: column; gap: 56px; background: {t["side"]}; color: {t["ink"]}; color-scheme: {t["scheme"]}; font-family: {FONT}; font-size: 14px; line-height: 20px">
<h1 style="margin: 0; font-size: 22px; font-weight: 600; line-height: 28px">{title}</h1>
{sc('Router',gd(R3))}
{sc('项目',gd(R1),'图标在最左边，图钉在最右边，鼠标移上去才出现，名字不会动。')}
{sc('电脑',gd(R2),'整行都能点。')}
{sc('最下面',gd(R4_))}
{sc('选中的阴影，放大 2 倍',cmp_)}
</main>'''
    return page(title,'',body,'class Component extends DCLogic {\nrenderVals() { return {}; }\n}').replace('<html lang="en">','<html lang="zh-CN">').replace('"width":260,"height":900',f'"width":1280,"height":{h}')
RAIL={'Main':rail_live(A,SHUT0),'Collapsed':rail_live(A,SHUT1),'Dark':rail_live(B,SHUT0),'SidebarNext':rail_live(A,SHUT0),'SidebarNextDark':rail_live(B,SHUT0),'States':railstates(A,'左栏的每种状态',H.get('States',1400)),'StatesDark':railstates(B,'左栏的每种状态，深色',H.get('StatesDark',1400))}
