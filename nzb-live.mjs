import { chromium } from 'playwright'
const b = await chromium.launch()
const ctx = await b.newContext({ viewport:{width:430,height:900}, deviceScaleFactor:2, isMobile:true, hasTouch:true })
const p = await ctx.newPage()
const errs=[]
p.on('console', m => { if (m.type()==='error') errs.push(m.text()) })
await p.goto('https://nazobets.web.app', { waitUntil:'networkidle' })
await p.waitForTimeout(1200)
await p.screenshot({ path:'/home/twigrapper/Work/nazobets/screenshots/20-live.png' })
console.log('errors:', errs.length ? errs : 'none')
await b.close()
