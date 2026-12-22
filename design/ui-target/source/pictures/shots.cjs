const {chromium}=require('playwright');const path=require('path');const page=require('url').pathToFileURL(path.join(__dirname,'../../parts/PartsEn.dc.html')).href;
(async()=>{const b=await chromium.launch();const G={basics:[0,1,2,3],controls:[4,5,6],'message-box':[7,8],windows:[9,10]};
for(const k in G){const p=await b.newPage({viewport:{width:1280,height:1000},deviceScaleFactor:1.5});await p.goto(page);await p.waitForTimeout(1600);
 await p.evaluate(keep=>{const m=document.querySelector('main');m.style.height='auto';[...m.querySelectorAll(':scope > section')].forEach((s,i)=>{if(!keep.includes(i))s.style.display='none'})},G[k]);
 const m=await p.$('main');const q=await m.boundingBox();console.log(k,Math.round(q.width),Math.round(q.height));await m.screenshot({path:path.join(__dirname,k+".png"),animations:'disabled'});await p.close()}
await b.close()})()
