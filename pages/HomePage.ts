import { Locator, Page, Request, Response, expect } from '@playwright/test';
import { BasePage } from './BasePage';
import { healing } from '../utils/selfHealing';
import { site } from '../fixtures/siteProfile';

/**
 * Standard Bank home page — the launch point of the journey.
 * Its header carries two navigation bars:
 *   top bar       → client segment (Personal, Business, Corporate, Wealth)
 *   secondary bar → section nav for the chosen segment (Products and
 *                   Services, About us, Locate Us, Contact us)
 *
 * Interactive elements use self-healing locator chains:
 *   1. stable structural class      (most stable — the design system's BEM)
 *   2. accessible role + name       (survives CSS refactors)
 *   3. visible text / href          (last resort)
 */
export class HomePage extends BasePage {
  constructor(page: Page) {
    super(page);
  }

  /** The client-segment tab in the header's top bar, e.g. "Personal". */
  private segmentLink(segment: string) {
    const name = new RegExp(`^\\s*${segment}\\s*$`, 'i');
    return healing(this.page, `${segment} segment tab`, [
      {
        name: 'top-bar nav item',
        build: p => p.locator('.header__top-bar-nav-item a').filter({ hasText: name }),
      },
      { name: 'role=link', build: p => p.getByRole('link', { name }) },
      { name: 'href', build: p => p.locator(`header a[href$="/${segment.toLowerCase()}"]`) },
    ]);
  }

  /** The "Products and Services" tab in the header's secondary bar. */
  private productsAndServicesLink = healing(this.page, 'Products and Services nav tab', [
    {
      name: 'secondary-bar nav item',
      build: p =>
        p
          .locator('.header__secondary-bar-nav-item a')
          .filter({ hasText: /^\s*products and services\s*$/i }),
    },
    {
      name: 'href',
      build: p => p.locator('header a[href$="/products-and-services"]'),
    },
    {
      name: 'role=link',
      build: p => p.getByRole('link', { name: /products and services/i }),
    },
  ]);

  /**
   * Open a client segment from the header's top bar and return the page the
   * journey continues on.
   *
   * This is not the one-liner it looks like: the segments do not all behave
   * the same way. Personal and Business route in the same tab, while
   * Corporate and Wealth carry target="_blank" and open a NEW TAB on a
   * different host. Clicking those and then asserting on the original page
   * silently tests the page you were already on — which is exactly the trap
   * this method exists to close.
   */
  async openSegment(segment: string): Promise<Page> {
    const link = await this.segmentLink(segment).resolve();
    const opensNewTab = (await link.getAttribute('target')) === '_blank';

    if (!opensNewTab) {
      await link.click();
      await this.checkpointReached('01-segment-selected');
      return this.page;
    }

    const popup = await this.clickIntoNewTab(segment, link);
    await popup.waitForLoadState('domcontentloaded');
    console.info(`[JOURNEY] "${segment}" opened in a new tab: ${popup.url()}`);
    await this.checkpointReached('01-segment-selected-new-tab');
    return popup;
  }

  /**
   * Click a target="_blank" link and return the tab it opened — or fail
   * with a message that says WHICH half of the journey broke.
   *
   * Playwright's 'page' event does not fire when a tab opens. It fires when
   * the tab's first navigation COMMITS, which needs the destination server
   * to answer. On 28 November 2026 wealthandinvestment.standardbank.com took
   * 60 seconds to return a 504, so the tab opened at once and sat blank, and
   * the old bare `waitForEvent('page', 45s)` timed out with "waiting for
   * event 'page'". That reads as "the click did nothing" — a dead link, or a
   * click swallowed before hydration — when the link and the click were
   * both fine and the Wealth site was down.
   *
   * So the destination's requests and responses are watched alongside the
   * wait, and a failure says which it was:
   *   - no request ever left   → the click really did not open anything
   *   - a request, no answer   → the destination is not responding
   *   - an answer of 5xx       → the destination is up but erroring
   * The wait is longer than the 60s a gateway takes to give up, so a 504
   * arrives as a 504 rather than as a timeout.
   */
  private async clickIntoNewTab(segment: string, link: Locator): Promise<Page> {
    const href = (await link.getAttribute('href')) ?? '';
    const destination = new URL(href, this.page.url());
    const isDestination = (url: string) => {
      try {
        const u = new URL(url);
        return u.host === destination.host && u.pathname === destination.pathname;
      } catch {
        return false;
      }
    };

    const context = this.page.context();
    let requested = false;
    let status: number | null = null;
    let failure: string | null = null;
    const onRequest = (r: Request) => { if (isDestination(r.url())) requested = true; };
    const onResponse = (r: Response) => { if (isDestination(r.url())) status = r.status(); };
    const onFailed = (r: Request) => { if (isDestination(r.url())) failure = r.failure()?.errorText ?? 'failed'; };
    context.on('request', onRequest);
    context.on('response', onResponse);
    context.on('requestfailed', onFailed);

    try {
      const [popup] = await Promise.all([
        context.waitForEvent('page', { timeout: 75_000 }),
        link.click(),
      ]);
      if (status !== null && status >= 500) {
        throw new Error(
          `"${segment}" opened ${destination.href} in a new tab, and that server answered `
            + `HTTP ${status}. The link and the click are fine — the destination site is down.`,
        );
      }
      return popup;
    } catch (error) {
      if (!(error instanceof Error) || !/Timeout/i.test(error.message)) throw error;
      const why = !requested
        ? 'no request for it ever left the browser — the click did not open a tab'
        : failure
          ? `the request failed (${failure}) — the destination is unreachable`
          : 'the tab opened and requested it, but the server never answered within 75s '
            + '— the destination site is down, not the link';
      throw new Error(`"${segment}" → ${destination.href}: ${why}.`);
    } finally {
      context.off('request', onRequest);
      context.off('response', onResponse);
      context.off('requestfailed', onFailed);
    }
  }

  /**
   * Step 1 — choose a same-tab client segment (Personal, Business). The site
   * opens on Personal by default, but the customer's real action is to pick
   * their segment, so we click it and assert the tab reports itself active.
   * That also catches the regression where the tab renders but no longer
   * routes.
   */
  async selectSegment(segment: string): Promise<void> {
    await this.openSegment(segment);
    // Deliberately toHaveURL and not waitForURL. waitForURL waits on the
    // navigation lifecycle, so it blocks until the page finishes loading —
    // and this page pulls in enough third-party tracking (Adobe demdex, an
    // invisible reCAPTCHA, DoubleClick) that the load never settles on a CI
    // runner. The trace showed the URL was already correct while the wait
    // still timed out at 45s. toHaveURL polls page.url(), which is what we
    // actually mean by "we are on the Personal section".
    await expect(this.page).toHaveURL(site.segmentUrlPattern, { timeout: 30_000 });
    await expect(
      this.page.locator('.header__top-bar-nav-item--active').filter({ hasText: segment }),
    ).toBeVisible({ timeout: 20_000 });
  }

  /** Step 2 — open Products and Services from the segment's section nav. */
  async openProductsAndServices(): Promise<void> {
    await this.productsAndServicesLink.click();
    await this.checkpointReached('02a-products-nav-clicked');
  }
}
