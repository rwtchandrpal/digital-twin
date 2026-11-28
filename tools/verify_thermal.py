"""Independent cross-check of architecture §4.1 numbers (written separately from the TS implementation).
Run: python3 tools/verify_thermal.py  — pure stdlib.
Convention: crossing time = end of the first step where theta_h >= threshold."""
import math
TW=dict(x=.8,y=1.3,R=6,k11=.5,k21=2,k22=2,tw=7,ONAF=dict(S=100,to=150),ONAN=dict(S=60,to=210),dor=52,dhr=26)
PL=dict(TW,ONAF=dict(S=100,to=165),ONAN=dict(S=60,to=231),dor=53,dhr=27)
def dss(p,S,st): Ks=S/p[st]['S']; return p['dor']*((1+p['R']*Ks**2)/(1+p['R']))**p['x']
def init(p,S,ta,st):
    K=S/100; return [ta+dss(p,S,st), p['k21']*p['dhr']*K**p['y'], (p['k21']-1)*p['dhr']*K**p['y']]
def step(p,s,S,ta,st,dtm):
    K=S/100; to=p[st]['to']; o,h1,h2=s
    o+=dtm/(p['k11']*to)*(dss(p,S,st)-(o-ta))
    h1+=dtm/(p['k22']*p['tw'])*(p['k21']*p['dhr']*K**p['y']-h1)
    h2+=dtm/(to/p['k22'])*((p['k21']-1)*p['dhr']*K**p['y']-h2)
    return [o,h1,h2]
hs=lambda s:s[0]+s[1]-s[2]
amb=lambda h:17+7*math.cos(2*math.pi*(h-15)/24)
def Kprof(h): return .4+.3*math.exp(-((h-8)/1.5)**2)+.55*math.exp(-((h-20)/2)**2)
def crossings(p,S0,S1,ta_fn,st,dts,thr,T,h0=0):
    s=init(p,S0,ta_fn(h0),st); out={}; n=int(T*60/dts)
    for i in range(n):
        t=(i+1)*dts/60; s=step(p,s,S1,ta_fn(h0+i*dts/3600),st,dts/60)
        for th in thr:
            if th not in out and hs(s)>=th: out[th]=round(t,2)
    return out,s
print("step .8->1.3 @30C dt60:",crossings(TW,80,130,lambda h:30,'ONAF',60,[98,110,120],120))
print("  dt1:",crossings(TW,80,130,lambda h:30,'ONAF',1,[98,110,120],120)[0], "end",round(hs(crossings(TW,80,130,lambda h:30,'ONAF',60,[98,110,120],120)[1]),2))
k18=Kprof(18)*100
print("K(18)=",round(k18,1),"amb18",round(amb(18),2))
for dts in (60,1):
    print(f"overload 1.4 from 18:00 dt{dts}:",crossings(TW,k18,140,amb,'ONAF',dts,[98,110,120,140],300,h0=18)[0])
# fan failure: plant ONAN vs twin ONAF, 85 MVA 18C
pl=init(PL,85,18,'ONAF'); tw=init(TW,85,18,'ONAF')
for m in range(1,241):
    pl=step(PL,pl,85,18,'ONAN',1); tw=step(TW,tw,85,18,'ONAF',1)
    if m in (15,60,240): print("fan fail t",m,"resid",round(hs(pl)-hs(tw),2),"plant hs",round(hs(pl),2))
print("steady no-fan 85MVA 18C: twin",round(hs(init(TW,85,18,'ONAN')),2),"plant",round(hs(init(PL,85,18,'ONAN')),2))
# normal 3 days, plant, fan controller 65/50, vs fans always on
for mode in ('ctrl','on'):
    st='ONAF'; s=init(PL,Kprof(0)*100,amb(0),st); pk=0
    for i in range(3*1440):
        h=(i/60)%24
        if mode=='ctrl':
            if s[0]>=65: st='ONAF'
            elif s[0]<=50: st='ONAN'
        s=step(PL,s,Kprof(h)*100,amb(h),st,1); pk=max(pk,hs(s))
    print("normal 3d peak plant",mode,round(pk,2))
# invariance worst cases, 1h
def inv(S0,S1,ta,st):
    a=init(TW,S0,ta,st); b=list(a)
    for i in range(3600): a=step(TW,a,S1,ta,st,1/60)
    for i in range(60): b=step(TW,b,S1,ta,st,1)
    return round(abs(hs(a)-hs(b)),3)
for c in [(80,130,30,'ONAF'),(20,150,40,'ONAN'),(0,200,40,'ONAN'),(0,200,40,'ONAF'),(200,0,40,'ONAN')]: print("invariance",c,inv(*c))
print("---")
for P,name in ((TW,'twin'),(PL,'plant')):
  for mode in ('ctrl','on'):
    st='ONAF'; s=init(P,Kprof(0)*100,amb(0),st); pks=[]
    for d in range(3):
      pk=0
      for i in range(1440):
        h=i/60
        if mode=='ctrl':
            if s[0]>=65: st='ONAF'
            elif s[0]<=50: st='ONAN'
        s=step(P,s,Kprof(h)*100,amb(h),st,1); pk=max(pk,hs(s))
      pks.append(round(pk,2))
    print(name,mode,"daily peaks",pks)
