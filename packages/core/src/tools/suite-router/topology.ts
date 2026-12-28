import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import {
  QulibProductManifestSchema,
  type CanonicalStanza,
  type QulibProductManifest,
  type SpecLayer,
} from '../../schemas/product-manifest.schema.js';
import type { ApiSurface } from '../repo/api-surface.js';
import { layerToDirectory, slugifyIdentifier } from './gherkin-utils.js';
import type { DetectedUiArchetype } from './ui-archetypes.js';

export interface ArchitectTopologyInput {
  manifest: QulibProductManifest;
  repoScan?: RepoAnalysis;
  apiSurface?: ApiSurface;
  crawledArchetypes?: readonly DetectedUiArchetype[];
}

export interface PlannedFeatureFile {
  layer: SpecLayer;
  directory: string;
  path: string;
  domain: string;
  rationale: string;
  starterScenarioTitles: string[];
  starterWhenStep: string;
  starterThenStep: string;
}

/**
 * Generates complete, falsifiable Principal-QE `When` and `Then` Gherkin clauses
 * for every `SpecLayer`, adapted to `manifest.product.domainScope.writingRegister`
 * (`business_domain` | `technical_contract` | `hybrid`) and never emitting
 * noun-phrase fragments without a verb/assertion.
 */
export function buildStarterStepsForLayer(
  layer: SpecLayer,
  domain: string,
  manifest: QulibProductManifest
): { whenStep: string; thenStep: string } {
  const p95 = manifest.standards.be.defaultP95BudgetMs;
  const register = manifest.product.domainScope?.writingRegister ?? 'hybrid';

  if (register === 'business_domain') {
    switch (layer) {
      case 'fe':
        return {
          whenStep: `the customer completes the primary "${domain}" workflow in the workspace`,
          thenStep: `the expected "${domain}" outcome is displayed with visible content and zero error messages`,
        };
      case 'be':
      case 'api':
        return {
          whenStep: `the "${domain}" service processes valid and invalid business requests`,
          thenStep: `valid business actions succeed promptly and invalid requests are rejected clearly`,
        };
      case 'middleware':
        return {
          whenStep: `a signed-out visitor and a restricted workspace member attempt protected "${domain}" actions`,
          thenStep: `signed-out visitors are prompted to sign in and restricted members are denied access`,
        };
      case 'etl':
        return {
          whenStep: `uploaded "${domain}" files pass through automated format conversion`,
          thenStep: `every converted file opens as a readable, non-blank document matching the source upload`,
        };
      case 'webhooks':
        return {
          whenStep: `verified, unverified, and duplicate "${domain}" partner notifications arrive`,
          thenStep: `unverified notifications are ignored and duplicate deliveries never create duplicate records`,
        };
      case 'jobs':
        return {
          whenStep: `scheduled "${domain}" background processing finishes across transient retries`,
          thenStep: `every queued business task completes once without duplicating customer notifications or records`,
        };
      case 'mobile':
        return {
          whenStep: `the member completes the primary "${domain}" journey on a mobile device`,
          thenStep: `every action remains reachable and legible without clipped or hidden controls`,
        };
      case 'db':
        return {
          whenStep: `workspace members view and update "${domain}" records across separate accounts`,
          thenStep: `each account sees only its own data and required record relationships remain intact`,
        };
      case 'integrations':
        return {
          whenStep: `the external "${domain}" partner service succeeds, slows down, or temporarily fails`,
          thenStep: `successful updates sync cleanly and temporary partner outages recover without data loss`,
        };
    }
  }

  if (register === 'technical_contract') {
    switch (layer) {
      case 'fe':
        return {
          whenStep: `the authenticated client executes the "${domain}" UI state transition and awaits intercepted API aliases`,
          thenStep: `DOM assertions and non-blank viewport pixel checks pass with 0 console errors and 0 HTTP 5xx responses`,
        };
      case 'be':
      case 'api':
        return {
          whenStep: `the typed API client issues valid and schema-invalid requests against "${domain}" endpoints`,
          thenStep: `valid requests match JSON Schema with p95 <= ${p95}ms and invalid payloads return HTTP 400 or 422`,
        };
      case 'middleware':
        return {
          whenStep: `unauthenticated and cross-role bearer/session requests hit protected "${domain}" routes`,
          thenStep: `unauthenticated requests return HTTP 401/302 and unauthorized roles return HTTP 403 Forbidden`,
        };
      case 'etl':
        return {
          whenStep: `binary fixtures execute through the "${domain}" async conversion pipeline`,
          thenStep: `emitted derivatives pass magic-byte header validation, non-zero byte length, and non-blank raster variance`,
        };
      case 'webhooks':
        return {
          whenStep: `HMAC-invalid, valid, and replayed "${domain}" webhook payloads post to the ingress handler`,
          thenStep: `invalid signatures return HTTP 401 and replayed event IDs return 200 idempotently with 0 duplicate writes`,
        };
      case 'jobs':
        return {
          whenStep: `the "${domain}" worker consumes queued jobs under simulated transient failure and retry`,
          thenStep: `jobs converge to terminal completed state with idempotency keys preventing duplicate side effects`,
        };
      case 'mobile':
        return {
          whenStep: `the mobile viewport (390x844) executes the "${domain}" flow`,
          thenStep: `layout geometry assertions report 0 horizontal overflow, 0 clipped controls, and 0 5xx responses`,
        };
      case 'db':
        return {
          whenStep: `parameterized queries and RLS-scoped transactions run against "${domain}" tables`,
          thenStep: `foreign-key/unique constraints hold and cross-tenant SELECT/UPDATE queries return 0 unauthorized rows`,
        };
      case 'integrations':
        return {
          whenStep: `intercepted "${domain}" upstream endpoints return HTTP 200, HTTP 503, and timeout faults`,
          thenStep: `200 responses persist idempotently and 503/timeout faults trigger bounded retries without state corruption`,
        };
    }
  }

  // Default: 'hybrid' (balanced Principal-QE user intent + falsifiable contract assertions)
  switch (layer) {
    case 'fe':
      return {
        whenStep: `the persona completes the primary "${domain}" user workflow`,
        thenStep: `the "${domain}" view renders non-blank content with zero console errors or HTTP 5xx responses`,
      };
    case 'be':
    case 'api':
      return {
        whenStep: `the API client sends valid and malformed requests to the "${domain}" endpoints`,
        thenStep: `valid requests return schema-conformant JSON within ${p95}ms and malformed payloads are rejected with 4xx`,
      };
    case 'middleware':
      return {
        whenStep: `an unauthenticated client and a non-admin persona request protected "${domain}" routes`,
        thenStep: `unauthenticated requests receive 401 or redirect to sign-in and unauthorized roles are denied with 403`,
      };
    case 'etl':
      return {
        whenStep: `multi-format input fixtures are processed by the "${domain}" conversion worker`,
        thenStep: `every completed derivative passes magic-byte, non-empty byte-size, and non-blank page verification`,
      };
    case 'webhooks':
      return {
        whenStep: `unsigned, valid, and duplicate "${domain}" webhook deliveries are sent to the receiver`,
        thenStep: `invalid signatures are rejected with 401 and duplicate valid deliveries are handled idempotently`,
      };
    case 'jobs':
      return {
        whenStep: `the "${domain}" background job processes queued items across transient retries`,
        thenStep: `every item reaches terminal completion exactly once with zero duplicate side effects`,
      };
    case 'mobile':
      return {
        whenStep: `the persona completes the primary "${domain}" workflow on mobile viewports`,
        thenStep: `all controls remain interactive without horizontal overflow or clipped content`,
      };
    case 'db':
      return {
        whenStep: `scoped and cross-tenant queries execute against "${domain}" persistence tables`,
        thenStep: `relational constraints are enforced and cross-tenant rows remain strictly isolated`,
      };
    case 'integrations':
      return {
        whenStep: `the "${domain}" external integration responds with 200, 503, and timeout faults`,
        thenStep: `valid payloads persist cleanly and upstream faults degrade gracefully without corrupting state`,
      };
  }
}

