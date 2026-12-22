# ---- 6 menus, lists, tooltips ----
def mr(x,t=A,st='',lead='',tr='',c='',tail='',on=False,h=32,sub_=''):
    bg={'hover':t['hover'] if t is A else t['sel']}.get(st,'');col=t['dis'] if st=='off' else c or t['ink']
    return f'<button type="button" role="menuitem"{" disabled" if st=="off" else ""} style="{BASE} width: 100%; min-height: {h}px; padding: 0 16px; display: flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px; color: {col};{" background: "+bg+";" if bg else ""}">{lead}<span style="flex: 1; min-width: 0; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{x}</span>{small(tr,t["soft"]) if tr else ""}{tail}{IK.ui("check") if on else ""}</button>'
def mbox(x,w=208,t=A,label='Menu',pad=0): return f'<div role="menu" aria-label="{label}" style="width: {w}px; max-width: 100%; box-sizing: border-box; border-radius: 20px; overflow: hidden; padding: {pad}px 0; background: {SFC(t)}; color: {t["ink"]}; box-shadow: {FSH(t)}; text-align: left">{x}</div>'
hrl=lambda t=A: f'<div style="height: 1px; background: {t["sel"]}"></div>'
def fcts(L,t=A): return f'<dl style="margin: 0; padding: 12px 16px; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 16px; font-size: 12px; line-height: 16px">'+''.join(f'<dt style="color: {t["soft"]}">{a}</dt><dd style="margin: 0; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;{" font-family: "+MONO+";" if m_ else ""}">{b}</dd>' for a,b,m_ in L)+'</dl>'
WF=[('Role','reviewer r3',0),('Model','GPT-6.1-Sol High',0),('Duration','12m',0),('Branch','fix/refund-idempotency',1)]
wmenu=lambda t=A: mbox(fcts(WF,t)+hrl(t)+mr('View group G12',t)+mr('Rename',t)+mr('Stop',t,'hover')+mr('End',t,c=t['t']['red']),248,t,'Worker actions')
ME=[('Worker 的 ⋯',wmenu(),'先列信息，再列操作。'),
 ('深色',wmenu(B),''),
 ('只读的 Worker',mbox(fcts([('Model','Opus High',0),('Duration','3m',0),('Access','Read-only',0),('Isolation','Tool guard only',0)])+hrl()+mr('Stop')+mr('End',c=T['red']),248),'多两行：权限和隔离方式。'),
 ('切换电脑',mbox(mr('MacBook Pro',tr='Online',on=True)+mr('Studio Mac',tr='Online',st='hover')+mr('Tokyo Mini',tr='Offline',c=A['soft'])+hrl()+mr('Manage computers…'),248),'状态用文字，不用彩色圆点。'),
 ('侧聊',mbox(mr('限流方案的几个疑问',lead=g('run',A))+mr('退款规则怎么定',st='hover',lead=g('none',A))+hrl()+mr('New side chat',lead=IK.ui('plus')),248),'先列开着的，最后一行新开。'),
 ('之前的 Worker',mbox(mr('#126 初版，没去重',lead=g('fail',A),tr='Ended')+mr('#121 复现问题',lead=g('done',A),tr='Ended',st='hover'),248),'点任务行上的 +2 打开。'),
 ('重试时换服务商',mbox(mr('Retry',st='hover')+mr('Retry with Codex')+mr('Retry with Antigravity'),248),'额度用完、没登录时才有后两项。'),
 ('选项目',mbox(mr('星桥支付',on=True)+mr('家庭影音库',tr='Custom',st='hover')+mr('个人博客'),248),'单独改过设置的写 Custom。'),
 ('任务图',mbox(mr('Cancel graph…',c=T['red'])),'省略号表示还会再问一次。'),
 ('文件',mbox(mr('Download')+mr('Show in Finder',st='hover')+mr('Open',st='off')),'不能直接打开的变灰。'),
 ('没有可显示的',mbox(mr(f'<span style="color: {A["soft"]}">No details available</span>')),'留一行灰字。')]
