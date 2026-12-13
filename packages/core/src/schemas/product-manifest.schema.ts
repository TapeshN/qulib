import { z } from 'zod';
import { CredentialFreeHttpUrlSchema } from '../security/url-safety.js';

/**
 * Secret-reference URI schema for `.qulib/qulib.manifest.json`.
 *
 * Manifests are kept in private local workspaces (`.qulib/` or `~/.qulib/`, never
 * committed to public repositories) and shared across local and frontier agents;
 * raw secrets, passwords, API keys, and tokens MUST never appear in them.
 * All credential references use opaque `vault://<path>` pointers resolved out-of-band.
 */
export const VAULT_REF_PATTERN = /^vault:\/\/[a-z0-9][a-z0-9._/-]{1,120}$/i;

export const VaultRefSchema = z
  .string()
  .regex(
    VAULT_REF_PATTERN,
    'credentialRef must be a secret-free vault:// URI matching /^vault:\\/\\/[a-z0-9][a-z0-9._\\/-]{1,120}$/i'
  )
  .refine(
    (val) => {
      const rest = val.slice('vault://'.length);
      return !rest.includes('..') && !rest.includes('//') && !rest.endsWith('/');
    },
    'credentialRef must not contain "..", empty path segments ("//"), or a trailing slash'
  );

export type VaultRef = z.infer<typeof VaultRefSchema>;

/** Keys whose value is a credential, shared by the "=" and ":" assignment rules below. */
const SECRET_ASSIGNMENT_KEYS =
  'password|passwd|api_key|apiKey|client_secret|clientSecret|access_token|accessToken|refresh_token|refreshToken|private_key|privateKey';

/** Values that stand in for a secret rather than being one: references, redactions, templates. */
const SECRET_PLACEHOLDER_GUARD = '(?!vault:\\/\\/)(?!\\[REDACTED)(?!<)(?!\\{)(?!\\$)(?!process\\.env)';

/**
 * Credential-free secret-pattern rules applied to every string field inside a
 * product manifest AND reused by deterministic artifact conformance validation.
 */
