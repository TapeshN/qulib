import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCloudMetadataIpOrHost,
  resolveAndValidateBrowserTarget,
  type DnsLookupFn,
} from '../security/network-policy.js';

// Review of #197, item 3: an IPv6 address that embeds an IPv4 cloud metadata address must be
// treated as that metadata address, and so stay blocked even when private targets are allowed.
const NAT64 = [
  '64:ff9b::a9fe:a9fe', // 169.254.169.254
  '64:ff9b::169.254.169.254',
  '[64:ff9b::a9fe:a9fe]',
  '64:ff9b:0:0:0:0:a9fe:aa02', // 169.254.170.2 (ECS task metadata)
  '64:ff9b::a83f:8110', // 168.63.129.16 (Azure)
  '64:ff9b::6464:64c8', // 100.100.100.200 (Alibaba)
];
const SIX_TO_FOUR = [
  '2002:a9fe:a9fe::', // 169.254.169.254
  '2002:a9fe:a9fe::1',
  '2002:a9fe:a9fe:ffff:ffff:ffff:ffff:ffff',
  '[2002:a9fe:aa02::]', // 169.254.170.2
  '2002:a83f:8110::', // 168.63.129.16
];
// Sibling form: IPv4-compatible (::/96, deprecated) — the mapped form ::ffff: was already covered.
const COMPATIBLE = ['::a9fe:a9fe', '::169.254.169.254'];

describe('Review of #197 — cloud metadata embedded in NAT64 and 6to4 addresses', () => {
  for (const ip of [...NAT64, ...SIX_TO_FOUR, ...COMPATIBLE]) {
    it(`isCloudMetadataIpOrHost(${ip}) is true`, () => {
      assert.equal(isCloudMetadataIpOrHost(ip), true);
    });
  }

  for (const ip of ['64:ff9b::808:808', '64:ff9b::8.8.8.8', '2002:808:808::', '2002:a9fe:a9ff::', '2001:db8::a9fe:a9fe']) {
    it(`control: ${ip} does not embed a metadata address`, () => {
      assert.equal(isCloudMetadataIpOrHost(ip), false);
    });
  }

  it('a NAT64 metadata literal is refused with private targets allowed', async () => {
    await assert.rejects(
      () => resolveAndValidateBrowserTarget('http://[64:ff9b::a9fe:a9fe]/latest/meta-data/', { allowPrivateTargets: true }),
      /cloud metadata/i
    );
  });

  it('a 6to4 metadata literal is refused with private targets allowed', async () => {
    await assert.rejects(
      () => resolveAndValidateBrowserTarget('http://[2002:a9fe:a9fe::]/latest/meta-data/', { allowPrivateTargets: true }),
      /cloud metadata/i
    );
  });

  for (const address of ['64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::']) {
    it(`a hostname resolving to ${address} is refused with private targets allowed`, async () => {
      const lookupFn: DnsLookupFn = async () => [{ address, family: 6 }];
      await assert.rejects(
        () =>
          resolveAndValidateBrowserTarget('http://app.example.test/', {
            allowPrivateTargets: true,
            pinResolvedDns: true,
            lookupFn,
          }),
        /cloud metadata/i
      );
    });
  }

  it('control: a NAT64 address embedding a public IPv4 is not refused as metadata with private targets allowed', async () => {
    const v = await resolveAndValidateBrowserTarget('http://[64:ff9b::808:808]/', { allowPrivateTargets: true });
    assert.equal(v.parsed.hostname, '[64:ff9b::808:808]');
  });
});
