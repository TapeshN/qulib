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
 * for every `SpecLayer` (never noun-phrase fragments without a verb/assertion).
 */
export function buildStarterStepsForLayer(
  layer: SpecLayer,
  domain: string,
  manifest: QulibProductManifest
): { whenStep: string; thenStep: string } {
  const p95 = manifest.standards.be.defaultP95BudgetMs;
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
  // Prefer staging/preview personas first, then production/custom, deduplicated by id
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

  const hasProtectedAuth =
    Boolean(manifest.infra.authProvider) ||
    manifest.environments.some((e) => e.access !== 'public' || (e.authStrategy && e.authStrategy !== 'none')) ||
    manifest.standards.spec.layers.includes('middleware');
  if (hasProtectedAuth) {
    activeLayerSet.add('middleware');
    rationale.push('MIDDLEWARE layer active: authenticated/protected boundary or RBAC enforcement detected.');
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