const MANIFEST_SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  {
    label: 'embedded URL credentials (user:pass@)',
    re: /https?:\/\/[^\s/@"'<>]+:[^\s/@"'<>]*@/i,
  },
  {
    label: 'embedded URL userinfo (user@host)',
    re: /https?:\/\/[^\s/@"'<>]+@[^\s/@"'<>]+/i,
  },
  {
    // Connection strings of any scheme (postgres, mysql, mongodb+srv, redis, amqp, ftp, ssh ...)
    // that carry userinfo before the host, with or without a password. The one exemption is
    // the conventional password-less "git" user of SSH remotes, which is not a credential.
    label: 'embedded connection-string userinfo (user:pass@host)',
    re: /\b[a-z][a-z0-9+.-]{1,31}:\/\/(?!git@)[^\s/@"'<>]{1,512}@[^\s/@"'<>]/i,
  },
  {
    label: 'PEM private key block',
    re: /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----/i,
  },
  {
    label: 'provider secret prefix (sk_)',
    re: /\bsk_[A-Za-z0-9_-]{3,}/,
  },
  {
    label: 'provider API key prefix (sk-)',
    re: /\bsk-[A-Za-z0-9_-]{12,}/,
  },
  {
    label: 'restricted API key prefix (rk_)',
    re: /\brk_(?:live|test)_[A-Za-z0-9]{4,}/,
  },
  {
    label: 'GitHub personal access token prefix (ghp_/gho_/ghu_/ghs_/ghr_/github_pat_)',
    re: /\b(?:gh[pousr]_[A-Za-z0-9_]{3,}|github_pat_[A-Za-z0-9_]{3,})/,
  },
  {
    label: 'GitLab personal access token prefix (glpat-)',
    re: /\bglpat-[A-Za-z0-9_-]{3,}/,
  },
  {
    label: 'JWT / encoded JSON token prefix (eyJ)',
    re: /\beyJ[A-Za-z0-9_-]{3,}/,
  },
  {
    label: 'AWS access key ID prefix (AKIA/ASIA)',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    label: 'Slack token prefix (xox*-)',
    re: /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  },
  {
    label: 'npm automation token prefix (npm_)',
    re: /\bnpm_[A-Za-z0-9]{12,}/,
  },
  {
    label: 'Google API key prefix (AIza)',
    re: /\bAIza[0-9A-Za-z_-]{20,}/,
  },
  {
    label: 'webhook signing secret prefix (whsec_)',
    re: /\bwhsec_[A-Za-z0-9_-]{8,}/,
  },
  {
    label: 'Authorization Bearer/Basic credential',
    re: /\b(?:Bearer|Basic)\s+(?!\[REDACTED\])(?:(?=[A-Za-z0-9._~+/=-]*[0-9._+/=-])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{20,})/i,
  },
  {
    label: 'raw Authorization header value',
    re: /\b(?:Proxy-)?Authorization\s*:\s*[A-Za-z0-9._-]+\s+(?!\[REDACTED\])[^\s"',;\r\n]{4,}/i,
  },
  {
    label: 'raw Cookie/Set-Cookie credential header',
    re: /\b(?:Set-Cookie|Cookie)\s*:\s*[^=\r\n;]+=(?!\[REDACTED\])[^\s;,\r\n"']{3,}/i,
  },
  {
    label: 'raw custom auth/API key header',
    re: /\bX-(?:API|Auth|Session|Access)[-_]?(?:Key|Token|Secret)\s*:\s*(?!\[REDACTED\])[^\s"',;\r\n]{6,}/i,
  },
  {
    label: 'inline secret assignment',
    re: new RegExp(
      `\\b(?:${SECRET_ASSIGNMENT_KEYS})\\s*=\\s*["']?${SECRET_PLACEHOLDER_GUARD}[^\\s"',;\\r\\n]{6,}`,
      'i'
    ),
  },
  {
    // The same keys written with a colon and a quoted value, as in JSON, an object literal or
    // quoted YAML. A quoted value of six or more non-space characters is taken as a literal
    // credential unless it is a placeholder, a mask (asterisks, x's), a CSS selector (login
    // page objects map these keys to "#id", ".class" or "[attr=...]" selectors), or just names
    // the type or the field ("string", "Password").
    label: 'inline secret assignment (key: "value")',
    re: new RegExp(
      `\\b(?:${SECRET_ASSIGNMENT_KEYS})["']?\\s*:\\s*(["'])${SECRET_PLACEHOLDER_GUARD}` +
        '(?![*xX._\\u2022-]+\\1)' +
        '(?!(?:string|password|passwd)\\1)' +
        '(?![#.][A-Za-z][\\w-]*\\1)' +
        '(?!(?:(?!\\1)\\S)*\\[(?:(?!\\1)[^\\]\\s])+\\])' +
        '(?:(?!\\1)\\S){6,}\\1',
      'i'
    ),
  },
  {
    // The same keys written with a colon and a bare value, as in YAML or in the prose of a
    // ticket. Bare words are everywhere after such a colon (types, identifiers, "required"),
    // so the value must be a single token of six or more characters that holds a letter or
    // digit plus a digit or symbol, and ends at whitespace or closing punctuation. Member
    // access, calls and template placeholders never match.
    label: 'inline secret assignment (key: value)',
    re: new RegExp(
      `\\b(?:${SECRET_ASSIGNMENT_KEYS})["']?\\s*:\\s*` +
        '(?=[A-Za-z0-9!@#%^&*_+=~?-]*[0-9!@%^&*+=~?])' +
        '(?=[A-Za-z0-9!@#%^&*_+=~?-]*[A-Za-z0-9])' +
        '[A-Za-z0-9!@#%^&*_+=~?-]{6,}' +
        '(?=$|[\\s,;)}\\]]|\\.(?:\\s|$))',
      'i'
    ),
  },
  {
    // Azure Storage / Service Bus connection strings: AccountKey=<base64>, SharedAccessKey=<base64>.
    label: 'Azure connection-string key (AccountKey= / SharedAccessKey=)',
    re: /\b(?:AccountKey|SharedAccessKey)\s*=\s*[A-Za-z0-9+/]{16,}={0,2}/i,
  },
  {
    // Azure SAS token: the signature parameter of a query string (?sv=...&sig=<url-encoded base64>).
    label: 'Azure SAS signature (sig=)',
    re: /[?&]sig=[A-Za-z0-9%+/_=-]{20,}/,
  },
];

/**
 * Scans a string value for raw credentials, tokens, API keys, JWTs, or embedded URL userinfo.
 * Returns a human-readable violation label if matched, or `null` when clean.
 */
export function findSecretViolationInString(value: string): string | null {
  if (!value) return null;
  for (const { label, re } of MANIFEST_SECRET_PATTERNS) {
    if (re.test(value)) {
      return label;
    }
  }
  return null;
}

function secretFreeString(min: number, max: number, fieldLabel?: string) {
  const base = min > 0 ? z.string().min(min).max(max) : z.string().max(max);
  return base.superRefine((val, ctx) => {
    const hit = findSecretViolationInString(val);
    if (hit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret-free manifest policy violation${fieldLabel ? ` in ${fieldLabel}` : ''}: detected ${hit}. Replace raw secrets with a vault:// reference.`,
      });
    }
  });
}

/**
 * Credential-free HTTP(S) URL schema for manifest environment and VCS repository URLs.
 * Enforces `http:`/`https:`, rejects embedded `user:pass@`, rejects credential query/fragment
 * parameters and high-entropy credential path tokens, and checks manifest secret prefixes.
 */
export const ManifestHttpUrlSchema = CredentialFreeHttpUrlSchema.superRefine((val, ctx) => {
  const hit = findSecretViolationInString(val);
  if (hit) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Secret-free manifest policy violation in URL: detected ${hit}.`,
    });
  }
});

// ---------------------------------------------------------------------------
// Component Schemas
// ---------------------------------------------------------------------------

export const ProductSurfaceSchema = z.enum(['web', 'api', 'mobile', 'desktop']);
export type ProductSurface = z.infer<typeof ProductSurfaceSchema>;

export const ReleaseCadenceSchema = z.enum([
  'continuous',
  'daily',
  'weekly',
  'biweekly',
  'monthly',
  'adhoc',
]);
export type ReleaseCadence = z.infer<typeof ReleaseCadenceSchema>;

export const WritingRegisterSchema = z.enum([
  'business_domain',
  'technical_contract',
  'hybrid',
]);
export type WritingRegister = z.infer<typeof WritingRegisterSchema>;

export const DomainScopeSchema = z
  .object({
    vertical: secretFreeString(1, 80, 'product.domainScope.vertical').optional(),
    writingRegister: WritingRegisterSchema.default('hybrid'),
    coreEntities: z
      .array(secretFreeString(1, 80, 'product.domainScope.coreEntities'))
      .max(64)
      .default([]),
    criticalInvariants: z
      .array(secretFreeString(1, 200, 'product.domainScope.criticalInvariants'))
      .max(32)
      .default([]),
  })
  .strict();
export type DomainScope = z.infer<typeof DomainScopeSchema>;

export const DEFAULT_DOMAIN_SCOPE: DomainScope = {
  writingRegister: 'hybrid',
  coreEntities: [],
  criticalInvariants: [],
};

export const PRODUCT_NAME_MAX_LENGTH = 100;

/**
 * `product.name` is copied into generated test source, prompt capsules, reports and log lines,
 * so it is held to a plain display-name alphabet: letters, combining marks and digits of any
 * script, plus space, ".", "_" and "-". It must start with a letter or digit and must not end
 * with a space. That leaves no room for comment terminators, quotes, backticks, markup or line
 * breaks, and a name can never be "." / ".." or look like a command-line flag.
 */
export const PRODUCT_NAME_PATTERN = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} ._-]*[\p{L}\p{M}\p{N}._-])?$/u;

const ProductNameSchema = z
  .string()
  .min(1)
  .max(PRODUCT_NAME_MAX_LENGTH)
  .regex(
    PRODUCT_NAME_PATTERN,
    'product.name may contain only letters, digits, spaces, ".", "_" and "-", must start with a letter or digit, and must not end with a space'
  )
  .superRefine((val, ctx) => {
    const hit = findSecretViolationInString(val);
    if (hit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Secret-free manifest policy violation in product.name: detected ${hit}. Replace raw secrets with a vault:// reference.`,
      });
    }
  });

