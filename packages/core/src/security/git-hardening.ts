/**
 * Running git on a repository qulib does not trust.
 *
 * A checkout's git metadata is attacker-controlled input: its config files can name commands
 * (clean/smudge filters, fsmonitor, textconv, hooks, ssh, credential helpers…) that git runs
 * as the calling user. qulib therefore:
 *   1. parses every repository config file git would read and refuses any executable directive
 *      or include before git is started (`findUnsafeGitConfigDirective`), and
 *   2. runs git with a hardened environment and command-line overrides
 *      (`hardenedGitEnv`, `hardenedGitConfigArgs`) so that no host, global or system config is
 *      read and the known command-running settings are switched off even if one slipped past.
 */

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

export interface GitConfigEntry {
  /** Lower-cased section name, e.g. `filter`. */
  section: string;
  /** Subsection exactly as written (`[filter "lfs"]` → `lfs`); null when absent. */
  subsection: string | null;
  /** Lower-cased variable name, e.g. `clean`. */
  key: string;
  /** Unquoted value; null for a bare boolean key (`[core] bare`). */
  value: string | null;
}

const isNameStart = (c: string) => /[A-Za-z]/.test(c);
const isNameChar = (c: string) => /[A-Za-z0-9-]/.test(c);

/**
 * Parses git config syntax (sections, quoted and legacy dotted subsections, variables on the
 * header line, quoted values, escapes, line continuations and `#`/`;` comments) without running
 * git. Throws on anything malformed so callers can fail closed.
 */
export function parseGitConfig(text: string): GitConfigEntry[] {
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  const entries: GitConfigEntry[] = [];
  let pos = 0;
  let section: string | null = null;
  let subsection: string | null = null;
  const fail = (why: string): never => {
    throw new Error(`malformed git config (${why}) at offset ${pos}`);
  };
  const skipToEol = () => {
    while (pos < src.length && src[pos] !== '\n') pos += 1;
  };

  while (pos < src.length) {
    const c = src[pos]!;
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      pos += 1;
      continue;
    }
    if (c === '#' || c === ';') {
      skipToEol();
      continue;
    }
    if (c === '[') {
      pos += 1;
      let name = '';
      while (pos < src.length && /[A-Za-z0-9.-]/.test(src[pos]!)) name += src[pos++];
      if (!name) fail('empty section name');
      let sub: string | null = null;
      while (src[pos] === ' ' || src[pos] === '\t') pos += 1;
      if (src[pos] === '"') {
        pos += 1;
        sub = '';
        for (;;) {
          if (pos >= src.length || src[pos] === '\n') fail('unterminated subsection');
          const ch = src[pos++]!;
          if (ch === '"') break;
          if (ch === '\\') {
            if (pos >= src.length || src[pos] === '\n') fail('bad escape in subsection');
            sub += src[pos++];
          } else {
            sub += ch;
          }
        }
      }
      if (src[pos] !== ']') fail('expected ]');
      pos += 1;
      const dot = name.indexOf('.');
      if (dot !== -1) {
        if (sub !== null) fail('dotted section with a quoted subsection');
        section = name.slice(0, dot).toLowerCase();
        subsection = name.slice(dot + 1).toLowerCase();
      } else {
        section = name.toLowerCase();
        subsection = sub;
      }
      continue;
    }
    if (isNameStart(c)) {
      if (section === null) fail('variable outside a section');
      let key = '';
      while (pos < src.length && isNameChar(src[pos]!)) key += src[pos++];
      while (src[pos] === ' ' || src[pos] === '\t') pos += 1;
      let value: string | null = null;
      if (src[pos] === '=') {
        pos += 1;
        value = parseValue();
      } else if (pos < src.length && src[pos] !== '\n' && src[pos] !== '\r' && src[pos] !== '#' && src[pos] !== ';') {
        fail('expected = after variable name');
      } else {
        skipToEol();
      }
      entries.push({ section: section!, subsection, key: key.toLowerCase(), value });
      continue;
    }
    fail(`unexpected character ${JSON.stringify(c)}`);
  }
  return entries;

  function parseValue(): string {
    while (src[pos] === ' ' || src[pos] === '\t') pos += 1;
    let out = '';
    let pendingSpace = '';
    let inQuote = false;
    while (pos < src.length) {
      const ch = src[pos]!;
      if (ch === '\n' || (ch === '\r' && src[pos + 1] === '\n')) {
        if (inQuote) fail('newline inside a quoted value');
        break;
      }
      if (!inQuote && (ch === '#' || ch === ';')) {
        skipToEol();
        break;
      }
      pos += 1;
      if (ch === '\\') {
        const nx = src[pos];
        if (nx === '\n') {
          pos += 1;
          continue;
        }
        if (nx === '\r' && src[pos + 1] === '\n') {
          pos += 2;
          continue;
        }
        const map: Record<string, string> = { n: '\n', t: '\t', b: '\b', '"': '"', '\\': '\\' };
        if (nx === undefined || !(nx in map)) fail('bad escape in value');
        out += pendingSpace + map[nx!];
        pendingSpace = '';
        pos += 1;
        continue;
      }
      if (ch === '"') {
        out += pendingSpace;
        pendingSpace = '';
        inQuote = !inQuote;
        continue;
      }
      if (!inQuote && (ch === ' ' || ch === '\t' || ch === '\r')) {
        pendingSpace += ch;
        continue;
      }
      out += pendingSpace + ch;
      pendingSpace = '';
    }
    if (inQuote) fail('unterminated quoted value');
    return out;
  }
}

