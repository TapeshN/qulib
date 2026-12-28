import {
  QulibProductManifestSchema,
  findSecretViolationInString,
  type QulibProductManifest,
} from '../../schemas/product-manifest.schema.js';

export const ARTIFACT_KINDS = [
  'gherkin_feature',
  'test_code',
  'code_patch',
  'commit_message',
  'branch_name',
  'bug_ticket',
] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface StandardsArtifactInput {
  kind: ArtifactKind;
  content: string;
  fileName?: string;
}

export interface StandardsViolation {
  code: string;
  message: string;
  line?: number;
}

export interface ArtifactConformanceResult {
  ok: boolean;
  violations: StandardsViolation[];
}

// ---------------------------------------------------------------------------
// Deterministic Linter Patterns
// ---------------------------------------------------------------------------

const GHERKIN_RAW_SELECTOR_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> =
  [
    { label: 'data-testid selector', re: /\bdata-testid\s*=|\[\s*data-testid\b|getByTestId\s*\(/i },
    { label: 'explicit css=/xpath= locator', re: /\b(?:css|xpath)\s*=\s*\S+/i },
    { label: 'XPath expression', re: /["'`]\/\/[a-zA-Z*][^\s"'`]*["'`]|(?:^|\s)\/\/[a-zA-Z*]+\[[^\]]+\]/ },
    { label: 'CSS attribute selector', re: /["'`][a-zA-Z*]*\[[a-zA-Z0-9_-]+(?:=[^\]]*)?\]["'`]/ },
    { label: 'CSS id selector', re: /["'`]#[a-zA-Z_][a-zA-Z0-9_-]*["'`]/ },
    { label: 'CSS class selector', re: /["'`]\.[a-zA-Z_][a-zA-Z0-9_-]+(?:\.[a-zA-Z_][a-zA-Z0-9_-]+)*["'`]/ },
    {
      label: 'imperative DOM/locator call',
      re: /\b(?:cy\.get|page\.locator|document\.querySelector(?:All)?)\s*\(/,
    },
  ];

const HARDCODED_HTTP_URL_RE = /\bhttps?:\/\/[^\s"'<>]+/i;

const HARD_WAIT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bwaitForTimeout\s*\(\s*[^)\s][^)]*\)/,
  /(?:^|[^\w$])wait\s*\(\s*\d+\s*\)/,
  /\bsleep\s*\(\s*[^)\s][^)]*\)/,
  /\bsetTimeout\s*\([^,\r\n]+,\s*\d+/,
];

/**
 * Flags ANY `cy.wait(<arg>)` whose argument is NOT a Cypress network alias string
 * (`'@alias'`, `"@alias"`, `` `@alias` ``) or an array of alias strings (`['@a', '@b']`).
 * Catches both numeric literals (`cy.wait(1500)`) and variable-masked sleeps
 * (`cy.wait(clickPauseMs)`, `cy.wait(HUMAN_CLICK_PAUSE_MS)`).
 */
function hasNonAliasCyWait(line: string): boolean {
  const cyWaitRe = /\bcy\.wait\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = cyWaitRe.exec(line)) !== null) {
    const startIdx = match.index + match[0].length;
    const rest = line.slice(startIdx).trimStart();
    // Single alias literal: '@foo', "@foo", `@foo`
    if (/^['"`]@/.test(rest)) {
      continue;
    }
    // Array of alias literals: ['@a', '@b']
    if (rest.startsWith('[')) {
      const closeBracket = rest.indexOf(']');
      if (closeBracket > 1) {
        const inner = rest.slice(1, closeBracket).trim();
        const items = inner
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => /^['"`]@[^'"`]+['"`]$/.test(item))) {
          continue;
        }
      }
    }
    return true;
  }
  return false;
}

const FORCE_ACTION_RE =
  /\.(?:click|check|uncheck|trigger)\s*\([^)\r\n]*\{[^}\r\n]*\bforce\s*:\s*true\b/i;

const ALLOW_FORCE_COMMENT_RE = /\/\/\s*qulib-allow-force\s*:/i;

const DISJUNCTIVE_ASSERTION_RE =
  /\bexpect\s*\([^)\r\n]*\|\|[^)\r\n]*\)\s*\.(?:to\.(?:equal|eq|eql|be\.true)|toBe|toEqual)\b/;

const PENDING_RETURN_RE = /\breturn\s+['"`]pending['"`]\s*;?/;

const WHEN_OR_THEN_DEF_RE = /^\s*(?:When|Then)\s*\(/;

const BRITTLE_DOM_TRAVERSAL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  {
    label: ".parents('div').find(...) structural traversal",
    re: /\.parents\s*\(\s*['"`]div['"`]\s*\)\s*\.find\s*\(/i,
  },
  {
    label: '.parent().parent() chained structural traversal',
    re: /\.parent\s*\(\s*\)\s*\.parent\s*\(\s*\)/,
  },
  {
    label: "unanchored .filter(':visible').last() traversal",
    re: /\.filter\s*\(\s*['"`]:visible['"`]\s*\)\s*\.last\s*\(\s*\)/i,
  },
];

const TEST_ID_LITERAL_PATTERNS: ReadonlyArray<RegExp> = [
  /\bdata-testid\s*=\s*["']([^"'\\${}]+)["']/g,
  /\bdata-testid\s*=\s*\\["']([^"'\\${}]+)\\["']/g,
  /\bgetByTestId\s*\(\s*["']([^"'\\${}]+)["']\s*\)/g,
];

const CASING_REGEX: Record<'kebab-case' | 'camelCase' | 'snake_case', RegExp> = {
  'kebab-case': /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
  camelCase: /^[a-z][a-zA-Z0-9]*$/,
  snake_case: /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/,
};

const CONVENTIONAL_COMMIT_RE = /^([a-z][a-z0-9-]*)(?:\(([a-zA-Z0-9._/-]+)\))?(!)?:\s+(\S.*)$/;

const SPEC_FILE_RE = /\.(?:spec|test)\.[jt]sx?$/i;

const BRITTLE_SPEC_SELECTOR_RE =
  /(?:cy\.get|page\.locator)\s*\(\s*["'`](?:xpath=|\/\/|[^"'`]*(?:\s>\s|:nth-child\())/i;

/**
 * One element of a compiled branch / ticket template. A template is a sequence of literal code
 * units, single-character classes (`?`) and one-or-more runs of a class (placeholders and
 * wildcards). It is matched by `matchTemplate`, a Thompson-style NFA simulation that runs in
 * O(input length x template length) whatever the template looks like, so caller-supplied
 * templates such as `{a}{b}{c}...` or `{x}:{y}:{z}...` cannot trigger regex backtracking.
 */
type TemplateToken =
  | { kind: 'literal'; ch: string }
  | { kind: 'one'; test: (ch: string) => boolean }
  | { kind: 'plus'; test: (ch: string) => boolean };

const isBranchSegmentChar = (ch: string): boolean => /[A-Za-z0-9._-]/.test(ch);
const isBranchPathChar = (ch: string): boolean => /[A-Za-z0-9._/-]/.test(ch);
/** Same set as the regex `.` without the `s` flag: anything but a line terminator. */
const isNonLineTerminator = (ch: string): boolean =>
  ch !== '\n' && ch !== '\r' && ch !== '\u2028' && ch !== '\u2029';
const isSeverityChar = (ch: string): boolean => ch !== ']' && ch !== '\r' && ch !== '\n';

/**
 * Returns `accepted` where accepted[k] is true when `tokens` match exactly input[0..k).
 * One forward NFA pass over `input`; stops early once no state is alive.
 */
function templatePrefixMatches(tokens: readonly TemplateToken[], input: string): boolean[] {
  const m = tokens.length;
  // State j (0..m): next token to match is j. State m + 1 + j: inside a `plus` token j having
  // consumed at least one character (may loop, or move on to j + 1).
  let active = new Uint8Array(2 * m + 2);
  const closure = (set: Uint8Array): void => {
    for (let j = 0; j < m; j += 1) {
      if (set[m + 1 + j]) set[j + 1] = 1;
    }
  };
  active[0] = 1;
  closure(active);
  const accepted: boolean[] = new Array(input.length + 1).fill(false);
  accepted[0] = active[m] === 1;
  for (let pos = 0; pos < input.length; pos += 1) {
    const ch = input[pos]!;
    const next = new Uint8Array(2 * m + 2);
    let any = false;
    for (let j = 0; j < m; j += 1) {
      const tok = tokens[j]!;
      if (active[j]) {
        if (tok.kind === 'literal' ? tok.ch === ch : tok.test(ch)) {
          if (tok.kind === 'plus') next[m + 1 + j] = 1;
          else next[j + 1] = 1;
          any = true;
        }
      }
      if (active[m + 1 + j] && tok.kind === 'plus' && tok.test(ch)) {
        next[m + 1 + j] = 1;
        any = true;
      }
    }
    if (!any) break;
    closure(next);
    active = next;
    accepted[pos + 1] = active[m] === 1;
  }
  return accepted;
}

function matchTemplate(tokens: readonly TemplateToken[], input: string): boolean {
  return templatePrefixMatches(tokens, input)[input.length] === true;
}

/** Converts a branch pattern such as `fix/*` or `fix/{ticket}-{slug}` into template tokens. */
function compileBranchPattern(pattern: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === '{' || pattern[i] === '<') {
      const close = pattern.indexOf(pattern[i] === '{' ? '}' : '>', i + 1);
      if (close > i + 1) {
        tokens.push({ kind: 'plus', test: isBranchSegmentChar });
        i = close + 1;
        continue;
      }
    }
    if (pattern.startsWith('**', i)) {
      tokens.push({ kind: 'plus', test: isBranchPathChar });
      i += 2;
      continue;
    }
    if (pattern[i] === '*') {
      // Trailing `*` matches remaining git branch segments (`fix/*` matches `fix/a-b` and `fix/scope/a-b`);
      // inline `*` matches a single segment without `/`
      tokens.push({ kind: 'plus', test: i === pattern.length - 1 ? isBranchPathChar : isBranchSegmentChar });
      i += 1;
      continue;
    }
    if (pattern[i] === '?') {
      tokens.push({ kind: 'one', test: isBranchSegmentChar });
      i += 1;
      continue;
    }
    tokens.push({ kind: 'literal', ch: pattern[i]! });
    i += 1;
  }
  return tokens;
}

/**
 * Compiles a ticket title template such as `[{severity}] {area}: {summary}`. When the FIRST
 * placeholder is `{severity}` its text is captured (shortest match that lets the rest of the
 * template match, i.e. the former lazy-regex capture) so the caller can check it against the
 * severity mapping.
 */
function compileTitleTemplate(template: string): {
  tokens: TemplateToken[];
  capturesSeverityFirst: boolean;
  firstPlaceholderIndex: number;
} {
  const tokens: TemplateToken[] = [];
  let i = 0;
  let placeholderIndex = 0;
  let capturesSeverityFirst = false;
  let firstPlaceholderIndex = -1;

  while (i < template.length) {
    if (template[i] === '{') {
      const close = template.indexOf('}', i + 1);
      if (close > i + 1) {
        const key = template.slice(i + 1, close).trim().toLowerCase();
        if (placeholderIndex === 0) {
          firstPlaceholderIndex = tokens.length;
          if (key === 'severity') capturesSeverityFirst = true;
        }
        tokens.push({
          kind: 'plus',
          test: placeholderIndex === 0 && key === 'severity' ? isSeverityChar : isNonLineTerminator,
        });
        placeholderIndex += 1;
        i = close + 1;
        continue;
      }
    }
    tokens.push({ kind: 'literal', ch: template[i]! });
    i += 1;
  }
  return { tokens, capturesSeverityFirst, firstPlaceholderIndex };
}

/**
 * Matches a compiled title template against `title` in linear time. Returns null on mismatch,
 * else the text of the first placeholder (empty string when the template has none).
 */
function matchTitleTemplate(
  compiled: ReturnType<typeof compileTitleTemplate>,
  title: string
): { firstPlaceholder: string } | null {
  const { tokens, firstPlaceholderIndex } = compiled;
  if (!matchTemplate(tokens, title)) return null;
  if (firstPlaceholderIndex < 0) return { firstPlaceholder: '' };
  // Everything before the first placeholder is literal, so its span is fixed.
  const prefixLen = firstPlaceholderIndex;
  const placeholder = tokens[firstPlaceholderIndex] as Extract<TemplateToken, { kind: 'plus' }>;
  // suffixOk[k]: the tokens after the first placeholder match title[k..]. Computed with one pass
  // of the reversed tokens over the reversed title.
  const rest = tokens.slice(firstPlaceholderIndex + 1).reverse();
  // Reverse by UTF-16 code unit, the unit the matcher (and the former regex) works in.
  const reversedAccepts = templatePrefixMatches(rest, title.split('').reverse().join(''));
  for (let end = prefixLen + 1; end <= title.length; end += 1) {
    if (!placeholder.test(title[end - 1]!)) break;
    if (reversedAccepts[title.length - end] === true) {
      return { firstPlaceholder: title.slice(prefixLen, end) };
    }
  }
  return null;
}

function scanSecretsByLine(lines: readonly string[], violations: StandardsViolation[]): void {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const hit = findSecretViolationInString(lines[idx]!);
    if (hit) {
      violations.push({
        code: 'SECRET_LEAK',
        message: `Potential leaked credential or secret detected (${hit}). Remove raw secrets and use vault:// references.`,
        line: idx + 1,
      });
    }
  }
}

function isCommentOnlyLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('#')
  );
}

function checkHardcodedWaitsInLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || isCommentOnlyLine(trimmed)) return false;
  return hasNonAliasCyWait(line) || HARD_WAIT_PATTERNS.some((re) => re.test(line));
}

function validateGherkinFeature(
  manifest: QulibProductManifest,
  lines: readonly string[],
  violations: StandardsViolation[]
): void {
  const { spec, fe } = manifest.standards;

  const tags = new Set<string>();
  const lowerTags = new Set<string>();

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('@')) {
      for (const token of trimmed.split(/\s+/)) {
        if (/^@[A-Za-z0-9_.:/-]+$/.test(token)) {
          tags.add(token);
          lowerTags.add(token.toLowerCase());
        }
      }
      continue;
    }

    if (fe.forbidSelectorsInSpecs) {
      for (const { label, re } of GHERKIN_RAW_SELECTOR_PATTERNS) {
        if (re.test(line)) {
          violations.push({
            code: 'FORBIDDEN_SELECTOR_IN_SPEC',
            message: `Raw ${label} is forbidden in Gherkin specs when standards.fe.forbidSelectorsInSpecs is true.`,
            line: idx + 1,
          });
          break;
        }
      }

      if (HARDCODED_HTTP_URL_RE.test(line)) {
        violations.push({
          code: 'HARDCODED_URL_IN_SPEC',
          message:
            'Hardcoded http(s):// URL is forbidden in Gherkin specs when standards.fe.forbidSelectorsInSpecs is true; use environment/base URL configuration.',
          line: idx + 1,
        });
      }
    }
  }

  for (const required of spec.requiredTags) {
    const needle = required.startsWith('@') ? required : `@${required}`;
    if (!tags.has(needle) && !lowerTags.has(needle.toLowerCase())) {
      violations.push({
        code: 'MISSING_REQUIRED_TAG',
        message: `Gherkin feature is missing required tag "${needle}".`,
      });
    }
  }

  if (spec.traceabilityTagPrefix) {
    const prefix = spec.traceabilityTagPrefix.startsWith('@')
      ? spec.traceabilityTagPrefix
      : `@${spec.traceabilityTagPrefix}`;
    const hasTraceTag = [...tags].some(
      (t) => t.startsWith(prefix) && t.length > prefix.length
    );
    if (!hasTraceTag) {
      violations.push({
        code: 'MISSING_TRACEABILITY_TAG',
        message: `Gherkin feature is missing a traceability tag starting with "${prefix}".`,
      });
    }
  }

  if (spec.enforceSingleLayerPerSpec) {
    const layerTagCandidates = [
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
    ] as const;
    const foundLayers = layerTagCandidates.filter((layer) => lowerTags.has(`@${layer}`));
    if (foundLayers.length > 1) {
      violations.push({
        code: 'MULTI_LAYER_SPEC_VIOLATION',
        message: `Single-layer spec policy violated: feature mixes multiple layer tags (${foundLayers.map((l) => `@${l}`).join(', ')}).`,
      });
    }
  }
}

function validateTestCode(
  manifest: QulibProductManifest,
  lines: readonly string[],
  fileName: string | undefined,
  violations: StandardsViolation[]
): void {
  const { fe } = manifest.standards;
  const casingRe = CASING_REGEX[fe.testIdCasing];
  const isSpecFile = Boolean(fileName && SPEC_FILE_RE.test(fileName));
  let inWhenOrThenStep = false;
  let stepBraceDepth = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed || isCommentOnlyLine(trimmed)) continue;

    // Strip trailing JS comments while preserving http://, https://, and vault:// schemes
    const codePart = line.replace(/(^|[^:])\/\/.*$/, '$1');

    // Track whether we are inside a When(...) or Then(...) Cucumber step definition body
    if (WHEN_OR_THEN_DEF_RE.test(line)) {
      inWhenOrThenStep = true;
      stepBraceDepth = 0;
    }
    if (inWhenOrThenStep) {
      for (const ch of codePart) {
        if (ch === '{') stepBraceDepth += 1;
        else if (ch === '}') stepBraceDepth -= 1;
      }
      if (PENDING_RETURN_RE.test(codePart)) {
        violations.push({
          code: 'WEAK_OR_DISJUNCTIVE_ASSERTION',
          message:
            'Silent mid-step skip (`return "pending"`) inside a When/Then step definition masks failures; assert deterministic behavior or fail explicitly.',
          line: idx + 1,
        });
      }
      if (stepBraceDepth <= 0 && /\}\s*\)\s*;?\s*$/.test(codePart)) {
        inWhenOrThenStep = false;
        stepBraceDepth = 0;
      }
    }

    if (fe.asyncPolicy === 'poll-only-no-hard-waits' && checkHardcodedWaitsInLine(codePart)) {
      violations.push({
        code: 'HARDCODED_WAIT_FORBIDDEN',
        message:
          'Hardcoded or variable-masked wait/sleep is forbidden under standards.fe.asyncPolicy="poll-only-no-hard-waits". Wait on Cypress "@alias" network intercepts or poll deterministic UI state instead.',
        line: idx + 1,
      });
    }

    // Actionability bypass (`{ force: true }`) unless `.selectFile(` or explicit `// qulib-allow-force:` justification
    if (
      FORCE_ACTION_RE.test(codePart) &&
      !/\.selectFile\s*\(/i.test(codePart) &&
      !ALLOW_FORCE_COMMENT_RE.test(line)
    ) {
      violations.push({
        code: 'FORCE_ACTION_FORBIDDEN',
        message:
          'Actionability bypass `{ force: true }` on click/check/uncheck/trigger hides obscured or disabled UI bugs. Fix actionability or document an explicit `// qulib-allow-force: <reason>` justification.',
        line: idx + 1,
      });
    }

    // Disjunctive boolean assertions (`expect(a || b).to.equal(true)` / `.toBe(true)`)
    if (DISJUNCTIVE_ASSERTION_RE.test(codePart)) {
      violations.push({
        code: 'WEAK_OR_DISJUNCTIVE_ASSERTION',
        message:
          'Disjunctive assertion (`expect(a || b)...`) weakens falsifiability; assert the exact expected outcome for the scenario.',
        line: idx + 1,
      });
    }

    // Brittle DOM traversal in specs, Page Objects (*Page.ts), and step definitions (*.steps.ts)
    for (const { label, re } of BRITTLE_DOM_TRAVERSAL_PATTERNS) {
      if (re.test(codePart)) {
        violations.push({
          code: 'BRITTLE_DOM_TRAVERSAL',
          message: `Brittle structural DOM traversal (${label}) detected; anchor directly to data-testid, ARIA role, or semantic container selectors.`,
          line: idx + 1,
        });
        break;
      }
    }

    for (const pattern of TEST_ID_LITERAL_PATTERNS) {
      pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(codePart)) !== null) {
        const value = m[1]?.trim();
        if (value && !casingRe.test(value)) {
          violations.push({
            code: 'TEST_ID_CASING_MISMATCH',
            message: `Test ID "${value}" does not match configured testIdCasing "${fe.testIdCasing}".`,
            line: idx + 1,
          });
        }
      }
    }

    if (fe.forbidSelectorsInSpecs && isSpecFile && BRITTLE_SPEC_SELECTOR_RE.test(codePart)) {
      violations.push({
        code: 'FORBIDDEN_SELECTOR_IN_SPEC',
        message:
          'Brittle raw XPath or structural CSS selector found in spec file; encapsulate locators in page objects/commands.',
        line: idx + 1,
      });
    }
  }
}

function validateCommitMessage(
  manifest: QulibProductManifest,
  lines: readonly string[],
  violations: StandardsViolation[]
): void {
  const { codeAndPr } = manifest.standards;

  let subjectIndex = -1;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    subjectIndex = idx;
    break;
  }

  if (subjectIndex === -1) {
    violations.push({
      code: 'EMPTY_COMMIT_MESSAGE',
      message: 'Commit message subject line is empty.',
    });
    return;
  }

  const subject = lines[subjectIndex]!.trim();
  if (codeAndPr.commitConvention === 'conventional-commits') {
    const match = CONVENTIONAL_COMMIT_RE.exec(subject);
    if (!match) {
      violations.push({
        code: 'INVALID_CONVENTIONAL_COMMIT',
        message:
          'Commit subject must follow Conventional Commits format: "<type>(<scope>): <description>".',
        line: subjectIndex + 1,
      });
      return;
    }

    const commitType = match[1]!;
    if (
      codeAndPr.allowedCommitTypes.length > 0 &&
      !codeAndPr.allowedCommitTypes.includes(commitType)
    ) {
      violations.push({
        code: 'DISALLOWED_COMMIT_TYPE',
        message: `Commit type "${commitType}" is not allowed (permitted: ${codeAndPr.allowedCommitTypes.join(', ')}).`,
        line: subjectIndex + 1,
      });
    }
  }
}