export const ProductInfoSchema = z
  .object({
    name: ProductNameSchema,
    surfaces: z.array(ProductSurfaceSchema).min(1),
    frameworks: z
      .object({
        frontend: z.array(secretFreeString(1, 80, 'product.frameworks.frontend')),
        backend: z.array(secretFreeString(1, 80, 'product.frameworks.backend')),
      })
      .strict(),
    releaseCadence: ReleaseCadenceSchema.optional(),
    domainScope: DomainScopeSchema.default(DEFAULT_DOMAIN_SCOPE),
  })
  .strict();

export const RolePrivilegeSchema = z.enum([
  'admin',
  'elevated',
  'standard',
  'external',
  'anonymous',
]);
export type RolePrivilege = z.infer<typeof RolePrivilegeSchema>;

export const RoleAuthMechanismSchema = z.enum([
  'none',
  'form_login',
  'oidc_sso',
  'b2c_oidc',
  'jwt_bearer',
  'api_key',
  'session_cookie',
]);
export type RoleAuthMechanism = z.infer<typeof RoleAuthMechanismSchema>;

export const ProductRoleSchema = z
  .object({
    id: secretFreeString(1, 64, 'roles[].id'),
    name: secretFreeString(1, 100, 'roles[].name'),
    privilege: RolePrivilegeSchema,
    authMechanism: RoleAuthMechanismSchema.optional(),
    allowedSurfaces: z.array(ProductSurfaceSchema).optional(),
  })
  .strict();