function buildStarterPersonaTable(manifest: QulibProductManifest): string[] {
  // 1. Prefer staging/preview per-environment personas first, then production/custom
  const tierOrder: Record<string, number> = {
    staging: 0,
    preview: 1,
    custom: 2,
    production: 3,
  };
  const orderedEnvs = [...manifest.environments].sort(
    (a, b) => (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9)
  );

  const seenIds = new Set<string>();
  const rows: string[] = [];
  for (const env of orderedEnvs) {
    for (const persona of env.personas ?? []) {
      const key = persona.id.trim().toLowerCase();
      if (!key || seenIds.has(key)) continue;
      seenIds.add(key);
      rows.push(`| ${persona.id} | ${persona.role} |`);
    }
  }

  // 2. Fall back to declared non-anonymous manifest.roles when environment personas are not configured
  if (rows.length === 0 && (manifest.roles?.length ?? 0) > 0) {
    for (const role of manifest.roles) {
      if (role.privilege === 'anonymous') continue;
      const key = role.id.trim().toLowerCase();
      if (!key || seenIds.has(key)) continue;
      seenIds.add(key);
      rows.push(`| ${role.id}-1 | ${role.name} |`);
    }
  }

  if (rows.length > 0) {
    return ['| user_id | role |', ...rows];
  }

  return [
    '| user_id | role |',
    '| qa-admin-1 | admin |',
    '| qa-member-1 | member |',
    '| qa-viewer-1 | viewer |',
  ];
}

