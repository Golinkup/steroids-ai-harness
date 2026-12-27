import { chromium } from 'playwright'
const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 430, height: 900 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
const page = await ctx.newPage()
const errs = []
page.on('pageerror', (e) => errs.push(e.message))
await page.goto('http://localhost:5200/', { waitUntil: 'networkidle' })
await page.waitForTimeout(400)
const btn = page.locator('[data-tab="search"]')
const box = await btn.boundingBox()
await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
await page.waitForTimeout(120)
await page.screenshot({ path: '/tmp/press.png', clip: { x: 0, y: 760, width: 430, height: 140 } })
// DOM sanity
const info = await page.evaluate(() => {
  const g = document.querySelector('.nz-nav__glass')
  return {
    layers: g ? [...g.children].map((c) => c.className) : [],
    highlight: getComputedStyle(document.documentElement).webkitTapHighlightColor,
    rect: g ? g.getBoundingClientRect().toJSON() : null,
    filter: g ? getComputedStyle(g).backdropFilter : null,
  }
})
console.log(JSON.stringify(info, null, 1))
console.log(errs.length ? errs : 'no page errors')
await browser.close()
