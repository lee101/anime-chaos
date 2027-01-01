import { expect, test } from '@playwright/test'
import { Costume, SECTORS } from '../src/sim/costume'

test('secondary motion survives a hard stop and settles without changing replay samples', () => {
  const costume = new Costume()
  for (let i = 0; i < 120; i++) costume.step(22, i ? 22 : 0, 5, i / 9, 0, 1)
  const running = costume.sample()
  expect(running.right[0]).toBeGreaterThan(0.2)
  expect(running.left).not.toEqual(running.right)
  expect(running.left[5]).toBeGreaterThan(0)
  expect(running.journal).toBeGreaterThan(0)
  const saved = structuredClone(running)
  const maximum = () => {
    const { left, right, pleats, journal, skirt, ribbon } = costume.sample()
    return Math.max(...[...left, ...right, ...pleats, journal, skirt, ribbon].map(Math.abs))
  }
  costume.step(0, 22, -10, 0, 100, 0)
  for (let i = 0; i < 240; i++) {
    costume.step(0, 0, 0, 0, 0, 0)
    expect(maximum()).toBeLessThanOrEqual(0.4)
  }
  expect(running).toEqual(saved)
  expect(maximum()).toBeLessThan(0.0001)
})

test('stomp pushes the nearby skirt panels out without lifting the entire skirt', () => {
  const costume = new Costume()
  costume.step(0, 0, 0, 0, 0, 0, 1)
  const { pleats } = costume.sample()
  expect(pleats[2 * SECTORS + 2]).toBeGreaterThan(0.08)
  expect(pleats[2 * SECTORS + 2]).toBeGreaterThan(pleats[2])
  expect(pleats[2 * SECTORS + 14]).toBe(0)
})

test.use({
  channel: 'chrome',
  launchOptions: {
    args: ['--disable-features=MediaRouter,DialMediaRouteProvider', '--enable-unsafe-webgpu'],
  },
  viewport: { width: 960, height: 640 },
})

test('the title selects Aster by default and both playable downloads match their skins', async ({
  page,
}) => {
  test.setTimeout(120000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.goto('http://127.0.0.1:5173/?titan=nacre')
  const launch = page.locator('.departure button')
  const download = page.locator('.avatar-link')
  await launch.waitFor({ timeout: 50000 })
  await expect(page).toHaveTitle('Anime Chaos')
  await expect(page.locator('.studio-link')).toHaveAttribute('href', './studio.html')
  await expect(download).toHaveAttribute('href', './aster.vrm')
  await expect(download).toHaveAttribute('download', 'Aster.vrm')
  const change = page.locator('.avatar-switch')
  await expect(change).toContainText('Play as Mio')
  await change.click()
  await page.waitForURL(/avatar=mio/)
  await launch.waitFor({ timeout: 50000 })
  await expect(download).toHaveAttribute('href', './hero.vrm')
  await expect(change).toContainText('Play as Aster')
  expect(new URL(page.url()).searchParams.get('titan')).toBe('nacre')
  await page.goto('http://127.0.0.1:5173/?scene=play&avatar=mio&mode=sandbox&manual=1&input=1')
  await page.evaluate(() => window.breakwater.advance(0))
  await page.keyboard.down('w')
  const stride = await page.evaluate(async () => {
    await window.breakwater.advance(0.55)
    return (window.breakwater.snapshot().hero as import('../src/core/scene').HeroMotion).stride
  })
  expect(stride).toBeGreaterThan(0)
  expect(errors).toEqual([])
})

for (const titan of ['vesper', 'caldera', 'nacre']) {
  test(`walk and channel: ${titan}`, async ({ page }, info) => {
    test.setTimeout(120000)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await page.goto(
      `http://127.0.0.1:5173/?scene=play&mode=sandbox&manual=1&input=1&titan=${titan}`,
    )
    const advance = (seconds: number) =>
      page.evaluate(async (seconds) => {
        await window.breakwater.advance(seconds)
        const { player, screen, titan, hero } = window.breakwater.snapshot()
        return {
          player: player as import('../src/core/world').PlayerState,
          screen,
          titan,
          hero: hero as import('../src/core/scene').HeroMotion,
        }
      }, seconds)
    const start = await advance(0)
    expect(start.screen).toBe('run')
    expect(start.titan).toBe(titan)
    const guide = await page.locator('#guide').boundingBox()
    expect(guide!.x + guide!.width).toBeLessThan(page.viewportSize()!.width * 0.3)
    await page.keyboard.down('w')
    const walking = await advance(0.65)
    await page.keyboard.up('w')
    expect(walking.player.position).not.toEqual(start.player.position)
    expect(walking.hero.stride).toBeGreaterThan(start.hero.stride)
    expect(walking.hero.costume?.left[0]).toBeGreaterThan(0)
    expect(walking.hero).toMatchObject({ ...walking.player.position })
    await page.mouse.down({ button: 'right' })
    const active = await advance(1.4)
    await page.mouse.up({ button: 'right' })
    expect(active.player.power).toBe('channeling')
    await page.screenshot({ path: info.outputPath('power.jpg') })
    expect(errors).toEqual([])
  })
}
