/**
 * Live viewport inspection must not materialize a page-declared canvas bitmap in full: only the
 * sparse sample points are read, within a fixed per-call pixel budget.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from '../../explorers/browser.js';
import { inspectViewportRenderIntegrity } from '../viewport-render-oracle.js';

const MAX_PIXELS_PER_READ = 4096;

const RECORD_READS = `
  window.__qulibReads = [];
  const orig = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (sx, sy, sw, sh, ...rest) {
    window.__qulibReads.push(Math.abs(sw * sh));
    return orig.call(this, sx, sy, sw, sh, ...rest);
  };
`;

async function withPage(html: string, fn: (page: import('@playwright/test').Page) => Promise<void>) {
  const browser = await launchBrowser({});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent(html);
    await page.evaluate(RECORD_READS);
    await fn(page);
  } finally {
    await browser.close();
  }
}

describe('viewport render oracle canvas read budget', () => {
  it('reads an oversized canvas through bounded sample reads only', async () => {
    await withPage(
      `<canvas id="big" class="pdf-page" width="12000" height="12000"></canvas>
       <script>const c=document.getElementById('big').getContext('2d');c.fillStyle='#fff';c.fillRect(0,0,12000,12000);</script>`,
      async (page) => {
        const res = await inspectViewportRenderIntegrity(page);
        const reads = (await page.evaluate('window.__qulibReads')) as number[];
        assert.ok(reads.length > 0, 'canvas was sampled');
        const maxRead = Math.max(...reads);
        const total = reads.reduce((a, b) => a + b, 0);
        assert.ok(maxRead <= MAX_PIXELS_PER_READ, `largest single read was ${maxRead} pixels`);
        assert.ok(total <= 64 * MAX_PIXELS_PER_READ, `total pixels read was ${total}`);
        assert.equal(res.blankBaseDetected, true, 'an all-white base canvas is still judged blank');
      }
    );
  });

  it('keeps blank-base and overlay judgments for normal canvases', async () => {
    await withPage(
      `<canvas id="base" class="pdf-page" width="600" height="800"></canvas>
       <canvas id="ink" class="annotation-overlay" width="600" height="800"></canvas>
       <script>
         const b=document.getElementById('base').getContext('2d');b.fillStyle='#fff';b.fillRect(0,0,600,800);
         const o=document.getElementById('ink').getContext('2d');o.fillStyle='#c00';o.fillRect(0,0,600,400);
       </script>`,
      async (page) => {
        const res = await inspectViewportRenderIntegrity(page);
        assert.equal(res.blankBaseDetected, true);
        assert.equal(res.overlayOnBlankBaseDetected, true);
      }
    );
    await withPage(
      `<canvas id="base" class="pdf-page" width="600" height="800"></canvas>
       <script>
         const b=document.getElementById('base').getContext('2d');
         for (let y=0;y<800;y+=20){for(let x=0;x<600;x+=20){b.fillStyle=((x+y)/20)%2?'#123':'#eee';b.fillRect(x,y,20,20);}}
       </script>`,
      async (page) => {
        const res = await inspectViewportRenderIntegrity(page);
        assert.equal(res.blankBaseDetected, false);
      }
    );
  });
});
