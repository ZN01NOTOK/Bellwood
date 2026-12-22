# every settings page in both themes, for the one page that shows everything
import sys,json
_s=open('gset.py').read();exec(_s[:_s.index("OUT={}")])
import kit as K
out={}
def one(k,name,t,st):
    global ST
    _k,nav_,f_,tt=next(x for x in PAGES if x[0]==k)
    ST=dict(st or {});pg=f_(t);w=swin(nav_,sect_(pg,'flex: 1; min-height: 0; overflow: hidden;'),t,SH);ST={}
    return post(w)
def pone(k,t):
    global NARROW
    NARROW=True;_k,nav_,f_,tt=next(x for x in PAGES if x[0]==k);pg=f_(t);NARROW=False
    return post(sphone(nav_,pg,t,back=k in('claude','codex','sync')))
for nm,k,st in SETP: out[nm]=[one(k,nm,A,st),one(k,nm,B,st)]
for k in('providers','channels','resources','codex'): out['Phone'+k.capitalize()]=[pone(k,A),pone(k,B)]
json.dump(dict(pages=out,css=GCSS(A),cssd=GCSS(B),phc=PHC),open('../canvas/set.json','w'),ensure_ascii=False)
print({k:len(v[0]) for k,v in out.items()})
