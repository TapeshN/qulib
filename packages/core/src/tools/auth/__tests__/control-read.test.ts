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

test('a control that is present but slow is read again, never dropped', async () => {
  const timeouts: Array<number | undefined> = [];
  const slow = {
    count: async () => 1,
    textContent: async (options?: { timeout?: number }) => {
      timeouts.push(options?.timeout);
      if (options?.timeout) throw new Error('Timeout 500ms exceeded.');
      return ' Sign in with SSO ';
    },
  };
  assert.equal(await readControlLabel(slow), 'Sign in with SSO');
  assert.deepEqual(timeouts, [500, undefined]);
});

test('a read that fails while the control is present still ends the scan', async () => {
  const broken = {
    count: async () => 1,
    textContent: async () => {
      throw new Error('Target page, context or browser has been closed');
    },
  };
  await assert.rejects(readControlLabel(broken), /has been closed/);
});
