import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { readControlLabel, readControlTraits } from '../control-read.js';

test('a control the page removes mid-scan is skipped quickly instead of ending the scan', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<button> Menu </button><button tabindex="-1" aria-label="Go">Sign in with SSO</button>');
    const buttons = page.locator('button, [role="button"]');
    assert.equal(await buttons.count(), 2);
    assert.equal(await readControlLabel(buttons.nth(0)), 'Menu');
    assert.deepEqual(await readControlTraits(buttons.nth(1)), { role: null, tag: 'button', tabIndex: '-1', aria: 'Go' });

    await page.evaluate(() => document.querySelectorAll('button')[1]?.remove());
    const started = Date.now();
    assert.equal(await readControlLabel(buttons.nth(1)), '');
    assert.equal(await readControlTraits(buttons.nth(1)), null);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    await browser.close();
  }
});
