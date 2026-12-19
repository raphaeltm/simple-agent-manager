import { expect, expectNoOverflowOrSeriousAxeViolations, test } from './fixtures';

/**
 * Blog index (src/pages/blog/index.astro): posts are listed newest first. Pinning (`pinned` /
 * `pinnedUntil` frontmatter) is covered by tests/blog-pin.test.ts.
 */

test.describe('blog index', () => {
  test('lists posts newest first', async ({ page }) => {
    await page.goto('/blog/');
    const main = page.locator('main');
    await expect(main.locator('.post-grid a').first()).toBeVisible();
    const gridDates = await main
      .locator('.post-grid time')
      .evaluateAll((els) => els.map((el) => el.getAttribute('datetime') ?? ''));
    expect(gridDates.length).toBeGreaterThan(1);
    expect([...gridDates].sort().reverse()).toEqual(gridDates);
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`has no overflow or serious accessibility violations (${theme})`, async ({ page }) => {
      await page.addInitScript(
        (value) => window.localStorage.setItem('starlight-theme', value),
        theme
      );
      await page.goto('/blog/');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('main a[href^="/blog/"]').first()).toBeVisible();
      // Cards fade in on scroll; axe would sample blended mid-transition colours (see marketing-pages.spec.ts).
      await page.addStyleTag({
        content:
          '.animate-on-scroll{opacity:1 !important;transform:none !important;transition:none !important}',
      });
      await page.waitForTimeout(300);
      await expectNoOverflowOrSeriousAxeViolations(page);
    });
  }
});