z1=sec3('点开的菜单',f'<div style="padding: 40px 32px; border-radius: 16px; background: {STG}; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 40px 24px; align-items: start">'+''.join(f'<div style="display: flex; flex-direction: column; gap: 12px; min-width: 0">{x}<div style="padding: 0 16px; display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 500">{l}</span>{f"""<span style="color: {n["soft"]}">{nt}</span>""" if nt else ""}</div></div>' for l,x,nt in ME)+'</div>','行高 32，高亮铺满整行。能用一句话说清的，前面不放图标。')
# suggestions above the composer
def sug(rows,t=A,w='100%'): return f'<div role="listbox" style="width: {w}; border-radius: 20px; overflow: hidden; background: {SFC(t)}; color: {t["ink"]}; box-shadow: {FSH(t)}">{"".join(rows)}</div>'
def sr(a,b='',st='',lead='',t=A,c='',mo=0): return f'<div role="option" aria-selected="{"true" if st else "false"}" style="height: 32px; padding: 0 16px; display: flex; align-items: center; gap: 8px; cursor: pointer;{" background: "+(t["hover"] if t is A else t["sel"])+";" if st=="hover" else ""}">{lead}<span style="flex: none; max-width: 60%;{f" width: {mo}px;" if mo else ""} overflow: hidden; text-overflow: ellipsis; white-space: nowrap;{" color: "+c+";" if c else ""}">{a}</span><span style="flex: 1; min-width: 0; color: {t["dis"] if False else t["soft"]}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{b}</span></div>'
def withc(rows,v,ph='Message 星桥支付…',right=True): return f'<div style="display: flex; flex-direction: column; gap: 8px">{sug(rows)}{cmpr(ph,v=v,right=trg() if right else "",send="off",st="type")}</div>'
fl=IK.ui('file')
SU=[('输入 / 出现命令',withc([sr('/hub:worker','Pick provider, model and effort for Workers','hover',mo=88),sr('/compact','Summarize the conversation to free up context',mo=88),sr('/review','Review the current changes',mo=88)],'/'),'上下键选，回车确认，Esc 关掉。'),
 ('输入 @ 出现文件',withc([sr('限流方案.md','docs','',fl),sr('limiter.ts','src/gateway','hover',fl),sr('limiter.test.ts','src/gateway','',fl)],'看一下 @lim'),'名字在前，文件夹在后。'),
 ('Router 里输入 @ 出现项目',withc([sr('星桥支付','MacBook Pro','hover',mo=88),sr('家庭影音库','MacBook Pro',mo=88),sr('论文排版模板','Studio Mac',mo=88)],'@',ph='Tell Router, or type @ to pick a project…',right=False),'有好几台电脑时，写出在哪一台。'),
 ('没有匹配的',withc([sr(f'<span style="color: {A["soft"]}">No matching files</span>')],'看一下 @zzz'),'留一行灰字，不突然消失。'),
 ('给 Worker 选模型，一步一步选',withc([sr('Default','GPT-6.1-Sol'),sr('GPT-6.1-Sol','','hover'),sr('GPT-6-Astra'),sr('GPT-6.1 Terra')],'/hub:worker codex '),'先服务商，再模型，再强度。'),
 ('最后一项去添加服务商',withc([sr('Claude Code','','',''),sr('Codex','','hover',''),sr('Add provider…','','','')],'/hub:worker '),'不用另一种颜色，省略号表示会打开设置。')]
