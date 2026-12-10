import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEvidence,
  overallOf,
  parseMeta,
  parseSteps,
} from '../evidence.mjs';
import { judgeAuditReport } from '../audit-judge.mjs';

describe('tools/ci evidence & audit-judge contracts', () => {
  it('buildEvidence produces the exact schema fields required by merge_grant.py', () => {
    const meta = parseMeta(
      [
        'repo\tTapeshN/qulib',
        'head\t748d84b634074e2e4c187d5b6c1267f2ea2b7bf6',
        'branch\tqulib/frontier-0.15',
        'clean_tree\ttrue',
        'dirty_files\t',
        'tree_clean_after\ttrue',
        'node\tv24.18.1',
        'npm\t11.0.0',
        'profile\tfull',
        'mode\tlocal',
        'base\torigin/main',
        'host\tmac-studio',
        'runner_kind\tlocal-workstation',
        'runner_os\tDarwin',
        'runner_arch\tarm64',
        'started\t2026-12-10T08:00:00Z',
        'runner_version\t1.0.0',
      ].join('\n')
    );
    const steps = parseSteps(
      [
        '00-preflight\tPASS\t1\tnode ok',
        '10-build-typecheck\tPASS\t4\ttsc ok',
      ].join('\n')
    );
    const ev = buildEvidence({
      meta,
      steps,
      headAfter: '748d84b634074e2e4c187d5b6c1267f2ea2b7bf6',
      finished: '2026-12-10T08:01:00Z',
    });

    assert.equal(ev.repo, 'TapeshN/qulib');
    assert.equal(ev.head, '748d84b634074e2e4c187d5b6c1267f2ea2b7bf6');
    assert.equal(ev.head_after, ev.head);
    assert.equal(ev.clean_tree, true);
    assert.deepEqual(ev.dirty_files, []);
    assert.equal(ev.tree_clean_after, true);
    assert.equal(ev.profile, 'full');
    assert.equal(ev.overall, 'PASS');
    assert.equal(typeof ev.runner.kind, 'string');
    assert.equal(typeof ev.runner.host, 'string');
    assert.equal(typeof ev.node, 'string');
  });

  it('overallOf fails closed on empty steps, unknown status, or any FAIL step', () => {
    assert.equal(overallOf([]), 'FAIL');
    assert.equal(overallOf([{ name: 'a', status: 'BOGUS', seconds: 1, summary: '' }]), 'FAIL');
    assert.equal(
      overallOf([
        { name: 'a', status: 'PASS', seconds: 1, summary: '' },
        { name: 'b', status: 'FAIL', seconds: 2, summary: '' },
      ]),
      'FAIL'
    );
  });

  it('judgeAuditReport passes clean reports and fails on moderate/high/critical advisories', () => {
    assert.equal(judgeAuditReport({ vulnerabilities: {} }).ok, true);
    const bad = judgeAuditReport({
      vulnerabilities: {
        foo: {
          via: [
            {
              name: 'foo',
              severity: 'high',
              title: 'Sample RCE',
              url: 'https://github.com/advisories/GHSA-1234-5678-9abc',
            },
          ],
        },
      },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.failing.length, 1);
    assert.equal(bad.failing[0].id, 'GHSA-1234-5678-9abc');
  });
});
