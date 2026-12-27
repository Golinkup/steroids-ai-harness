import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'

const url = process.argv[2] || 'http://localhost:5200/'
const outDir = process.argv[3] || '/home/twigrapper/Work/nazobets/screenshots'
mkdirSync(outDir, { recursive: true })

const browser = await chromium.launch()
const errors = []

const shoot = async (name, width, height, steps) => {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 })
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`${name}: ${m.text()}`)
  })
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`))
  await page.goto(url, { waitUntil: 'networkidle' })
  if (steps) await steps(page)
  await page.waitForTimeout(350)
  await page.screenshot({ path: `${outDir}/${name}.png` })
  await page.close()
}

const clickTab = (label) => async (page) => {
  await page.getByRole('button', { name: label, exact: false }).click()
  await page.waitForTimeout(250)
}

await shoot('01-feed-top', 430, 900)
await shoot('02-feed-second', 430, 900, async (page) => {
  await page.mouse.wheel(0, 900)
  await page.waitForTimeout(650)
})
await shoot('03-live', 430, 900, clickTab('Live'))
await shoot('04-search', 430, 900, async (page) => {
  await clickTab('Search')(page)
  await page.getByLabel('Search matches').fill('sundowns')
  await page.waitForTimeout(300)
})
await shoot('05-profile', 430, 900, clickTab('You'))
await shoot('06-feed-desktop', 1440, 900)
await shoot('07-search-desktop', 1440, 900, clickTab('Search'))

await browser.close()
console.log(errors.length ? `CONSOLE ERRORS:\n${errors.join('\n')}` : 'no console errors')
