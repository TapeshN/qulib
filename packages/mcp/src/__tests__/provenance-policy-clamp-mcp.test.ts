/**
 * qulib_score_provenance: an MCP caller may only make the WSR ship gate stricter.
 * A wsrShipThreshold below the host default (0.6) is clamped up, with a warning in the response.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachEvidenceReceipt } from '@qulib/core';
import type { EvidenceItem } from '@qulib/core';
import { handleScoreProvenance } from '../index.js';

function parse(res: { content: [{ type: 'text'; text: string }] }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

test('a caller threshold below the host default cannot loosen the provenance ship gate', async () => {
  const now = new Date().toISOString();
  const subject = { kind: 'release' as const, ref: 'v1.0.0' };
  // One receipted qulib-executed item (witnessed) + one unreceipted claim → WSR 0.5.
  const witnessed = attachEvidenceReceipt(
    {
      source: 'live-app-quality',
      score: 95,
      weight: 0.5,
      applicability: 'applicable',
      blocking: false,
      evidence: ['crawl ok'],
      recommendations: [],
      collectedAt: now,
      collector: { tool: 'qulib.analyze', inputRef: 'run-1' },
    } as EvidenceItem,
    { ...subject, tenantId: 'default' }
  );
  const claimed = {
    source: 'deploy-metadata' as const,
    score: 95,
    weight: 0.5,
    evidence: ['deployed'],
    collectedAt: now,
    collector: { tool: 'human-claim' },
  };
  const out = parse(
    await handleScoreProvenance({
      evidence: [witnessed, claimed],
      subject,
      policy: { wsrShipThreshold: 0.4 },
    })
  );
  const prov = out.provenance as { shipGate: string; wsr: number | null };
  assert.equal(prov.wsr, 0.5, 'fixture yields WSR 0.5');
  assert.equal(prov.shipGate, 'no-ship', 'caller 0.4 is clamped to the 0.6 host default');
  const warnings = out.policyWarnings as string[] | undefined;
  assert.ok(Array.isArray(warnings) && warnings.length === 1, 'clamp is reported in the response');
  assert.match(warnings![0]!, /wsrShipThreshold/);
});

test('a stricter caller threshold is honoured with no warning', async () => {
  const now = new Date().toISOString();
  const out = parse(
    await handleScoreProvenance({
      evidence: [
        {
          source: 'ci-results',
          score: 95,
          weight: 1,
          evidence: ['ok'],
          collectedAt: now,
          collector: { tool: 'human-claim' },
        },
      ],
      subject: { kind: 'release', ref: 'v1.0.0' },
      policy: { wsrShipThreshold: 0.95 },
    })
  );
  assert.equal(out.policyWarnings, undefined);
});

test('widened freshness windows cannot make stale receipted evidence ship', async () => {
  const DAY = 24 * 60 * 60;
  const subject = { kind: 'release' as const, ref: 'v1.0.0' };
  const threeDaysAgo = new Date(Date.now() - 3 * DAY * 1000).toISOString();
  const witnessed = attachEvidenceReceipt(
    {
      source: 'live-app-quality',
      score: 95,
      weight: 1,
      applicability: 'applicable',
      blocking: false,
      evidence: ['crawl ok'],
      recommendations: [],
      collectedAt: threeDaysAgo,
      collector: { tool: 'qulib.analyze', inputRef: 'run-old' },
    } as EvidenceItem,
    { ...subject, tenantId: 'default' }
  );
  const out = parse(
    await handleScoreProvenance({
      evidence: [witnessed],
      subject,
      policy: { staleAfterSeconds: 7 * DAY, freshThresholdSeconds: 6 * DAY },
    })
  );
  const prov = out.provenance as { shipGate: string };
  assert.equal(prov.shipGate, 'no-ship', '3-day-old evidence is stale under the 24h host default');
  const warnings = out.policyWarnings as string[] | undefined;
  assert.ok(Array.isArray(warnings) && warnings.length === 2, JSON.stringify(warnings));
});
