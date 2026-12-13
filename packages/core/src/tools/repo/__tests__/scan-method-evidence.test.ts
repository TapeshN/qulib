/**
 * scanRepo records HTTP method evidence from test sources (supertest/axios/request
 * `.post('/x')`, `fetch('/x', { method })`, `cy.request('POST', '/x')`, `cy.request({ method, url })`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanRepo } from '../scan.js';

test('scanRepo: test files carry method evidence for the requests they make', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'qulib-method-evidence-'));
  try {
    mkdirSync(join(repo, 'tests'), { recursive: true });
    writeFileSync(
      join(repo, 'tests/orders.test.ts'),
      [
        "import request from 'supertest';",
        "test('create', async () => { await request(app).post('/api/orders').send({}); });",
        "test('remove', async () => { await fetch('/api/orders/1', { method: 'DELETE' }); });",
        "test('replace', () => { cy.request('PUT', '/api/carts/9'); });",
        "test('patch', () => { cy.request({ method: 'PATCH', url: '/api/users/3' }); });",
        "test('read', async () => { await request(app).get('/api/health'); });",
      ].join('\n')
    );
    writeFileSync(join(repo, 'tests/plain.test.ts'), "test('x', () => { visit('/about'); });\n");
    const res = await scanRepo(repo);
    const orders = res.testFiles.find((t) => t.file === 'tests/orders.test.ts');
    assert.ok(orders, 'orders test file scanned');
    const ev = (orders!.methodEvidence ?? []).map((e) => `${e.method} ${e.path}`).sort();
    assert.deepEqual(ev, [
      'DELETE /api/orders/1',
      'GET /api/health',
      'PATCH /api/users/3',
      'POST /api/orders',
      'PUT /api/carts/9',
    ]);
    const plain = res.testFiles.find((t) => t.file === 'tests/plain.test.ts');
    assert.equal(plain?.methodEvidence, undefined, 'no method evidence → field omitted (old shape)');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