z2=sec3('打字时弹出的列表','<div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 40px 24px; align-items: end">'+''.join(spec(l,x,nt) for l,x,nt in SU)+'</div>','和输入框一样宽，贴在上面，隔 8。')
# select opened
def selo(v,rows,w=240,t=A): return f'<div style="display: flex; flex-direction: column; gap: 4px; width: {w}px; max-width: 100%">{slc(v,v,t,32,"open")}{mbox("".join(rows).replace("padding: 0 16px","padding: 0 12px"),w,t,v)}</div>'
def selq(v,rows,w=240,t=A): return f'<div style="display: flex; flex-direction: column; align-items: flex-end; gap: 4px; width: {w}px; max-width: 100%">{qs(v,v,t,False,st="open")}{mbox("".join(rows).replace("padding: 0 16px","padding: 0 12px"),w,t,v)}</div>'
PJ=('星桥支付','家庭影音库','个人博客','论文排版模板','播客剪辑工具','开源压测工具','行情抓取')
SE=[('设置里，没有框',selq('System',[mr('System',on=True),mr('Light',st='hover'),mr('Dark')]),''),
 ('选项很多，在里面滚',selq('星桥支付',['<div style="max-height: 176px; overflow: auto; scrollbar-width: none">'+''.join(mr(x,on=x=='星桥支付',st='hover' if x=='个人博客' else '') for x in PJ)+'</div>']),''),
 ('表单里，一圈细边',selo('MacBook Pro',[mr('MacBook Pro',on=True),mr('Studio Mac',st='hover'),mr('Tokyo Mini',st='off',tr='Offline')]),''),
 ('还能去添加',selo('Claude Code',[mr('Claude Code',on=True),mr('Codex',st='hover'),mr('Kimi Code',tr='Not signed in'),hrl(),mr('Add provider…')]),'')]
z3=sec3('下拉框打开后','<div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 24px; align-items: start; min-height: 264px">'+''.join(top(l,x) for l,x,nt in SE)+'</div>','和菜单同一种样子，当前项右边打勾，不能选的变灰。')
tip=lambda x: f'<span role="tooltip" style="padding: 4px 12px; border-radius: 12px; background: {A["ink"]}; color: #ffffff; font-size: 12px; line-height: 16px; white-space: nowrap">{x}</span>'
tipd=lambda x: f'<span role="tooltip" style="padding: 4px 12px; border-radius: 12px; background: {B["ink"]}; color: {B["base"]}; font-size: 12px; line-height: 16px; white-space: nowrap">{x}</span>'
tcol=lambda a,b: f'<div style="height: 72px; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 6px">{b}{a}</div>'
TP=[('只有图标的按钮',tcol(icb('message','Side chat',bg=A['hover']),tip('Side chat')),'写按钮的名字'),
 ('带快捷键',tcol(icb('terminal','Terminal',bg=A['hover']),tip(f'Terminal <span style="margin-left: 4px; color: {A["edge"]}">Ctrl+`</span>')),'快捷键浅一点'),
 ('名字被截断',tcol(f'<div style="width: 176px">{r("checkout-backend-migration-and-review",A,A["hover"],lead=None)}</div>',tip('checkout-backend-migration-and-review')),'写完整的名字'),
 ('任务图的节点',tcol(nd('fail',A,w=56,h=20),tip('Webhook 验签加固 <span style="margin-left: 4px; color: #bbbbbb">Review failed</span>')),'写名字和状态'),
 ('深色',f'<div style="padding: 8px 16px; border-radius: 16px; background: {B["base"]}">{tcol(icb("message","Side chat",B,bg=B["sel"]),tipd("Side chat"))}</div>','深色里反过来用白底')]
z4=sec3('悬停提示','<div style="display: grid; grid-template-columns: 1fr 1fr 1.6fr 1.5fr 1fr; gap: 16px; align-items: end">'+''.join(f'<div style="display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center">{x}<div style="display: flex; flex-direction: column; gap: 2px"><span style="font-weight: 500">{l}</span><span style="color: {n["soft"]}">{nt}</span></div></div>' for l,x,nt in TP)+'</div>','停半秒才出现，一行字，不放按钮。')
DET['DtMenu']=lambda h: bd('菜单、列表和提示',[z1,z2,z3,z4],h)