function validateBranchName(
  manifest: QulibProductManifest,
  content: string,
  violations: StandardsViolation[]
): void {
  const raw = content.trim();
  if (
    !raw ||
    raw.length > 256 ||
    /[\s\r\n]/.test(raw) ||
    raw.includes('..') ||
    raw.startsWith('/') ||
    raw.endsWith('/') ||
    raw.includes('//')
  ) {
    violations.push({
      code: 'INVALID_BRANCH_NAME',
      message: 'Branch name must be a single valid git ref without whitespace, "..", or leading/trailing slashes.',
      line: 1,
    });
    return;
  }

  const pattern = manifest.standards.codeAndPr.fixBranchPattern;
  if (!matchTemplate(compileBranchPattern(pattern), raw)) {
    violations.push({
      code: 'BRANCH_PATTERN_MISMATCH',
      message: `Branch name "${raw}" does not match configured fixBranchPattern "${pattern}".`,
      line: 1,
    });
  }
}

function validateBugTicket(
  manifest: QulibProductManifest,
  lines: readonly string[],
  violations: StandardsViolation[]
): void {
  const { tickets } = manifest.standards;

  let titleIdx = -1;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]!.trim();
    if (!trimmed) continue;
    titleIdx = idx;
    break;
  }

  if (titleIdx === -1) {
    violations.push({
      code: 'EMPTY_ARTIFACT',
      message: 'Bug ticket content is empty.',
    });
    return;
  }

  const rawTitle = lines[titleIdx]!.trim().replace(/^#+\s+/, '').trim();
  const boundedTitle = rawTitle.slice(0, 500);
  const compiledTitle = compileTitleTemplate(tickets.titleTemplate);
  const { capturesSeverityFirst } = compiledTitle;
  const titleMatchResult = matchTitleTemplate(compiledTitle, boundedTitle);
  const titleMatch = titleMatchResult ? [boundedTitle, titleMatchResult.firstPlaceholder] : null;

  if (!titleMatch) {
    violations.push({
      code: 'TICKET_TITLE_TEMPLATE_MISMATCH',
      message: `Ticket title "${rawTitle}" does not match configured titleTemplate "${tickets.titleTemplate}".`,
      line: titleIdx + 1,
    });
  } else if (capturesSeverityFirst && titleMatch[1]) {
    const sevToken = titleMatch[1].trim().toLowerCase();
    const allowedSeverities = new Set([
      ...Object.keys(tickets.severityMapping).map((k) => k.toLowerCase()),
      ...Object.values(tickets.severityMapping).map((v) => v.toLowerCase()),
    ]);
    if (!allowedSeverities.has(sevToken)) {
      violations.push({
        code: 'TICKET_SEVERITY_MISMATCH',
        message: `Ticket severity "${titleMatch[1].trim()}" does not match severityMapping values (${Object.values(tickets.severityMapping).join(', ')}).`,
        line: titleIdx + 1,
      });
    }
  }

  let diffLine: number | undefined;
  let hasMinusHeader = false;
  let hasPlusHeader = false;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]!.trim();
    if (/^```diff\b/i.test(trimmed) || trimmed.startsWith('diff --git ')) {
      diffLine = idx + 1;
      break;
    }
    if (trimmed.startsWith('--- a/')) hasMinusHeader = true;
    if (trimmed.startsWith('+++ b/')) {
      hasPlusHeader = true;
      if (hasMinusHeader) {
        diffLine = idx + 1;
        break;
      }
    }
  }
  const hasDiff = diffLine !== undefined;

  if (!tickets.includeCodeDiffInTicket && hasDiff) {
    violations.push({
      code: 'FORBIDDEN_DIFF_IN_TICKET',
      message:
        'Bug ticket includes a code diff, but standards.tickets.includeCodeDiffInTicket is false.',
      line: diffLine,
    });
  } else if (tickets.includeCodeDiffInTicket && !hasDiff) {
    violations.push({
      code: 'MISSING_CODE_DIFF_IN_TICKET',
      message:
        'standards.tickets.includeCodeDiffInTicket is true, but the ticket does not include a ```diff block or unified diff.',
    });
  }
}