export function extractDistinctNonAnonymousRoles(
  manifest: QulibProductManifest
): Array<{ id: string; label: string; privilegeRank: number }> {
  const rankMap: Record<string, number> = {
    admin: 4,
    elevated: 3,
    standard: 2,
    external: 1,
    anonymous: 0,
  };
  const out: Array<{ id: string; label: string; privilegeRank: number }> = [];
  const seen = new Set<string>();

  for (const role of manifest.roles ?? []) {
    if (role.privilege === 'anonymous') continue;
    const key = role.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: role.id, label: role.name, privilegeRank: rankMap[role.privilege] ?? 2 });
  }

  if (out.length < 2) {
    for (const env of manifest.environments) {
      for (const p of env.personas ?? []) {
        const key = p.role.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const inferredRank = /admin|owner/i.test(p.role)
          ? 4
          : /lead|host|manager|reviewer/i.test(p.role)
          ? 3
          : /guest|viewer|external/i.test(p.role)
          ? 1
          : 2;
        out.push({ id: p.id, label: p.role, privilegeRank: inferredRank });
      }
    }
  }

  return out.sort((a, b) => b.privilegeRank - a.privilegeRank);
}

export interface SuiteTopologyArchitecture {
  productName: string;
  activeLayers: SpecLayer[];
  directories: string[];
  featurePlan: PlannedFeatureFile[];
  canonicalStarterStanzas: CanonicalStanza[];
  starterPersonaTable: string[];
  rationale: string[];
}

function extractRouteDomain(routePath: string): string {
  const cleaned = routePath.replace(/^\/+|\/+$/g, '');
  if (!cleaned) return 'home';
  const first = cleaned.split('/')[0] ?? 'home';
  if (first === 'api' || first === 'v1' || first === 'v2') {
    const second = cleaned.split('/')[1];
    return slugifyIdentifier(second ?? 'core', 'core');
  }
  return slugifyIdentifier(first.replace(/^[\[:]|[\]]$/g, ''), 'workspace');
}

