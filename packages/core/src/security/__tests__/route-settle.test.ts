import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { abortUnlessSettled } from '../route-settle.js';

test('refusing a route that was already answered does not throw', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let raw = '';
    await page.route('**/*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>ok</h1>' });
      await route.abort('failed').catch((err: Error) => {
        raw = err.message;
      });
      await abortUnlessSettled(route, 'failed');
    });
    await page.goto('http://qulib.invalid/');
    assert.equal(await page.locator('h1').textContent(), 'ok');
    assert.match(raw, /Route is already handled/);
  } finally {
    await browser.close();
  }
});

test('an open route is refused, and any other failure is still reported', async () => {
  const codes: string[] = [];
  await abortUnlessSettled({ abort: async (code) => void codes.push(String(code)) }, 'accessdenied');
  assert.deepEqual(codes, ['accessdenied']);
  await assert.rejects(
    abortUnlessSettled({ abort: async () => Promise.reject(new Error('Protocol error')) }, 'failed'),
    /Protocol error/
  );
});
