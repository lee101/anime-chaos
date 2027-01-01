import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import audit from '../src/studio/peaks.json' with { type: 'json' }

const site = 'http://127.0.0.1:5173/'
const studio = site + 'studio.html'
test.use({
  channel: 'chrome',
  launchOptions: {
    args: ['--disable-features=MediaRouter,DialMediaRouteProvider'],
  },
  viewport: { width: 1280, height: 810 },
  reducedMotion: 'reduce',
})

test('the game offers the standalone studio when WebGPU is unavailable', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }))
  await page.goto(site)
  await expect(page.locator('#message')).toContainText('WebGPU is unavailable')
  await page.getByRole('link', { name: /motion studio/ }).click()
  await expect(page).toHaveURL(studio)
  await expect(page.locator('#status')).toBeHidden({ timeout: 20000 })
  await expect(page.locator('#play')).toHaveAccessibleName('Play')
  await expect(page.locator('#library button')).toHaveCount(23)
  await expect(page.locator('a.download')).toHaveAttribute('download', 'Aster.vrm')
})

test('measure, rehearse, share and save a frame without any external requests', async ({
  page,
}) => {
  test.setTimeout(90000)
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  page.on('request', (r) => {
    if (!r.url().startsWith(site) && !/^(data|blob):/.test(r.url())) errors.push('External request')
  })
  await page.goto(studio + '?peak=pony-mm&discard=scratch#private')
  const seek = page.locator('#seek')
  const model = page.locator('#model')
  const pony = audit.clips.turn['pony-mm']
  await expect(seek).toHaveValue(String(pony.tick), { timeout: 25000 })
  await expect(page.locator('#now')).toHaveText('Turn')
  await expect(page.locator('#range')).toHaveValue('all')
  await expect(page.locator('#trace')).toBeVisible()
  await expect(page.locator('#library button')).toHaveCount(26)
  await model.press('ArrowRight')
  await expect(seek).toHaveValue(String(pony.tick + 1))
  await page.locator('#jump').click()
  await expect(seek).toHaveValue(String(pony.tick))
  await page.locator('#range').selectOption('one')
  await page.locator('#library button').filter({ hasText: 'Wrist rotation' }).click()
  const wrist = audit.clips.turn['wrist-deg']
  await expect(seek).toHaveValue(String(wrist.tick))
  await page.locator('#next').click()
  const frame = await seek.inputValue()
  await page.locator('#light').selectOption('gold')
  await page.locator('#bones').click()
  await model.press('KeyA')
  await page.locator('#share').click()
  const url = new URL(page.url())
  expect(url.hash).toBe('')
  expect(Object.keys(Object.fromEntries(url.searchParams)).sort()).toEqual([
    'bones',
    'camera',
    'clip',
    'frame',
    'light',
    'peak',
    'view',
  ])
  expect(url.searchParams.get('peak')).toBe('wrist-deg')
  expect(url.searchParams.get('clip')).toBe('turn')
  expect(url.searchParams.get('frame')).toBe(frame)
  await page.reload()
  await expect(page.locator('#status')).toBeHidden({ timeout: 20000 })
  await expect(page.locator('#range')).toHaveValue('one')
  await expect(page.locator('#light')).toHaveValue('gold')
  await expect(page.locator('#bones')).toHaveAttribute('aria-pressed', 'true')
  await expect(seek).toHaveValue(frame)
  await page.locator('#share').click()
  await expect(page).toHaveURL(url.href)
  await page.locator('button[data-mode="motion"]').click()
  await page.locator('#library button').filter({ hasText: 'Spin sweep' }).click()
  await page.locator('#jump').click()
  await expect(seek).toHaveValue('36')
  await page.locator('#speed').selectOption('0.25')
  await page.locator('#play').click()
  await expect(seek).not.toHaveValue('36')
  await page.locator('#jump').click()
  await page.locator('button[data-mode="face"]').click()
  await expect(page.locator('#library button')).toHaveCount(19)
  await page.locator('#library button').filter({ hasText: 'Left wink' }).click()
  const saved = page.waitForEvent('download')
  await page.locator('#capture').click()
  const file = await saved
  expect(file.suggestedFilename()).toBe('Aster-tail-36-blinkLeft.png')
  const pixels = readFileSync(await file.path())
  expect(pixels.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(pixels.length).toBeGreaterThan(40000)
  await page.locator('#light').selectOption('wire')
  await page.locator('#front').click()
  await page.locator('#back').click()
  expect(errors).toEqual([])
})

test('small screens keep scrubbing, peak jump and orbit available', async ({ page }) => {
  await page.goto(studio + '?clip=stomp&frame=500')
  await expect(page.locator('#status')).toBeHidden({ timeout: 20000 })
  await expect(page.locator('#seek')).toHaveValue('111')
  for (const [width, height] of [
    [320, 560],
    [390, 844],
    [568, 320],
    [844, 390],
    [806, 960],
  ]) {
    await page.setViewportSize({ width, height })
    await page.locator('button[data-mode="peaks"]').click()
    await page.locator('#library button').filter({ hasText: 'Knee height' }).click()
    for (const id of ['jump', 'time', 'share', 'orbit', 'seek', 'range']) {
      const button = page.locator('#' + id)
      await expect(button).toBeInViewport({ ratio: 0.99 })
    }
    await page.locator('#prev').click()
    await page.locator('#jump').click()
    await expect(page.locator('#seek')).toHaveValue('27')
    expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(width)
  }
})

test('a phone portrait leaves space above the crown, even when zoomed', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 560 })
  await page.goto(studio + '?clip=intro-vesper&frame=0')
  await expect(page.locator('#status')).toBeHidden({ timeout: 20000 })
  await page.locator('#portrait').click()
  const saved = page.waitForEvent('download')
  await page.locator('#capture').click()
  const file = await saved
  const top = await page.evaluate(async (png) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + png
    await image.decode()
    const canvas = document.createElement('canvas')
    const w = (canvas.width = image.width)
    const h = (canvas.height = image.height)
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(image, 0, 0)
    const rgba = ctx.getImageData(0, 0, w, h).data
    return Math.floor(rgba.findIndex((v, i) => i % 4 === 3 && v > 128) / (4 * w)) / h
  }, readFileSync(await file.path()).toString('base64'))
  expect(top).toBeGreaterThan(0.05)
  expect(top).toBeLessThan(0.22)
})

test('changing even metadata disables unverified pose markers', async ({ page }) => {
  const buffer = readFileSync('public/aster.vrm')
  const i = buffer.indexOf('Aster')
  expect(i).toBeGreaterThan(20)
  buffer[i] = 'a'.charCodeAt(0)
  await page.route(site + 'aster.vrm', (route) => route.fulfill({ body: buffer }))
  await page.goto(studio + '?peak=hem-mm&clip=__proto__&face=constructor')
  await expect(page.locator('#status')).toBeHidden({ timeout: 20000 })
  await page.locator('button[data-mode="peaks"]').click()
  await expect(page.locator('#library')).toContainText('The VRM has changed')
  await expect(page.locator('#range')).toBeHidden()
  await expect(page.locator('#now')).toHaveText('Rift stance')
})