export type ProductRole = z.infer<typeof ProductRoleSchema>;

export const EnvironmentTierSchema = z.enum(['production', 'staging', 'preview', 'custom']);
export const EnvironmentAccessSchema = z.enum(['public', 'protected', 'vpn']);
export const EnvironmentAuthStrategySchema = z.enum([
  'none',
  'form_login',
  'storage_state',
  'oidc_sso',
  'b2c_oidc',
  'magic_link',
]);

export const EnvironmentPersonaSchema = z
  .object({
    id: secretFreeString(1, 64, 'environments[].personas[].id'),
    role: secretFreeString(1, 80, 'environments[].personas[].role'),
    usernameHint: secretFreeString(1, 160, 'environments[].personas[].usernameHint').optional(),
    credentialRef: VaultRefSchema.optional(),
  })
  .strict();
export type EnvironmentPersona = z.infer<typeof EnvironmentPersonaSchema>;

export const ProductEnvironmentSchema = z
  .object({
    id: secretFreeString(1, 80, 'environments[].id'),
    name: secretFreeString(1, 120, 'environments[].name'),
    tier: EnvironmentTierSchema,
    url: ManifestHttpUrlSchema.nullable().optional(),
    access: EnvironmentAccessSchema,
    authStrategy: EnvironmentAuthStrategySchema.optional(),
    credentialRef: VaultRefSchema.optional(),
    personas: z.array(EnvironmentPersonaSchema).max(32).default([]),
  })
  .strict();

export const ProductInfraSchema = z
  .object({
    cloudHosts: z.array(secretFreeString(1, 80, 'infra.cloudHosts')),
    database: secretFreeString(1, 120, 'infra.database').optional(),
    authProvider: secretFreeString(1, 120, 'infra.authProvider').optional(),
    networkWaf: z.array(secretFreeString(1, 80, 'infra.networkWaf')),
    primaryRegion: secretFreeString(1, 80, 'infra.primaryRegion').optional(),
  })
  .strict();

export const VcsProviderSchema = z.enum(['github', 'gitlab', 'azure_repos', 'bitbucket', 'other']);
export const VcsScopeTagSchema = z.enum(['web', 'api', 'mobile', 'qa_suite', 'monorepo']);
export const VcsAccessTierSchema = z.enum(['tier0_invite', 'tier1_read', 'tier2_write']);

