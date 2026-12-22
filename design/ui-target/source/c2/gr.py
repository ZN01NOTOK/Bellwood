# task graph picture: solid blocks on graph paper, like the desktop overview
def tgraph(paper,line,fill,w=560,G=None):
    # columns x, rows y on a 560x120 stage; node 44x20, radius 4
    N={'a':(0,1,'done'),'b':(1,0,'done'),'c':(1,1,'done'),'d':(1,2,'run'),'e':(2,0,'you'),'f':(2,1,'run'),'g':(3,0,'none'),'h':(3,1,'fail'),'i':(3,2,'none'),'j':(4,1,'none')}
    E=['ab','ac','ad','be','cf','eg','fh','fi','di','gj','hj','ij']
    W,H,nw,nh=560,120,56,20;gx=(W-48-nw)/4
    if G: N,E=G;gx=(W-48-nw)/max(v[0] for v in N.values())
    pos=lambda k:(24+N[k][0]*gx,16+N[k][1]*34)
    d=''
    for a,b in E:
        x1,y1=pos(a);x2,y2=pos(b);x1+=nw;y1+=nh/2;y2+=nh/2
        c=(x1+x2)/2 if N[b][0]-N[a][0]==1 else x1+30
        if N[b][0]-N[a][0]>1: c=x1+gx/2
        d+=f'M{x1:.1f} {y1:.1f}H{x2:.1f}' if y1==y2 else f'M{x1:.1f} {y1:.1f}C{c:.1f} {y1:.1f} {c:.1f} {y2:.1f} {x2:.1f} {y2:.1f}'
    r=''.join(f'<rect x="{pos(k)[0]:.1f}" y="{pos(k)[1]:.1f}" width="{nw}" height="{nh}" rx="4" fill="{fill[v[2]]}"></rect>' for k,v in N.items())
    return f'<svg role="img" aria-label="Task graph" viewBox="0 0 {W} {H}" style="width: 100%; height: auto; display: block; border-radius: 12px; background: {paper}"><path d="{d}" fill="none" stroke="{line}" stroke-width="1.25" stroke-linecap="round"></path>{r}</svg>'
# the 5-step graph used wherever a row says 2/5
G5=({'a':(0,1,'done'),'b':(1,1,'done'),'c':(2,0,'you'),'d':(2,2,'run'),'e':(3,1,'none')},['ab','bc','bd','ce','de'])