const FALSE_VALUES = new Set(['false', 'no', 'off', '0', '']);

/**
 * The first directive in `entries` that makes git run a command (or read more config), as
 * `section[.subsection].key`; null when there is none.
 */
export function findUnsafeGitConfigDirective(entries: GitConfigEntry[]): string | null {
  for (const e of entries) {
    const name = `${e.section}${e.subsection !== null ? `.${e.subsection}` : ''}.${e.key}`;
    const value = (e.value ?? '').trim();
    switch (e.section) {
      case 'include':
      case 'includeif':
        return name;
      case 'filter':
        if (e.key === 'clean' || e.key === 'smudge' || e.key === 'process') return name;
        break;
      case 'core':
        if (e.key === 'fsmonitor' || e.key === 'usebuiltinfsmonitor') {
          if (e.value === null || !FALSE_VALUES.has(value.toLowerCase())) return name;
        } else if (['sshcommand', 'askpass', 'gitproxy'].includes(e.key)) {
          return name;
        }
        // core.hooksPath is allowed (husky and similar tools set it): qulib only runs
        // rev-parse and diff, which run no hooks, and every call overrides it with
        // -c core.hooksPath=/dev/null (hardenedGitConfigArgs).

        break;
      case 'diff':
        if (e.subsection !== null && (e.key === 'textconv' || e.key === 'command')) return name;
        if (e.subsection === null && e.key === 'external') return name;
        break;
      case 'alias':
        if (value.startsWith('!')) return name;
        break;
      case 'credential':
        if (e.key === 'helper' && value !== '') return name;
        break;
      case 'gpg':
        if (e.key === 'program') return name;
        break;
      default:
        break;
    }
  }
  return null;
}

const SAFE_FILTER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_NEUTRALISED_FILTERS = 64;

/** Filter names a `.gitattributes`-format file assigns (`pattern filter=<name>`). */
export function filterNamesFromAttributes(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    for (const m of trimmed.matchAll(/(?:^|\s)filter=(\S+)/g)) names.add(m[1]!);
  }
  return [...names];
}

/**
 * The inherited environment with every `GIT_*` variable removed (GIT_DIR, GIT_CONFIG_PARAMETERS,
 * GIT_EXTERNAL_DIFF, GIT_SSH_COMMAND…), then: no system or global config, no system attributes,
 * no prompts, no optional index locks/writes.
 */
export function hardenedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (!/^GIT_/i.test(k)) env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PROTOCOL_FROM_USER: '0',
  };
}

/**
 * Global options that go before the git subcommand: no pager, and `-c` overrides that switch off
 * fsmonitor, hooks, ssh, external diff, credential helpers and all transports, plus an empty
 * clean/smudge/process command (and `required=false`) for every named filter, so a filter that
 * a working-tree comparison would otherwise run is a no-op.
 */
export function hardenedGitConfigArgs(filterNames: Iterable<string> = []): string[] {
  const pairs = [
    'core.fsmonitor=false',
    `core.hooksPath=${NULL_DEVICE}`,
    'core.sshCommand=',
    'core.askPass=',
    'credential.helper=',
    'diff.external=',
    'diff.relative=false',
    'protocol.allow=never',
    // Never recurse into submodules: a child git in a submodule reads that submodule's own
    // config and attributes, which no guard here inspects.
    'diff.ignoreSubmodules=all',
    'submodule.recurse=false',
    'status.submoduleSummary=false',
  ];
  let count = 0;
  for (const name of new Set(filterNames)) {
    if (!SAFE_FILTER_NAME_RE.test(name)) continue;
    if (count >= MAX_NEUTRALISED_FILTERS) break;
    count += 1;
    pairs.push(`filter.${name}.clean=`, `filter.${name}.smudge=`, `filter.${name}.process=`, `filter.${name}.required=false`);
  }
  return ['--no-pager', ...pairs.flatMap((p) => ['-c', p])];
}