function buildStarterStanzas(
  activeLayers: readonly SpecLayer[],
  manifest: QulibProductManifest
): CanonicalStanza[] {
  const stanzas: CanonicalStanza[] = [
    ...manifest.standards.spec.canonicalStanzas,
    {
      keyword: 'Given',
      pattern: 'the following active workspace personas:',
      requiresDataTable: true,
      dataTableColumns: ['user_id', 'role'],
    },
    {
      keyword: 'Given',
      pattern: 'an authenticated "<role>" opens the "<surface>" view',
    },
  ];

  if (activeLayers.includes('fe')) {
    stanzas.push(
      {
        keyword: 'When',
        pattern: 'the user submits the "<form_name>" form with:',
        requiresDataTable: true,
        dataTableColumns: ['field', 'value'],
      },
      {
        keyword: 'Then',
        pattern: 'the viewport displays non-blank rendered content for "<subject>"',
      }
    );
  }

  if (activeLayers.includes('be') || activeLayers.includes('api')) {
    stanzas.push(
      {
        keyword: 'When',
        pattern: 'the API client calls "<method>" on "<endpoint>" with payload template "<fixture>"',
      },
      {
        keyword: 'Then',
        pattern: 'the API responds with status <status_code> matching schema "<schema_name>"',
      }
    );
  }

  if (activeLayers.includes('middleware')) {
    stanzas.push({
      keyword: 'Then',
      pattern: 'unauthenticated or unauthorized requests to "<resource>" are rejected with status <status_code>',
    });
  }

  if (activeLayers.includes('etl')) {
    stanzas.push({
      keyword: 'Then',
      pattern: 'the conversion pipeline persists a valid non-blank derivative for "<source_format>"',
    });
  }

  // Deduplicate by keyword + pattern
  const seen = new Set<string>();
  const deduped: CanonicalStanza[] = [];
  for (const s of stanzas) {
    const key = `${s.keyword}:${s.pattern.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(s);
    if (deduped.length >= 64) break;
  }
  return deduped;
}

/**
 * Deterministically designs the exact QA suite directory & feature-file hierarchy
 * (`FE/<domain>/*.feature`, `BE/<domain>/*.feature`, `MIDDLEWARE/<concern>/*.feature`,
 * `ETL/<pipeline>/*.feature`, `WEBHOOKS/<provider>/*.feature`, `MOBILE/...`, `DB/...`)
 * emitting ONLY directories and layers the product actually needs.
 */
export function architectProductSuiteTopology(
  input: ArchitectTopologyInput
): SuiteTopologyArchitecture {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const archetypes = input.crawledArchetypes ?? [];
  const activeLayerSet = new Set<SpecLayer>();
  const rationale: string[] = [];

  // 1. Determine ONLY layers evidenced by manifest surfaces, standards, repo, API, or archetypes
  if (
    manifest.product.surfaces.includes('web') ||
    manifest.standards.spec.layers.includes('fe') ||
    (input.repoScan?.routes.length ?? 0) > 0
  ) {
    activeLayerSet.add('fe');
    rationale.push('FE layer active: web product surface or UI routes detected.');
  }

  const hasApiEndpoints = (input.apiSurface?.endpoints.length ?? 0) > 0;
  if (
    manifest.product.surfaces.includes('api') ||
    manifest.product.frameworks.backend.length > 0 ||
    manifest.standards.spec.layers.includes('be') ||
    manifest.standards.spec.layers.includes('api') ||
    hasApiEndpoints ||
    archetypes.some((a) => a.recommendedScenarios.some((s) => s.layer === 'be' || s.layer === 'api'))
  ) {
    activeLayerSet.add('be');
    rationale.push('BE layer active: backend/API surface or companion API contracts detected.');
  }

  const distinctNonAnonRoles = extractDistinctNonAnonymousRoles(manifest);

  const hasProtectedAuth =
    Boolean(manifest.infra.authProvider) ||
    distinctNonAnonRoles.length >= 2 ||
    manifest.environments.some((e) => e.access !== 'public' || (e.authStrategy && e.authStrategy !== 'none')) ||
    manifest.standards.spec.layers.includes('middleware');
  if (hasProtectedAuth) {
    activeLayerSet.add('middleware');
    rationale.push('MIDDLEWARE layer active: authenticated/protected boundary or multi-role RBAC enforcement detected.');
  }

  const hasEtl =
    manifest.standards.spec.layers.includes('etl') ||
    archetypes.some((a) => a.archetype === 'file_upload_and_conversion_etl');
  if (hasEtl) {
    activeLayerSet.add('etl');
    rationale.push('ETL layer active: document conversion or data pipeline requirements detected.');
  }

  const hasWebhooks =
    manifest.standards.spec.layers.includes('webhooks') ||
    (input.apiSurface?.endpoints.some((e) => /webhook/i.test(e.path)) ?? false);
  if (hasWebhooks) {
    activeLayerSet.add('webhooks');
    rationale.push('WEBHOOKS layer active: webhook endpoints or layer declared.');
  }

  if (manifest.standards.spec.layers.includes('jobs')) {
    activeLayerSet.add('jobs');
    rationale.push('JOBS layer active: background jobs layer declared.');
  }

  if (
    manifest.product.surfaces.includes('mobile') ||
    manifest.standards.spec.layers.includes('mobile')
  ) {
    activeLayerSet.add('mobile');
    rationale.push('MOBILE layer active: mobile surface declared.');
  }

  if (manifest.standards.spec.layers.includes('db')) {
    activeLayerSet.add('db');
    rationale.push('DB layer active: database invariant layer declared.');
  }

  if (manifest.standards.spec.layers.includes('integrations')) {
    activeLayerSet.add('integrations');
    rationale.push('INTEGRATIONS layer active: external integration boundary declared.');
  }

  if (activeLayerSet.size === 0) {
    activeLayerSet.add('fe');
  }

  const activeLayers = [...activeLayerSet];
  const featurePlan: PlannedFeatureFile[] = [];
  const plannedPathSet = new Set<string>();

  const addFeature = (
    item: Omit<PlannedFeatureFile, 'starterWhenStep' | 'starterThenStep'> &
      Partial<Pick<PlannedFeatureFile, 'starterWhenStep' | 'starterThenStep'>>
  ): void => {
    const defaults = buildStarterStepsForLayer(item.layer, item.domain, manifest);
    const complete: PlannedFeatureFile = {
      ...item,
      starterWhenStep: item.starterWhenStep ?? defaults.whenStep,
      starterThenStep: item.starterThenStep ?? defaults.thenStep,
    };
    if (plannedPathSet.has(complete.path)) {
      const existing = featurePlan.find((f) => f.path === complete.path);
      if (existing) {
        for (const title of complete.starterScenarioTitles) {
          if (!existing.starterScenarioTitles.includes(title)) {
            existing.starterScenarioTitles.push(title);
          }
        }
      }
      return;
    }
    plannedPathSet.add(complete.path);
    featurePlan.push(complete);
  };

  // 2. Plan archetype-driven features first (highest pitfall value)
  for (const arch of archetypes) {
    for (const scen of arch.recommendedScenarios) {
      const effectiveLayer: SpecLayer = scen.layer === 'api' ? 'be' : scen.layer;
      if (!activeLayerSet.has(effectiveLayer) && !activeLayerSet.has(scen.layer)) continue;
      const dir = `${layerToDirectory(effectiveLayer)}/${scen.domain}`;
      addFeature({
        layer: effectiveLayer,
        directory: dir,
        path: `${dir}/${scen.featureFileName}`,
        domain: scen.domain,
        rationale: `Detected UI archetype "${arch.archetype}" on ${arch.matchedPaths.join(', ')}`,
        starterScenarioTitles: [scen.title],
      });
    }
  }

  // 3. Plan FE features from crawled/scanned routes (bounded cleanly)
  if (activeLayerSet.has('fe')) {
    const feDomains = new Set<string>();
    for (const rt of input.repoScan?.routes ?? []) {
      feDomains.add(extractRouteDomain(rt.path));
    }
    if (feDomains.size === 0 && !featurePlan.some((f) => f.layer === 'fe')) {
      feDomains.add('workspace');
    }
    for (const domain of [...feDomains].sort().slice(0, 8)) {
      const dir = `FE/${domain}`;
      addFeature({
        layer: 'fe',
        directory: dir,
        path: `${dir}/${domain}-core-flows.feature`,
        domain,
        rationale: `Frontend user journeys for the "${domain}" surface`,
        starterScenarioTitles: [`Core user flow succeeds cleanly in ${domain}`],
      });
    }
  }

  // 4. Plan BE features from discovered API surface
  if (activeLayerSet.has('be')) {
    const beDomains = new Set<string>();
    for (const ep of input.apiSurface?.endpoints ?? []) {
      beDomains.add(extractRouteDomain(ep.path));
    }
    if (beDomains.size === 0 && !featurePlan.some((f) => f.layer === 'be')) {
      beDomains.add('core');
    }
    for (const domain of [...beDomains].sort().slice(0, 8)) {
      const dir = `BE/${domain}`;
      addFeature({
        layer: 'be',
        directory: dir,
        path: `${dir}/${domain}-api-contract.feature`,
        domain,
        rationale: `Backend API schema, status, and latency contracts for "${domain}"`,
        starterScenarioTitles: [`${domain} API endpoints conform to contract and p95 latency budget`],
      });
    }
  }

  // 5. Plan MIDDLEWARE / ETL / WEBHOOKS / JOBS / MOBILE / DB / INTEGRATIONS only when active
  if (activeLayerSet.has('middleware')) {
    addFeature({
      layer: 'middleware',
      directory: 'MIDDLEWARE/auth',
      path: 'MIDDLEWARE/auth/session-and-rbac.feature',
      domain: 'auth',
      rationale: 'Protected routes, session expiry, CORS, and role-based access control boundaries',
      starterScenarioTitles: [
        'Unauthenticated requests to protected endpoints receive 401/403',
        'Non-admin persona is denied privileged mutations',
      ],
    });
  }

  // 5b. Cross-Role RBAC Matrix whenever >= 2 distinct non-anonymous roles exist
  if (distinctNonAnonRoles.length >= 2) {
    const higherRole = distinctNonAnonRoles[0]!;
    const lowerOrPeerRole = distinctNonAnonRoles[distinctNonAnonRoles.length - 1]!;
    const primaryEntity = manifest.product.domainScope.coreEntities[0] ?? 'workspace resource';
    const rbacLayer: SpecLayer = activeLayerSet.has('middleware') ? 'middleware' : 'be';
    const rbacDir = `${layerToDirectory(rbacLayer)}/auth`;
    addFeature({
      layer: rbacLayer,
      directory: rbacDir,
      path: `${rbacDir}/cross-role-rbac-matrix.feature`,
      domain: 'auth',
      rationale: `Cross-role authorization matrix isolating "${lowerOrPeerRole.label}" from "${higherRole.label}" scoped ${primaryEntity} operations`,
      starterScenarioTitles: [
        `Role "${lowerOrPeerRole.label}" attempting unauthorized access or mutation on "${higherRole.label}" ${primaryEntity} receives 403 Forbidden`,
      ],
      starterWhenStep: `a "${lowerOrPeerRole.label}" persona attempts an unauthorized mutation or cross-scope read on a "${higherRole.label}" ${primaryEntity}`,
      starterThenStep: `the server rejects the unauthorized request with HTTP 403 Forbidden and leaves the "${primaryEntity}" state unchanged`,
    });
  }

  if (activeLayerSet.has('etl') && !featurePlan.some((f) => f.layer === 'etl')) {
    addFeature({
      layer: 'etl',
      directory: 'ETL/pipelines',
      path: 'ETL/pipelines/data-conversion-integrity.feature',
      domain: 'pipelines',
      rationale: 'Async transformation/conversion workers produce valid non-blank outputs',
      starterScenarioTitles: ['Pipeline transforms input fixtures into schema-valid non-empty outputs'],
    });
  }

  if (activeLayerSet.has('webhooks')) {
    addFeature({
      layer: 'webhooks',
      directory: 'WEBHOOKS/inbound',
      path: 'WEBHOOKS/inbound/signature-and-idempotency.feature',
      domain: 'inbound',
      rationale: 'Webhook HMAC signature verification, replay rejection, and idempotent delivery',
      starterScenarioTitles: ['Invalid webhook signature is rejected and duplicate deliveries are idempotent'],
    });
  }

  if (activeLayerSet.has('jobs')) {
    addFeature({
      layer: 'jobs',
      directory: 'JOBS/scheduled',
      path: 'JOBS/scheduled/background-job-reliability.feature',
      domain: 'scheduled',
      rationale: 'Scheduled/queued background workers complete idempotently with retry guards',
      starterScenarioTitles: ['Background job processes work items idempotently without duplicate side effects'],
    });
  }

  if (activeLayerSet.has('mobile')) {
    addFeature({
      layer: 'mobile',
      directory: 'MOBILE/core',
      path: 'MOBILE/core/mobile-critical-journeys.feature',
      domain: 'core',
      rationale: 'Mobile navigation, offline recovery, and responsive viewport journeys',
      starterScenarioTitles: ['Primary mobile user journey completes without layout clipping'],
    });
  }

  if (activeLayerSet.has('db')) {
    addFeature({
      layer: 'db',
      directory: 'DB/integrity',
      path: 'DB/integrity/schema-and-rls-invariants.feature',
      domain: 'integrity',
      rationale: 'Database constraints, row-level isolation, and idempotent migrations',
      starterScenarioTitles: ['Cross-tenant queries are isolated and required relational constraints hold'],
    });
  }

  if (activeLayerSet.has('integrations')) {
    addFeature({
      layer: 'integrations',
      directory: 'INTEGRATIONS/external',
      path: 'INTEGRATIONS/external/provider-contract-resilience.feature',
      domain: 'external',
      rationale: 'Third-party provider mocks, timeouts, and graceful degradation paths',
      starterScenarioTitles: ['External integration timeout degrades gracefully without corrupting state'],
    });
  }

  const directories = [...new Set(featurePlan.map((f) => f.directory))].sort();
  const canonicalStarterStanzas = buildStarterStanzas(activeLayers, manifest);
  const starterPersonaTable = buildStarterPersonaTable(manifest);

  return {
    productName: manifest.product.name,
    activeLayers,
    directories,
    featurePlan,
    canonicalStarterStanzas,
    starterPersonaTable,
    rationale,
  };
}