function validateCodePatch(
  manifest: QulibProductManifest,
  lines: readonly string[],
  violations: StandardsViolation[]
): void {
  const hasPatchHeader = lines.some((l) => {
    const trimmed = l.trimStart();
    return (
      trimmed.startsWith('diff --git ') ||
      trimmed.startsWith('@@ ') ||
      trimmed.startsWith('+++ ') ||
      trimmed.startsWith('--- ')
    );
  });

  if (!hasPatchHeader) {
    violations.push({
      code: 'INVALID_CODE_PATCH_STRUCTURE',
      message:
        'Code patch does not contain standard unified diff headers ("diff --git", "---/+++", or "@@").',
    });
  }

  if (manifest.standards.fe.asyncPolicy === 'poll-only-no-hard-waits') {
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      const addedContent = line.slice(1);
      if (checkHardcodedWaitsInLine(addedContent)) {
        violations.push({
          code: 'HARDCODED_WAIT_FORBIDDEN',
          message:
            'Added code patch line introduces a hardcoded numeric wait/sleep, violating asyncPolicy "poll-only-no-hard-waits".',
          line: idx + 1,
        });
      }
    }
  }
}

/**
 * Deterministically validates a generated or hand-authored artifact against a
 * `QulibProductManifest`'s engineering standards.
 *
 * Zero LLM calls and zero network egress.
 */
export function validateArtifactAgainstStandards(
  manifest: QulibProductManifest,
  artifact: StandardsArtifactInput
): ArtifactConformanceResult {
  const validated = QulibProductManifestSchema.parse(manifest);
  const violations: StandardsViolation[] = [];
  const content = typeof artifact.content === 'string' ? artifact.content : '';
  const lines = content.split(/\r?\n/);

  if (!content.trim()) {
    violations.push({
      code: 'EMPTY_ARTIFACT',
      message: `Artifact of kind "${artifact.kind}" is empty.`,
    });
    return { ok: false, violations };
  }

  // Universal secret-free guard across every artifact kind
  scanSecretsByLine(lines, violations);

  switch (artifact.kind) {
    case 'gherkin_feature':
      validateGherkinFeature(validated, lines, violations);
      break;
    case 'test_code':
      validateTestCode(validated, lines, artifact.fileName, violations);
      break;
    case 'commit_message':
      validateCommitMessage(validated, lines, violations);
      break;
    case 'branch_name':
      validateBranchName(validated, content, violations);
      break;
    case 'bug_ticket':
      validateBugTicket(validated, lines, violations);
      break;
    case 'code_patch':
      validateCodePatch(validated, lines, violations);
      break;
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