export const ProductVcsToolSchema = z
  .object({
    id: secretFreeString(1, 80, 'tools.vcs[].id'),
    provider: VcsProviderSchema,
    label: secretFreeString(1, 120, 'tools.vcs[].label'),
    repoUrl: ManifestHttpUrlSchema.optional(),
    defaultBranch: secretFreeString(1, 120, 'tools.vcs[].defaultBranch'),
    scopeTag: VcsScopeTagSchema.optional(),
    accessTier: VcsAccessTierSchema,
    credentialRef: VaultRefSchema.optional(),
  })
  .strict();

export const TrackerProviderSchema = z.enum([
  'linear',
  'jira',
  'github_issues',
  'azure_boards',
  'other',
]);
export const TrackerPublishPolicySchema = z.enum([
  'auto_publish_verified',
  'manual_one_click',
  'portal_only',
]);

export const ProductTrackerToolSchema = z
  .object({
    provider: TrackerProviderSchema.optional(),
    projectOrBoard: secretFreeString(1, 160, 'tools.tracker.projectOrBoard').optional(),
    publishPolicy: TrackerPublishPolicySchema,
    externalTestPlanId: secretFreeString(1, 120, 'tools.tracker.externalTestPlanId').optional(),
    credentialRef: VaultRefSchema.optional(),
  })
  .strict();

export const TelemetryProviderSchema = z.enum([
  'sentry',
  'azure_app_insights',
  'vercel',
  'supabase',
  'datadog',
  'other',
]);

export const ProductTelemetryToolSchema = z
  .object({
    provider: TelemetryProviderSchema,
    projectRef: secretFreeString(1, 160, 'tools.telemetry[].projectRef').optional(),
    credentialRef: VaultRefSchema.optional(),
  })
  .strict();

export const ProductCicdToolSchema = z
  .object({
    provider: secretFreeString(1, 80, 'tools.cicd[].provider'),
    workflowOrBranch: secretFreeString(1, 200, 'tools.cicd[].workflowOrBranch').optional(),
    targetTier: z.enum(['staging', 'production', 'preview']).optional(),
  })
  .strict();

export const ProductToolsSchema = z
  .object({
    vcs: z.array(ProductVcsToolSchema),
    tracker: ProductTrackerToolSchema,
    telemetry: z.array(ProductTelemetryToolSchema),
    cicd: z.array(ProductCicdToolSchema),
  })
  .strict();

export const SpecFormatSchema = z.enum(['gherkin_bdd', 'playwright_ts', 'cypress_mocha']);
export const SpecLayerSchema = z.enum([
  'fe',
  'be',
  'api',
  'middleware',
  'etl',
  'webhooks',
  'jobs',
  'mobile',
  'db',
  'integrations',
]);
export type SpecLayer = z.infer<typeof SpecLayerSchema>;

export const PriorityLevelSchema = z.enum(['p0', 'p1', 'p2', 'p3']);
export type PriorityLevel = z.infer<typeof PriorityLevelSchema>;

export const SuiteSlicesSchema = z
  .object({
    smokeMaxScenarios: z.number().int().min(1).max(200).optional(),
    autoPromoteBugRegressionsToSmoke: z.boolean().default(true),
    ticketDiffTriggersSanity: z.boolean().default(true),
  })
  .strict();
export type SuiteSlices = z.infer<typeof SuiteSlicesSchema>;

export const ParameterizationPolicySchema = z.enum([
  'cucumber-datatable-and-placeholders',
  'inline-literals',
]);
export type ParameterizationPolicy = z.infer<typeof ParameterizationPolicySchema>;

export const CanonicalStanzaSchema = z
  .object({
    keyword: z.enum(['Given', 'When', 'Then']),
    pattern: secretFreeString(1, 240, 'standards.spec.canonicalStanzas[].pattern'),
    requiresDataTable: z.boolean().optional(),
    dataTableColumns: z
      .array(secretFreeString(1, 64, 'standards.spec.canonicalStanzas[].dataTableColumns'))
      .max(16)
      .optional(),
  })
  .strict();
