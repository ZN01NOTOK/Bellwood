# ---- rows without boxes: words and hairlines. A fill shows only under the pointer ----
def qb(x,t=A,last=True,c='',off=False,cls=''):
    """an action inside a row: medium weight, no fill. last: True hangs its padding outside the edge, None keeps it where a filled button would be"""
    return f'<button type="button"{" disabled" if off else ""}{f""" class="{cls}" """ if cls else ""} style="{BASE} height: 32px; padding: 0 12px;{"" if last is None else " margin-right: -12px;" if last else " margin-right: 4px;"} flex: none; border-radius: 9999px; background: transparent; color: {t["dis"] if off else c or t["ink"]}; font-size: 14px; line-height: 20px; font-weight: 500; white-space: nowrap">{x}</button>'
def qs(v,label,t=A,last=True,off=False,st=''):
    """a value you can change: regular weight and an arrow, no fill"""
    return f'<button type="button" aria-label="{label}" aria-haspopup="listbox"{" disabled" if off else ""} style="{BASE} height: 32px; padding: 0 8px 0 12px;{" margin-right: -12px;" if last else ""} flex: none; border-radius: 9999px; background: {t["hover"] if st else "transparent"}; color: {t["dis"] if off else t["ink"]}; display: flex; align-items: center; gap: 4px; font-size: 14px; line-height: 20px; white-space: nowrap">{v}<span style="color: {t["dis"] if off else t["soft"]}">{IK.ui("down")}</span></button>'
def qv(x,t=A,c='',lead=''): return f'<span style="display: flex; align-items: center; gap: 8px; color: {c or t["soft"]}; font-variant-numeric: tabular-nums; white-space: nowrap">{lead}{x}</span>'
def qgo(x='',t=A,k='right'): return f'<span style="display: flex; align-items: center; gap: 4px; margin-right: -4px; color: {t["soft"]}; font-variant-numeric: tabular-nums; white-space: nowrap">{x}{IK.ui(k)}</span>'
def qm(label,t=A): return icb('more',label,t).replace('style="','style="margin-right: -8px; ',1)
def qmeta(x,t=A): return f'<span style="margin-left: 8px; font-size: 12px; line-height: 16px; color: {t["soft"]}; font-variant-numeric: tabular-nums">{x}</span>' if x else ''
def qrow(title,ctl='',meta='',desc='',t=A,lead='',gap=0):
    tx=f'<span style="font-size: 12px; line-height: 16px; color: {t["soft"]}">{desc}</span>' if desc else ''
    return f'<div style="min-height: {64 if desc else 48}px; box-sizing: border-box; padding: {12 if desc else 8}px 12px; display: flex; align-items: center; gap: 16px"><div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px"><span style="display: flex; align-items: center">{f"""<span style="margin-right: 8px; display: grid; place-items: center">{lead}</span>""" if lead else ""}<span style="min-width: 0; overflow-wrap: anywhere">{title}{qmeta(meta,t)}</span></span>{tx}</div>{f"""<div style="display: flex; align-items: center; gap: {gap}px; flex: none">{ctl}</div>""" if ctl else ""}</div>'
QHL=lambda t=A: f'<div aria-hidden="true" style="height: 1px; margin: 0 12px -1px; background: {t["sel"]}; position: relative"></div>'
qgr=lambda *L,t=A: QHL(t).join(x for x in L if x)
def spn(t=A,label='Loading',s=16):
    """waiting is only ever a spinner; the words are for screen readers"""
    return f'<span role="status" aria-label="{label}" style="display: grid; place-items: center; width: {s}px; height: {s}px; flex: none">{SPIN(t["soft"],s)}</span>'
