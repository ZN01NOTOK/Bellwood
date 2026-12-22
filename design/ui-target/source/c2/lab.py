import math
def h2r(h): return [int(h[i:i+2],16)/255 for i in (1,3,5)]
def lin(x): return x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4
def gam(x): x=max(0,min(1,x)); return 12.92*x if x<=.0031308 else 1.055*x**(1/2.4)-.055
def r2h(r): return '#'+''.join('%02x'%round(max(0,min(1,x))*255) for x in r)
M=[[.4124564,.3575761,.1804375],[.2126729,.7151522,.0721750],[.0193339,.1191920,.9503041]]
MI=[[3.2404542,-1.5371385,-.4985314],[-.9692660,1.8760108,.0415560],[.0556434,-.2040259,1.0572252]]
W=[.95047,1,1.08883]
mul=lambda A,v:[sum(a*b for a,b in zip(r,v)) for r in A]
def lab(h):
    x=[a/w for a,w in zip(mul(M,[lin(c) for c in h2r(h)]),W)]
    f=[t**(1/3) if t>.008856 else 7.787*t+16/116 for t in x]
    return 116*f[1]-16,500*(f[0]-f[1]),200*(f[1]-f[2])
def lch(h):
    L,a,b=lab(h);return L,math.hypot(a,b),math.degrees(math.atan2(b,a))%360
def fromlch(L,C,H):
    a=C*math.cos(math.radians(H));b=C*math.sin(math.radians(H));fy=(L+16)/116;f=[fy+a/500,fy,fy-b/200]
    x=[(t**3 if t**3>.008856 else (t-16/116)/7.787)*w for t,w in zip(f,W)];return mul(MI,x)
def hexlch(L,C,H):
    while C>0:
        r=fromlch(L,C,H)
        if all(-.0005<=v<=1.0005 for v in r): return r2h([gam(v) for v in r]),round(C,1)
        C-=.5
    return r2h([gam(v) for v in fromlch(L,0,0)]),0
def Y(h): r=[lin(c) for c in h2r(h)];return .2126*r[0]+.7152*r[1]+.0722*r[2]
def cr(a,b): a,b=sorted((Y(a),Y(b)),reverse=True);return (a+.05)/(b+.05)
def grayL(L): return hexlch(L,0,0)[0]
DEU=[[.367322,.860646,-.227968],[.280085,.672501,.047413],[-.011820,.042940,.968881]]
PRO=[[.152286,1.052583,-.204868],[.114503,.786281,.099216],[-.003882,-.048116,1.051998]]
def sim(h,M_): return r2h([gam(v) for v in mul(M_,[lin(c) for c in h2r(h)])])
def dE(a,b): return math.dist(lab(a),lab(b))
def gry(h): return grayL(lab(h)[0])