export type CanonicalStanza = z.infer<typeof CanonicalStanzaSchema>;

export const DomainGlossaryEntrySchema = z
  .object({
    preferred: secretFreeString(1, 80, 'standards.spec.domainGlossary[].preferred'),
    avoid: z
      .array(secretFreeString(1, 80, 'standards.spec.domainGlossary[].avoid'))
      .min(1)
      .max(16),
  })
  .strict();
export type DomainGlossaryEntry = z.infer<typeof DomainGlossaryEntrySchema>;

export const DEFAULT_PRIORITY_LEVELS: PriorityLevel[] = ['p0', 'p1', 'p2', 'p3'];
export const DEFAULT_TAG_BUDGET_PER_SCENARIO = 4;
export const DEFAULT_SUITE_SLICES: SuiteSlices = {
  smokeMaxScenarios: 25,
  autoPromoteBugRegressionsToSmoke: true,
  ticketDiffTriggersSanity: true,
};

export const SpecStandardsSchema = z
  .object({
    format: SpecFormatSchema,
    layers: z.array(SpecLayerSchema).min(1),
    enforceSingleLayerPerSpec: z.boolean(),
    requiredTags: z.array(secretFreeString(1, 64, 'standards.spec.requiredTags')),
    traceabilityTagPrefix: secretFreeString(1, 64, 'standards.spec.traceabilityTagPrefix').optional(),
    priorityLevels: z.array(PriorityLevelSchema).min(1).default(DEFAULT_PRIORITY_LEVELS),
    tagBudgetPerScenario: z.number().int().min(2).max(6).default(DEFAULT_TAG_BUDGET_PER_SCENARIO),
    suiteSlices: SuiteSlicesSchema.default(DEFAULT_SUITE_SLICES),
    parameterizationPolicy: ParameterizationPolicySchema.default(
      'cucumber-datatable-and-placeholders'
    ),
    canonicalStanzas: z.array(CanonicalStanzaSchema).max(64).default([]),
    domainGlossary: z.array(DomainGlossaryEntrySchema).max(64).default([]),
  })
  .strict();

export const FeRunnerSchema = z.enum(['playwright', 'cypress-cucumber', 'cypress-e2e']);
export const FePatternSchema = z.enum(['page-object-model', 'screenplay', 'commands']);
export const FeSelectorPrioritySchema = z.enum([
  'data-testid',
  'aria-role',
  'semantic-id',
  'text',
]);
export const TestIdCasingSchema = z.enum(['kebab-case', 'camelCase', 'snake_case']);
export const FeAsyncPolicySchema = z.enum(['poll-only-no-hard-waits', 'standard']);

export const FeStandardsSchema = z
  .object({
    runner: FeRunnerSchema,
    pattern: FePatternSchema,
    selectorPriority: z.array(FeSelectorPrioritySchema).min(1),
    testIdCasing: TestIdCasingSchema,
    forbidSelectorsInSpecs: z.boolean(),
    asyncPolicy: FeAsyncPolicySchema,
  })
  .strict();

export const BeClientPatternSchema = z.enum([
  'typed-api-client',
  'openapi-contract',
  'graphql-typed',
]);
export const BeAuthInjectionSchema = z.enum([
  'oidc-bearer-helper',
  'session-cookie',
  'vault-api-key',
  'none',
]);
export const BeFixtureStrategySchema = z.enum([
  'template-placeholders',
  'ephemeral-seed-teardown',
  'inline',
]);

export const BeStandardsSchema = z
  .object({
    clientPattern: BeClientPatternSchema,
    authInjection: BeAuthInjectionSchema,
    requireJsonSchemaValidation: z.boolean(),
    defaultP95BudgetMs: z.number().int().positive().max(600000),
    fixtureStrategy: BeFixtureStrategySchema,
  })
  .strict();

export const CommitConventionSchema = z.enum(['conventional-commits', 'freeform']);

