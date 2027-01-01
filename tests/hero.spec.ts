import { expect, test } from '@playwright/test'

test.use({
  channel: 'chrome',
  launchOptions: {
    args: ['--disable-features=MediaRouter,DialMediaRouteProvider', '--enable-unsafe-webgpu'],
  },
  viewport: { width: 960, height: 640 },
})

for (const titan of ['vesper', 'caldera', 'nacre']) {
  test(`walk and channel: ${titan}`, async ({ page }, info) => {
    test.setTimeout(120000)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await page.goto(`http://127.0.0.1:5173/?scene=play&mode=sandbox&manual=1&input=1&titan=${titan}`)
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
    await page.keyboard.down('w')
    const walking = await advance(0.65)
    await page.keyboard.up('w')
    expect(walking.player.position).not.toEqual(start.player.position)
    expect(walking.hero.stride).toBeGreaterThan(start.hero.stride)
    expect(walking.hero).toMatchObject({ ...walking.player.position })
    await page.mouse.down({ button: 'right' })
    const active = await advance(1.4)
    await page.mouse.up({ button: 'right' })
    expect(active.player.power).toBe('channeling')
    await page.screenshot({ path: info.outputPath('power.jpg') })
    expect(errors).toEqual([])
  })
}