export const CodeAndPrStandardsSchema = z
  .object({
    commitConvention: CommitConventionSchema,
    allowedCommitTypes: z.array(secretFreeString(1, 32, 'standards.codeAndPr.allowedCommitTypes')),
    fixBranchPattern: secretFreeString(1, 160, 'standards.codeAndPr.fixBranchPattern'),
    targetBranch: secretFreeString(1, 120, 'standards.codeAndPr.targetBranch'),
    agentRulesMarkdown: secretFreeString(0, 4000, 'standards.codeAndPr.agentRulesMarkdown'),
  })
  .strict();

export const SeverityMappingSchema = z
  .object({
    critical: secretFreeString(1, 64, 'standards.tickets.severityMapping.critical'),
    high: secretFreeString(1, 64, 'standards.tickets.severityMapping.high'),
    medium: secretFreeString(1, 64, 'standards.tickets.severityMapping.medium'),
    low: secretFreeString(1, 64, 'standards.tickets.severityMapping.low'),
  })
  .strict();

export const TicketStandardsSchema = z
  .object({
    titleTemplate: secretFreeString(1, 200, 'standards.tickets.titleTemplate'),
    severityMapping: SeverityMappingSchema,
    defaultLabels: z.array(secretFreeString(1, 64, 'standards.tickets.defaultLabels')),
    areaPath: secretFreeString(1, 200, 'standards.tickets.areaPath').optional(),
    iterationPath: secretFreeString(1, 200, 'standards.tickets.iterationPath').optional(),
    includeCodeDiffInTicket: z.boolean(),
  })
  .strict();

export const ProductStandardsSchema = z
  .object({
    spec: SpecStandardsSchema,
    fe: FeStandardsSchema,
    be: BeStandardsSchema,
    codeAndPr: CodeAndPrStandardsSchema,
    tickets: TicketStandardsSchema,
  })
  .strict();

// ---------------------------------------------------------------------------
// Root Manifest Schema
// ---------------------------------------------------------------------------

/**
 * Canonical, secret-free Qulib Product & FE/BE Engineering Standards Manifest
 * (`qulib.manifest.json`).
 *
 * All nested objects use `.strict()` so inline secret fields (`password`, `apiKey`,
 * `token`, `secret`, etc.) are rejected at schema construction time, and every string
 * & URL field rejects embedded credentials, raw tokens, and JWT prefixes.
 */
export const QulibProductManifestSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    product: ProductInfoSchema,
    environments: z.array(ProductEnvironmentSchema),
    roles: z.array(ProductRoleSchema).max(32).default([]),
    infra: ProductInfraSchema,
    tools: ProductToolsSchema,
    standards: ProductStandardsSchema,
  })
  .strict();

export type QulibProductManifest = z.infer<typeof QulibProductManifestSchema>;
export type QulibProductManifestInput = z.input<typeof QulibProductManifestSchema>;

/**
 * Constructs a validated, secret-free default `QulibProductManifest` merged with
 * optional top-level (or section-level) overrides. Always re-validates through
 * `QulibProductManifestSchema.parse` so invalid or secret-bearing overrides fail closed.
 */
export function createDefaultProductManifest(
  overrides?: Partial<QulibProductManifestInput>
): QulibProductManifest {
  const defaults: QulibProductManifest = {
    schemaVersion: '1.0',
    product: {
      name: 'untitled-product',
      surfaces: ['web'],
      frameworks: {
        frontend: [],
        backend: [],
      },
      releaseCadence: 'weekly',
      domainScope: { ...DEFAULT_DOMAIN_SCOPE, coreEntities: [], criticalInvariants: [] },
    },
    environments: [],
    roles: [],
    infra: {
      cloudHosts: [],
      networkWaf: [],
    },
    tools: {
      vcs: [],
      tracker: {
        publishPolicy: 'manual_one_click',
      },
      telemetry: [],
      cicd: [],
    },
    standards: {
      spec: {
        format: 'playwright_ts',
        layers: ['fe', 'api'],
        enforceSingleLayerPerSpec: true,
        requiredTags: [],
        priorityLevels: [...DEFAULT_PRIORITY_LEVELS],
        tagBudgetPerScenario: DEFAULT_TAG_BUDGET_PER_SCENARIO,
        suiteSlices: { ...DEFAULT_SUITE_SLICES },
        parameterizationPolicy: 'cucumber-datatable-and-placeholders',
        canonicalStanzas: [],
        domainGlossary: [],
      },
      fe: {
        runner: 'playwright',
        pattern: 'page-object-model',
        selectorPriority: ['data-testid', 'aria-role', 'semantic-id', 'text'],
        testIdCasing: 'kebab-case',
        forbidSelectorsInSpecs: true,
        asyncPolicy: 'poll-only-no-hard-waits',
      },
      be: {
        clientPattern: 'typed-api-client',
        authInjection: 'session-cookie',
        requireJsonSchemaValidation: true,
        defaultP95BudgetMs: 1000,
        fixtureStrategy: 'ephemeral-seed-teardown',
      },
      codeAndPr: {
        commitConvention: 'conventional-commits',
        allowedCommitTypes: [
          'feat',
          'fix',
          'chore',
          'refactor',
          'docs',
          'test',
          'perf',
          'ci',
          'build',
          'revert',
        ],
        fixBranchPattern: 'fix/*',
        targetBranch: 'main',
        agentRulesMarkdown: '',
      },
      tickets: {
        titleTemplate: '[{severity}] {area}: {summary}',
        severityMapping: {
          critical: 'P0',
          high: 'P1',
          medium: 'P2',
          low: 'P3',
        },
        defaultLabels: ['qa-verified'],
        includeCodeDiffInTicket: false,
      },
    },
  };

  if (!overrides) {
    return QulibProductManifestSchema.parse(defaults);
  }

  const merged: unknown = {
    ...defaults,
    ...overrides,
    product: overrides.product
      ? {
          ...defaults.product,
          ...overrides.product,
          frameworks: overrides.product.frameworks
            ? {
                ...defaults.product.frameworks,
                ...overrides.product.frameworks,
              }
            : defaults.product.frameworks,
          domainScope: overrides.product.domainScope
            ? {
                ...defaults.product.domainScope,
                ...overrides.product.domainScope,
              }
            : defaults.product.domainScope,
        }
      : defaults.product,
    infra: overrides.infra
      ? {
          ...defaults.infra,
          ...overrides.infra,
        }
      : defaults.infra,
    tools: overrides.tools
      ? {
          ...defaults.tools,
          ...overrides.tools,
          tracker: overrides.tools.tracker
            ? {
                ...defaults.tools.tracker,
                ...overrides.tools.tracker,
              }
            : defaults.tools.tracker,
        }
      : defaults.tools,
    standards: overrides.standards
      ? {
          ...defaults.standards,
          ...overrides.standards,
          spec: overrides.standards.spec
            ? {
                ...defaults.standards.spec,
                ...overrides.standards.spec,
                suiteSlices: overrides.standards.spec.suiteSlices
                  ? {
                      ...defaults.standards.spec.suiteSlices,
                      ...overrides.standards.spec.suiteSlices,
                    }
                  : defaults.standards.spec.suiteSlices,
              }
            : defaults.standards.spec,
          fe: overrides.standards.fe
            ? { ...defaults.standards.fe, ...overrides.standards.fe }
            : defaults.standards.fe,
          be: overrides.standards.be
            ? { ...defaults.standards.be, ...overrides.standards.be }
            : defaults.standards.be,
          codeAndPr: overrides.standards.codeAndPr
            ? { ...defaults.standards.codeAndPr, ...overrides.standards.codeAndPr }
            : defaults.standards.codeAndPr,
          tickets: overrides.standards.tickets
            ? {
                ...defaults.standards.tickets,
                ...overrides.standards.tickets,
                severityMapping: overrides.standards.tickets.severityMapping
                  ? {
                      ...defaults.standards.tickets.severityMapping,
                      ...overrides.standards.tickets.severityMapping,
                    }
                  : defaults.standards.tickets.severityMapping,
              }
            : defaults.standards.tickets,
        }
      : defaults.standards,
  };

  return QulibProductManifestSchema.parse(merged);
}
