#!/usr/bin/env node
// NASO Validate — the one mechanical gate, and the only thing the pre-commit
// hook runs.
//
// Two modes:
//
//   --staged   the hook. Secrets first (they block), then scope, then the
//              project's own format and lint on the staged files, then the
//              briefing's own health. Ordered by how expensive the failure is to
//              discover: a leaked key should be reported in milliseconds, not
//              after a lint run.
//   default    CI, or "am I done". Whole-project lint, typecheck, tests, format,
//              and the same secret rules over the working tree as warnings.
//
// Generic by design: it discovers the project's package manager, its scripts and
// its formatter from the repository itself. Nothing here assumes a language,
// framework, or directory layout.
//
// The secret rules used to live in a second script with a second hook line. One
// file means one thing to read, one thing to test, and no way for the secret
// check to end up behind a slow one.
//
// Usage:
//   npx naso-dev validate [dir] [--staged] [--no-append] [--strict]
//                           [--scope <prefix,prefix,...>]
// Env:
//   NASO_SCOPE=src,docs        prefixes a task owns
//   NASO_SCOPE_STRICT=1        refuse the commit on an out-of-scope path
//
// Zero external dependencies — Node.js core modules only.

import { readFile, writeFile } from 'node:fs/promises';
import { locateHandoff, nowLineCount, NOW_CAP, repoContext } from './handoff.mjs';
import path from 'node:path';
import {
  pathExists,
  readJSONFile,
  allExisting,
  detectPackageManager,
  pmRunCommand,
  pmExecCommand,
  hasLocalBin,
  getStagedFiles,
  parseGitStatusPorcelainZ,
  splitNul,
  parseArgs,
  run,
  stagedAddedLines,
  parseAddedLines,
  scanAddedLines,
  isHarmlessValue,
  LOCKFILE_PATTERN,
  ALLOW_MARKER,
  compareVersions,
  toolVersion,
  coversUnit,
  isNoisyDir,
  isMainModule,
  SUPPORT_EMAIL,
  nasoCommand,
  documentedBranchPattern,
} from './lib.mjs';
import { withLock } from './lock.mjs';
import { scanRepo, lineForUnit } from './briefing.mjs';
import { decisionsDir, parseDecision, syncDecisionIndex, indexFileOf } from './decisions.mjs';

const PRETTIER_CONFIG_CANDIDATES = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  'prettier.config.js',
  'prettier.config.mjs',
];

// Bare trunk names, or a `prefix/slug` shape (feature/x, bugfix/y, hotfix/z).
const BRANCH_NAME_PATTERN = /^(main|master|develop|dev|trunk)$|^[a-z0-9][a-z0-9._-]*\/.+$/i;

const AGENTS_FILE = 'AGENTS.md';
const AUTO_START = '<!-- naso:auto:start -->';
const AUTO_END = '<!-- naso:auto:end -->';

/** Beyond this, the auto-appended block is too big to stay a briefing aid. */
const AUTO_LINE_WARN_THRESHOLD = 40;

// ---------------------------------------------------------------------------
// Secret rules
// ---------------------------------------------------------------------------

const ENV_FILE = /(^|\/)\.env($|[./_-])/i;
const SENSITIVE_EXT = /\.(pem|p12|pfx|key)$/i;
const COMPOUND = /(service[-_]?role|private[-_]?key|secret[-_]?key|api[-_]?key|access[-_]?key|jwt[-_]?secret)/i;
const SSH_KEY = /(^|\/)id_(rsa|ed25519)/i;

/** Exact path segments that mean "this is a secret store". */
const SECRET_SEGMENTS = new Set(['secret', 'secrets', 'credential', 'credentials']);

/** `.env.example` and friends are committed on purpose and hold no values. */
const ENV_ALLOWLIST = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);

/** Rules that refuse a commit. Everything else is information, not an obstacle. */
const BLOCKING_SECRET_RULES = new Set(['ENV_FILE', 'SENSITIVE_EXT', 'SSH_KEY', 'SECRET_CONTENT']);

const basename = (p) => p.split('/').at(-1) ?? p;

function isEnvAllowlisted(p) {
  return ENV_ALLOWLIST.has(basename(p).toLowerCase());
}

/** Split on / - _ . so `app-secret-store` yields ['app','secret','store']. */
function segments(p) {
  return p.toLowerCase().split(/[/._-]+/).filter(Boolean);
}

/**
 * Classify one path against the secret rules.
 *
 * The narrow set is deliberate. Earlier versions used broad `.*token.*` /
 * `.*key.*` substrings, which flagged roughly one file in four — including
 * `design-tokens/x.ts` and `src/keyboard/y.ts` — and a rule that fires that often
 * teaches an agent to ignore the output, which costs you every real finding too.
 */
export function classifySecretPath(p) {
  const hits = [];
  const lower = basename(p).toLowerCase();

  if (ENV_FILE.test(p) && !isEnvAllowlisted(p)) hits.push('ENV_FILE');
  if (SENSITIVE_EXT.test(p)) hits.push('SENSITIVE_EXT');
  if (SSH_KEY.test(p)) hits.push('SSH_KEY');
  // COMPOUND and SECRET_SEG are warn-only: a suspicious name, not a certain leak.
  if (COMPOUND.test(lower) || COMPOUND.test(p)) hits.push('COMPOUND');
  if (segments(p).some((seg) => SECRET_SEGMENTS.has(seg))) hits.push('SECRET_SEG');

  return [...new Set(hits)].filter((rule) => !(isEnvAllowlisted(p) && rule === 'ENV_FILE'));
}

// ---------------------------------------------------------------------------
// Env files a team commits on purpose
// ---------------------------------------------------------------------------
//
// Some teams commit `.env.development` or `.env.staging` because their infrastructure
// reads them. Refusing those by name did not stop the commit: it moved the edit into a
// web editor, where nothing checks anything. A file listed under
// `"secrets": { "committedEnvFiles": [...] }` is read line by line instead: the key
// shapes, plus a value under a name that says it is a credential.

/** The last word of a name that holds a credential. */
const SECRET_LAST_WORDS = new Set(['password', 'passwd', 'passphrase', 'secret', 'token', 'credential', 'credentials', 'apikey', 'accesskey', 'secretkey']);
/** Short forms that only mean a password after a prefix: a bare `PWD` is the shell's working directory. */
const SECRET_LAST_WORDS_PREFIXED = new Set(['pass', 'pwd']);
/** `<word>_KEY` is a credential for these words; `SITE_KEY` and `PUBLISHABLE_KEY` are public. */
const SECRET_KEY_QUALIFIERS = new Set(['private', 'api', 'access', 'secret', 'signing', 'encryption', 'master', 'auth', 'client']);

/**
 * Does this variable name say its value is a credential?
 *
 * The last word decides, because that is what the variable holds: `SMTP_PASSWORD` is a
 * password, while `PASSWORD_MIN_LENGTH`, `TOKEN_TTL` and `DB_PASSWORD_FILE` are a number, a
 * duration and a path. Matching the word anywhere flagged `SECRET_MANAGER_REGION`, and a
 * rule that fires on region names gets an allow marker on every line within a week.
 */
export function isSecretName(name) {
  const words = nameWords(name);
  const last = words.at(-1);
  if (!last) return false;
  if (SECRET_LAST_WORDS.has(last)) return true;
  if (words.length > 1 && SECRET_LAST_WORDS_PREFIXED.has(last)) return true;
  return last === 'key' && words.length > 1 && SECRET_KEY_QUALIFIERS.has(words.at(-2));
}

/**
 * One dotenv line as `{ name, value }`, or null when it assigns nothing.
 *
 * Reads what dotenv reads: an optional `export`, `=` or `: `, a value in single, double or
 * back quotes, and a trailing ` # comment` after an unquoted value. A `#` with no space
 * before it stays part of the value, which is stricter than dotenv on purpose:
 * `PASSWORD=abc#def` is more likely a password with a hash in it than a comment.
 * The carriage return is dropped first: `.` does not match `\r`, so in a file saved on
 * Windows no line matched as an assignment and every value passed unread.
 */
export function parseEnvAssignment(text) {
  const line = String(text).replace(/\r$/, '');
  const match = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*(?:=|:(?=\s|$))\s*(.*)$/.exec(line);
  if (!match) return null;
  const raw = match[2];
  const quote = raw[0];
  if (quote === '"' || quote === "'" || quote === '`') {
    for (let i = 1; i < raw.length; i++) {
      if (raw[i] === '\\') {
        i++;
        continue;
      }
      if (raw[i] === quote) return { name: match[1], value: raw.slice(1, i) };
    }
    // No closing quote: a multi-line value. Its first line is enough to know it is one.
    return { name: match[1], value: raw.slice(1) };
  }
  return { name: match[1], value: raw.replace(/(^|\s)#.*$/, '').trim() };
}

/** `smtpPassword`, `SMTP_PASSWORD` and `spring.mail.password` as `['smtp', 'password']`-style words. */
function nameWords(name) {
  const words = String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // `API_KEY_2`, `DB_PASSWORD_V2`: a numbered copy is still the same kind of value.
  while (words.length > 1 && /^v?\d+$/.test(words.at(-1))) words.pop();
  return words;
}

/** ENV_SECRET_VALUE hits in the added lines of committed env files: `{ path, line, rule }`, never the value. */
export function scanEnvValues(files) {
  const hits = [];
  for (const [filePath, entries] of files) {
    for (const { text, line } of entries) {
      if (text.includes(ALLOW_MARKER)) continue;
      const assignment = parseEnvAssignment(text);
      if (assignment && isSecretName(assignment.name) && !isHarmlessValue(assignment.value)) {
        hits.push({ path: filePath, line, rule: 'ENV_SECRET_VALUE' });
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// A credential assigned in code or config
// ---------------------------------------------------------------------------
//
// The key formats catch a secret by its shape. A password has no shape, so the name has to
// say it: `SMTP_PASSWORD = "…"` in a TypeScript file is the same leak as in an env file.
// This rule reads every changed file, so a false positive here costs more than anywhere
// else in the gate: a rule that fires on ordinary code is a rule people learn to skip.
// Hence the long list of what passes, each item a shape seen in real repositories.

/**
 * Paths whose values are not credentials by design: tests and fixtures hold fake ones,
 * translations hold the word "Password", docs hold examples. Env files have their own
 * rules. The key formats still read all of these; only the name-and-value rule skips them.
 */
const TEST_PATHS = [
  /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|specs?|fixtures?|mocks?|e2e|cypress|stories|testdata|test-data)\//i,
  /\.(test|spec|stories|story|e2e|cy)\.[a-z0-9]+$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /_test\.(go|py)$/i,
];

/** Tests, fixtures, mocks and stories: where made-up credentials are supposed to live. */
export const isTestPath = (filePath) => TEST_PATHS.some((pattern) => pattern.test(filePath));

const ASSIGNMENT_SKIP = [
  /(^|\/)\.naso\//,
  /\.(md|mdx|markdown|txt|rst|adoc|snap|map|svg|lock|min\.js|min\.css)$/i,
  ...TEST_PATHS,
  /(^|\/)(locales?|i18n|l10n|translations?|lang)\//i,
];

/**
 * Rules that warn instead of refusing in a test file. A JWT signed with a test key and a
 * database URL with a made-up password are what token and config tests are made of: a
 * dry run on two production repositories found 32 such lines in tests and no real one.
 * Test vectors are often JSON, where no allow marker can go. A provider's key
 * (AWS, Stripe, Google, GitHub, …) has no test version that looks real, so those still
 * refuse everywhere.
 */
const WARN_IN_TESTS = new Set(['JWT', 'URL_PASSWORD']);

/**
 * A word in the path that says its accounts are made up: seed and bootstrap scripts, e2e
 * runs, local setup, demos. In the dry run these held most of the passwords in code, each a
 * local test account, and a file of fourteen accounts would need fourteen allow markers.
 */
const MADE_UP_PATH_WORDS = new Set(['seed', 'seeds', 'seeder', 'seeders', 'seeding', 'e2e', 'bootstrap', 'local', 'demo', 'demos', 'sample', 'samples', 'example', 'examples', 'mock', 'mocks', 'fixture', 'fixtures', 'stub', 'stubs', 'fake', 'fakes', 'storybook']);

/** Words that, before `password`, make it a field of a user record or a form, not configuration. */
const USER_FIELD_WORDS = new Set(['confirm', 'confirmation', 'new', 'old', 'current', 'previous', 'wrong', 'reset', 'repeat', 'retype', 'dev', 'test', 'demo', 'default', 'user', 'admin', 'initial', 'temp', 'temporary', 'my', 'your', 'the', 'sample', 'example']);
const PASSWORD_WORDS = new Set(['password', 'passwd', 'passphrase', 'pass', 'pwd']);

/**
 * `password`, `confirmPassword`, `devPassword`: a person's password in a form default or a
 * user record. Those are what login screens and seed data are made of, and refusing them
 * made the rule fire on every auth screen in the dry run. `smtpPassword`, `DB_PASSWORD` and
 * `spring.datasource.password` name a system's password, which is configuration, and are read.
 */
function isUserPasswordField(filePath, name) {
  // In a config file, `db:\n  password: …` is the database's password: the parent key says whose.
  if (CONFIG_FILE.test(filePath) || UNQUOTED_ASSIGNMENT_FILE.test(filePath)) return false;
  const words = nameWords(name);
  if (!PASSWORD_WORDS.has(words.at(-1))) return false;
  return words.slice(0, -1).every((word) => USER_FIELD_WORDS.has(word));
}

function isMadeUpPath(filePath) {
  return GENERATED_DIR_PATTERN.test(filePath) || filePath.toLowerCase().split(/[/._-]+/).some((word) => MADE_UP_PATH_WORDS.has(word));
}

/** Configuration, where every key is a setting rather than a field of some record. */
const CONFIG_FILE = /\.(ya?ml|json|jsonc|json5|toml|xml|plist|tf|tfvars|hcl)$/i;

/** Files where `NAME=value` with no quotes is an assignment: shell, properties, ini, Dockerfile. */
const UNQUOTED_ASSIGNMENT_FILE = /(\.(sh|bash|zsh|properties|ini|cfg|conf)$|(^|\/)(Dockerfile|Containerfile)([.-][^/]*)?$)/i;

/**
 * `name = "value"`, `name: 'value'`, `"name": "value"`, `name := "value"` and
 * `name: string = "value"`: a name, then a string literal. Comparisons (`==`, `===`, `!=`),
 * arrows and anything not a literal (`process.env.X`, a call, `f"…"`) do not match.
 */
const QUOTED_ASSIGNMENT =
  /(?<![\w$-])(["']?)([A-Za-z_$][\w$.-]*)\1(?:\s*:\s*[A-Za-z_][\w[\]., |<>?]*?)?\s*(?::(?![:=])|:=|(?<![=!<>:])=(?![=>~]))\s*(["'`])((?:\\.|(?!\3)[^\\])*)\3/g;

/** The assignments a changed line makes, as `{ name, value }`. */
function lineAssignments(filePath, text) {
  const found = [...text.matchAll(QUOTED_ASSIGNMENT)].map((m) => ({ name: m[2], value: m[4], quote: m[3] }));
  if (/\.ya?ml$/i.test(filePath)) {
    // An unquoted YAML scalar. Flow collections, anchors, tags and block scalars are not values.
    const m = /^\s*(?:-\s+)?([A-Za-z_][\w.-]*)\s*:\s+(?!["'{[&*!|>])(.+?)\s*(?:\s#.*)?$/.exec(text);
    if (m) found.push({ name: m[1], value: m[2] });
  }
  if (UNQUOTED_ASSIGNMENT_FILE.test(filePath)) {
    const assignment = parseEnvAssignment(text.replace(/^\s*(?:ENV|ARG)\s+/, ''));
    if (assignment) found.push(assignment);
  }
  return found;
}

/**
 * A value in code that is not a credential, beyond what passes in an env file: too short
 * to be a live key, prose, an interpolation, an environment variable's name, a path or URL
 * (URL_PASSWORD judges those), or a value that repeats its own name, which is how storage
 * keys and labels look: `ACCESS_TOKEN = 'accessToken'`, `REFRESH_TOKEN_KEY = '@app/refresh_token'`.
 */
function isHarmlessCodeValue(name, value, quote) {
  const v = value.trim();
  if (isHarmlessValue(v) || v.length < 8 || /\s/.test(v)) return true;
  if (/\$\{|\{\{|#\{|%\(|%s|^\$\(/.test(v) || (quote === '`' && v.includes('${'))) return true;
  if (/^(null|none|nil|undefined)$/i.test(v) || /^[A-Z][A-Z0-9_]*$/.test(v)) return true;
  // Lowercase words with no digit: `same-origin` (fetch's `credentials`), a cookie name, a
  // `sk_test_local_placeholder` stub. A generated secret mixes in digits or capitals.
  if (/^[a-z]+([._:-][a-z]+)*$/.test(v)) return true;
  if (/^(\.{0,2}\/|~\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(v) || /\.(pem|key|crt|cer|json|p12|pfx|txt|ya?ml)$/i.test(v)) return true;
  const words = nameWords(name);
  const telling = words.at(-1) === 'key' && words.length > 1 ? words.at(-2) : words.at(-1);
  return Boolean(telling) && v.toLowerCase().includes(telling);
}

/** SECRET_ASSIGNMENT hits in the added lines of every changed file but env files, never the value. */
export function scanCodeAssignments(files) {
  const hits = [];
  for (const [filePath, entries] of files) {
    if (LOCKFILE_PATTERN.test(filePath) || ENV_FILE.test(filePath)) continue;
    if (ASSIGNMENT_SKIP.some((pattern) => pattern.test(filePath)) || isMadeUpPath(filePath)) continue;
    for (const { text, line } of entries) {
      if (text.includes(ALLOW_MARKER)) continue;
      const leaked = lineAssignments(filePath, text).some(
        ({ name, value, quote }) =>
          isSecretName(name) && !isUserPasswordField(filePath, name) && !isHarmlessCodeValue(name, value, quote),
      );
      if (leaked) hits.push({ path: filePath, line, rule: 'SECRET_ASSIGNMENT' });
    }
  }
  return hits;
}

/**
 * A listed path as git writes it: forward slashes, no leading `./`. Returns null for a
 * path that cannot name a file in this repository (absolute, a drive letter, `..`).
 */
function normalizeListedPath(entry) {
  const cleaned = path.posix.normalize(entry.trim().replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
  if (cleaned === '' || cleaned === '.' || cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) return null;
  if (cleaned === '..' || cleaned.startsWith('../')) return null;
  return cleaned;
}

const NASO_CONFIG = path.join('.naso', 'config.json');
const toPosix = (p) => p.split(path.sep).join('/');

/**
 * The gate's settings from `.naso/config.json`: `{ committedEnvFiles: Set, problems: [] }`.
 *
 * In a linked worktree of a repository that keeps `.naso/` out of git, the worktree has no
 * config. The hook already runs the main checkout's toolset there, so the main checkout's
 * config is read too; otherwise a listed file commits in one checkout and is refused in
 * every worktree. `problems` are said, never fatal: a config the gate cannot read lists
 * nothing, so every env file is refused by name, which is the safe way to be wrong.
 */
export async function gateConfig(cwd) {
  const { root, common } = await repoContext(cwd);
  let file = path.join(root, NASO_CONFIG);
  if (!(await pathExists(file)) && common && path.basename(common) === '.git') {
    const main = path.join(path.dirname(common), NASO_CONFIG);
    if (await pathExists(main)) file = main;
  }
  const shown = toPosix(path.relative(root, file)) || NASO_CONFIG;
  const result = { committedEnvFiles: new Set(), problems: [] };

  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return result;
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    // Not the parser's message: newer Node quotes the text around the error, and this file
    // is one a person may have pasted a value into by mistake.
    result.problems.push(`${shown} is not valid JSON, so no env file is treated as committed on purpose`);
    return result;
  }
  if (!config || typeof config !== 'object') return result;

  const listed = config.secrets?.committedEnvFiles;
  if (listed === undefined) {
    for (const [key, value] of Object.entries(config)) {
      if (value && typeof value === 'object' && value.secrets?.committedEnvFiles !== undefined) {
        result.problems.push(`${shown}: "${key}".secrets is not read; move "secrets" to the top level`);
      }
    }
    return result;
  }
  if (!Array.isArray(listed)) {
    result.problems.push(`${shown}: secrets.committedEnvFiles must be a list of paths`);
    return result;
  }
  for (const entry of listed) {
    const normalized = typeof entry === 'string' ? normalizeListedPath(entry) : null;
    if (normalized) result.committedEnvFiles.add(normalized);
    else result.problems.push(`${shown}: secrets.committedEnvFiles has ${JSON.stringify(entry)}, which is not a path inside the repository`);
  }
  return result;
}

/**
 * Key shapes and ENV_SECRET_VALUE over the staged lines of committed env files.
 *
 * A file renamed onto a listed path is read whole, which is what a rename needs: its
 * values were never read under this name. That holds because the pathspec names only
 * paths this commit adds or changes, never the rename's source, so git cannot pair the two
 * and shows the file as added. Put deleted paths in the pathspec and a rename shows no
 * added lines at all.
 */
async function scanCommittedEnvFiles(cwd, paths) {
  const res = await run(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--', ...paths.map((p) => `:(literal)${p}`)],
    { cwd },
  );
  if (!res.ok) return [];
  const files = parseAddedLines(res.stdout);
  return [...scanAddedLines(files), ...scanEnvValues(files)];
}

// ---------------------------------------------------------------------------
// Non-secret path rules
// ---------------------------------------------------------------------------

const GENERATED_DIR_PATTERN =
  /(^|\/)(dist|build|out|coverage|\.next|\.nuxt|\.output|\.turbo|\.svelte-kit|\.angular|vendor|__pycache__|target)(\/|$)/i;

const DEPENDENCY_DIR_PATTERN =
  /(^|\/)(node_modules|vendor|bower_components|\.venv|venv|\.tox|\.gradle)(\/|$)/i;

const SOURCE_MAP_PATTERN = /\.map$/i;

const DEPENDENCY_FILE_PATTERN =
  /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|bun\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile|Gemfile\.lock|requirements\.txt|pyproject\.toml|poetry\.lock|Pipfile|Pipfile\.lock|composer\.json|composer\.lock|pom\.xml|build\.gradle|build\.gradle\.kts|Podfile|Podfile\.lock)$/i;

/** Warnings, in the order they are worth reading. */
const WARNS = [
  {
    title: 'Secret-shaped paths changed (name only — check before committing)',
    next: 'Confirm these are placeholders or names, not live values. Real secrets belong in a deployment secret store.',
    match: (p) => ['COMPOUND', 'SECRET_SEG'].some((r) => classifySecretPath(p).includes(r)),
  },
  {
    title: 'Generated, build-output or installed-dependency paths changed',
    next: 'Do not commit generated output or installed dependencies unless this repository tracks them on purpose.',
    match: (p) =>
      GENERATED_DIR_PATTERN.test(p) || DEPENDENCY_DIR_PATTERN.test(p) || SOURCE_MAP_PATTERN.test(p),
  },
  {
    title: 'Dependency manifest or lockfile changed',
    next: 'Confirm dependency changes are intentional before committing.',
    match: (p) => DEPENDENCY_FILE_PATTERN.test(p),
  },
];

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

/** Files always inside scope, whatever NASO_SCOPE says. */
const SCOPE_ALWAYS_ALLOWED = new Set([AGENTS_FILE, '.naso.lock', 'SETUP_INSTRUCTIONS.md']);

/**
 * Prefixes always inside scope, whatever NASO_SCOPE says.
 *
 * NASO's own vendored copy belongs to NASO. A commit that refreshes `.naso/tooling/`
 * is not a task that wandered outside its declared scope, and a gate that said so would
 * be telling an agent to lie about its scope to get a legitimate commit through.
 */
const SCOPE_ALWAYS_ALLOWED_PREFIXES = ['.naso'];

/**
 * Resolve scope prefixes from --scope or NASO_SCOPE.
 * Returns null when no scope is configured, meaning "do not check".
 */
export function resolveScope(flagValue, envValue) {
  const raw = flagValue ?? envValue;
  if (!raw) return null;
  const prefixes = raw
    .split(',')
    .map((p) => p.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter(Boolean);
  return prefixes.length > 0 ? prefixes : null;
}

/** Is `p` inside at least one scope prefix? */
export function inScope(p, prefixes) {
  const normalized = String(p).replace(/\\/g, '/');
  return prefixes.some((raw) => {
    const prefix = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!prefix) return false;
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  });
}

function outOfScopePaths(paths, prefixes) {
  return paths
    .filter((p) => !inScope(p, prefixes))
    .filter((p) => !SCOPE_ALWAYS_ALLOWED.has(basename(p)))
    .filter((p) => !SCOPE_ALWAYS_ALLOWED_PREFIXES.some((prefix) => inScope(p, [prefix])))
    .sort();
}

// ---------------------------------------------------------------------------
// Briefing upkeep
// ---------------------------------------------------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Reduce staged additions to the units a briefing cares about: new top-level
 * directories. Files nested inside an area the briefing already covers are not news.
 *
 * A new file at the root is not news either. `vitest.config.ts` and `.env.production`
 * are structure in the way a single `LICENSE` is structure, and a hook that blocks a
 * commit until a human explains a new root file is a hook that gets uninstalled. The
 * briefing's root-file inventory is a one-line snapshot, refreshed by `setup` or
 * `refresh`, not a claim kept honest per commit.
 */
export function notableAdditions(paths) {
  const units = new Set();
  for (const p of paths) {
    const segments_ = p.split('/').filter(Boolean);
    if (segments_.length === 0) continue;

    const [first, ...rest] = segments_;
    if (rest.length === 0) continue; // a root file: an inventory item, not an area
    if (first.startsWith('.') || isNoisyDir(first)) continue;
    units.add(`${first}/`);
  }
  return Array.from(units).sort();
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const results = [];

function record(name, kind, detail) {
  results.push({ name, kind, detail });
  const icon = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP', warn: 'WARN' }[kind] ?? 'INFO';
  console.log(`[${icon}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function printSummary() {
  console.log('\n## Summary\n');
  for (const r of results) {
    const icon = { pass: '+', fail: 'x', skip: '-', warn: '!' }[r.kind] ?? ' ';
    console.log(`${icon} ${r.name}: ${r.kind.toUpperCase()}${r.detail ? ` (${r.detail})` : ''}`);
  }

  const failures = results.filter((r) => r.kind === 'fail');
  const warnings = results.filter((r) => r.kind === 'warn');
  if (failures.length > 0) {
    console.log(`\n${failures.length} check(s) failed.`);
    process.exitCode = 1;
  } else {
    if (warnings.length > 0) console.log(`\n${warnings.length} warning(s), none blocking.`);
    console.log('All blocking checks passed.');
    process.exitCode = 0;
  }
}

async function runStep(name, cmd, args, cwd) {
  console.log(`\n--- ${name}: running \`${cmd} ${args.join(' ')}\` ---`);
  const result = await run(cmd, args, { cwd, inherit: true });
  record(name, result.ok ? 'pass' : 'fail', result.ok ? undefined : `exit code ${result.code}`);
  return result.ok;
}

// ---------------------------------------------------------------------------
// Secret scanning
// ---------------------------------------------------------------------------

/**
 * Secret rules over a set of changed paths, blocking tier only.
 *
 * Findings report path, line and rule name only — never the matched text — so a
 * warning is safe to paste into a chat, a CI log, or a bug report.
 */
async function scanSecrets(cwd, paths, staged, committedEnvFiles = new Set()) {
  const blocks = [];
  const testWarnings = [];

  if (!staged) return { blocks, envFiles: [], testWarnings };

  for (const p of paths) {
    for (const rule of classifySecretPath(p)) {
      // A listed file is read line by line below instead of refused by name.
      if (rule === 'ENV_FILE' && committedEnvFiles.has(p)) continue;
      if (BLOCKING_SECRET_RULES.has(rule)) blocks.push({ path: p, rule });
    }
  }

  const envFiles = paths.filter((p) => committedEnvFiles.has(p));
  const added = await stagedAddedLines(cwd);
  const contentHits = [
    ...scanAddedLines(added),
    ...scanCodeAssignments(added),
    ...(envFiles.length > 0 ? await scanCommittedEnvFiles(cwd, envFiles) : []),
  ];
  // Both scans read the listed files' changed lines, so a key shape there comes back twice.
  // A key format names what leaked more exactly than its variable's name, so it wins the line.
  const seen = new Set();
  const shaped = new Set(contentHits.filter((h) => h.rule !== 'SECRET_ASSIGNMENT').map((h) => `${h.path}\0${h.line}`));
  for (const hit of contentHits) {
    const key = `${hit.path}\0${hit.line}\0${hit.rule}`;
    if (seen.has(key)) continue;
    if (hit.rule === 'SECRET_ASSIGNMENT' && shaped.has(`${hit.path}\0${hit.line}`)) continue;
    if (WARN_IN_TESTS.has(hit.rule) && isTestPath(hit.path)) {
      seen.add(key);
      testWarnings.push({ path: hit.path, rule: hit.rule, line: hit.line });
      continue;
    }
    seen.add(key);
    blocks.push({ path: hit.path, rule: hit.rule, line: hit.line });
  }

  return { blocks, envFiles, testWarnings };
}

/** The warn-only path rules, grouped for display. */
async function secretWarnings(paths) {
  const matched = [];
  for (const guidance of WARNS) {
    const files = Array.from(new Set(paths.filter(guidance.match))).sort();
    if (files.length > 0) matched.push({ guidance, files });
  }
  return matched;
}

/** The paths this run should look at: staged files, or the working tree. */
async function changedPaths(cwd, staged) {
  if (staged) return getStagedFiles(cwd);

  const res = await run('git', ['status', '--porcelain', '-z'], { cwd });
  if (!res.ok) return null;
  // A rename contributes both ends: the destination is what the commit adds, and the
  // source is a path that is about to stop existing, so both are worth reading.
  return parseGitStatusPorcelainZ(res.stdout).flatMap((entry) =>
    entry.from ? [entry.path, entry.from] : [entry.path],
  );
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/**
 * Branch-naming check. Warn-only by design.
 *
 * A client's repository has its own convention and NASO cannot know it. A
 * blocking rule here does not teach a better branch name — it teaches bypassing
 * the hook, which then silently disables the secret checks too. The check stays
 * because it is cheap information, not because it gets to stop work.
 */
async function checkBranchName(cwd) {
  const branchRes = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  if (!branchRes.ok) {
    record('Branch naming', 'skip', 'not a git repository');
    return;
  }
  const branch = branchRes.stdout.trim();
  // The repository's own rule, when its contributing guide writes one down; the generic
  // prefix/slug shape only when it does not. Either way a warning, never a refusal.
  const documented = await documentedBranchPattern(cwd);
  if (branch === 'HEAD') {
    record('Branch naming', 'skip', 'detached HEAD');
  } else if (documented) {
    if (/^(main|master|develop|dev|trunk)$/.test(branch) || documented.regex.test(branch)) {
      record('Branch naming', 'pass', `${branch} (${documented.source})`);
    } else {
      const allowed = [documented.text, ...(documented.exceptions ?? [])].join(' or ');
      record('Branch naming', 'warn', `${branch} does not follow ${allowed} (${documented.source}); not blocking`);
    }
  } else if (BRANCH_NAME_PATTERN.test(branch)) {
    record('Branch naming', 'pass', branch);
  } else {
    console.log(
      `  ! ${branch} matches neither a trunk name nor a prefix/slug convention\n` +
        '    (e.g. feature/x, bugfix/y). Not blocking — this repo may use its own.',
    );
    record('Branch naming', 'warn', `${branch} — convention not recognised (not blocking)`);
  }
}

/** The `<!-- version: X -->` stamp, or null when there is none. */
export function readBriefingVersion(content) {
  return content.match(/^<!--\s*version:\s*(.+?)\s*-->$/m)?.[1] ?? null;
}

/**
 * Brief the agent on the briefing's own health. Both findings are warnings.
 *
 * An agent needs to know its briefing is stale or half-written; it does not need
 * its commit blocked over a stale comment, and blocking there pushes it toward
 * bypassing the hook entirely.
 */
async function checkBriefingHealth(cwd) {
  const agentsPath = path.join(cwd, AGENTS_FILE);
  if (!(await pathExists(agentsPath))) {
    record('AGENTS.md', 'skip', `no briefing in this repository — run \`${nasoCommand()} setup\` to create one`);
    return null;
  }

  const content = await readFile(agentsPath, 'utf8').catch(() => '');
  const stamped = readBriefingVersion(content);

  if (!stamped) {
    record('AGENTS.md version', 'skip', 'no version stamp');
  } else {
    const current = await toolVersion();
    // Three cases, not two. A stamp *newer* than the tool is the only one that
    // means the tool is wrong, and telling someone to "update" for a briefing they
    // just wrote would send them the wrong way. Only a stamp older than the tool
    // is a briefing that is behind, and only that one is worth refreshing.
    const order = compareVersions(stamped, current);
    if (order < 0) {
      console.log(
        `  ! AGENTS.md was generated by NASO ${stamped}; this tool is ${current}. ` +
          `Run \`${nasoCommand()} briefing refresh\` to move the stamp without losing the briefing.`,
      );
      record('AGENTS.md version', 'warn', `${stamped} — behind ${current}, refresh advised`);
    } else if (order > 0) {
      console.log(
        `  ! AGENTS.md was written by a newer NASO (${stamped}); this tool is ${current}. ` +
          'Update naso-dev rather than downgrading the briefing.',
      );
      record('AGENTS.md version', 'warn', `written by a newer NASO (${stamped}); update naso-dev`);
    } else {
      record('AGENTS.md version', 'pass', stamped);
    }
  }

  const unfilled = (content.match(/TODO\((fill|describe)\)/g) ?? []).length;
  if (unfilled > 0) {
    console.log(
      `  ! AGENTS.md still carries ${unfilled} placeholder marker(s). ` +
        `Regenerate it with \`${nasoCommand()} briefing create --force\`, or fix the lines by hand.`,
    );
    record('AGENTS.md placeholders', 'warn', `${unfilled} remaining`);
  }

  return content;
}

/**
 * Should the append be staged automatically?
 *
 * Two conditions, both required. The file must be tracked — otherwise `git add`
 * would stage something the repository deliberately ignores, and in the default
 * excluded mode AGENTS.md is ignored on purpose. And it must have no unstaged
 * modifications — staging it then would sweep a human's in-progress edits into a
 * commit they did not write.
 */
async function shouldStageBriefing(cwd) {
  const tracked = await run('git', ['ls-files', '--error-unmatch', AGENTS_FILE], { cwd });
  if (!tracked.ok) return { stage: false, reason: 'not tracked by git' };

  const dirty = await run('git', ['diff', '--quiet', '--', AGENTS_FILE], { cwd });
  if (dirty.code !== 0) return { stage: false, reason: 'it has unstaged edits' };

  return { stage: true, reason: null };
}

/**
 * Append one line per genuinely-new area inside the auto block.
 *
 * "Genuinely new" means not mentioned anywhere in the briefing, in any form — a
 * directory named in prose counts as covered. Never regenerates, never rewrites
 * a human's sentences, and never fails the commit: a briefing that needs a
 * human's attention gets a notice, not a block.
 */
async function appendBriefingNotes(cwd) {
  const agentsPath = path.join(cwd, AGENTS_FILE);
  if (!(await pathExists(agentsPath))) {
    record('AGENTS.md update', 'skip', 'no briefing in this repository');
    return;
  }

  const added = await run(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=A', '-z'],
    { cwd },
  );
  if (!added.ok) {
    record('AGENTS.md update', 'skip', 'could not read staged additions');
    return;
  }

  const additions = splitNul(added.stdout);
  if (additions.length === 0) {
    record('AGENTS.md update', 'skip', 'no newly added files in this commit');
    return;
  }

  const content = await readFile(agentsPath, 'utf8');
  if (!content.includes(AUTO_START) || !content.includes(AUTO_END)) {
    record('AGENTS.md update', 'skip', 'AGENTS.md has no naso:auto block');
    return;
  }

  const candidates = notableAdditions(additions);
  const missing = candidates.filter((unit) => !coversUnit(content, unit));
  if (missing.length === 0) {
    record('AGENTS.md update', 'pass', 'no new areas to note');
    return;
  }

  // Decide staging eligibility BEFORE the append. Afterwards the file is dirty by
  // definition — that is the edit we just made — so asking afterwards would always
  // answer "has unstaged edits" and never stage anything.
  const staging = await shouldStageBriefing(cwd);

  // Rendered outside the lock: a scan reads, and holding an exclusive lock across
  // a whole-repository read would serialise unrelated commits for no benefit. A
  // failed scan degrades to a name-based description rather than failing a commit.
  const facts = await scanRepo(cwd).catch(() => null);

  const outcome = await withLock(
    cwd,
    async () => {
      // Re-read under the lock: another writer may have appended in between.
      const fresh = await readFile(agentsPath, 'utf8');
      const stillMissing = missing.filter((unit) => !coversUnit(fresh, unit));
      if (stillMissing.length === 0) return { added: [], alreadyCovered: missing };

      const start = fresh.indexOf(AUTO_START) + AUTO_START.length;
      const end = fresh.indexOf(AUTO_END);
      if (start < AUTO_START.length || end === -1 || end < start) {
        return { added: [], malformed: true };
      }

      const existingLines = fresh
        .slice(start, end)
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      const rendered = stillMissing.map((unit) => lineForUnit(unit, facts)).join('\n');
      const appended =
        fresh.slice(0, start) + '\n' + rendered + '\n' + fresh.slice(end);
      await writeFile(agentsPath, appended, 'utf8');

      return {
        added: stillMissing,
        total: existingLines.length + stillMissing.length,
      };
    },
    {
      reason: 'append new-area notes to AGENTS.md',
      onBusy: (holder) => {
        console.log(`  ! ${AGENTS_FILE} is locked by ${holder}; skipped the update.`);
      },
    },
  );

  if (!outcome.ok) {
    record('AGENTS.md update', 'skip', `locked by ${outcome.holder}`);
    return;
  }

  const { added: appended, total, alreadyCovered, malformed } = outcome.value;
  if (malformed) {
    record('AGENTS.md update', 'skip', 'malformed naso:auto block — fix by hand');
    return;
  }
  if (appended.length === 0) {
    record('AGENTS.md update', 'pass', `${alreadyCovered.length} already covered`);
    return;
  }

  console.log(`\n  ${AGENTS_FILE}: noted ${appended.length} new area(s) under Project Structure:`);
  for (const unit of appended) console.log(`    ${unit}`);

  // Stage the briefing so the note lands in the commit that introduced the area,
  // rather than being left behind as an unstaged modification the next commit
  // sweeps up by accident.
  if (staging.stage) {
    const add = await run('git', ['add', '--', AGENTS_FILE], { cwd });
    if (add.ok) {
      console.log(`  Staged ${AGENTS_FILE} so the note rides along with this commit.`);
    } else {
      console.log(`  Could not stage ${AGENTS_FILE}; the note is left unstaged.`);
    }
  } else {
    console.log(
      `  Left ${AGENTS_FILE} unstaged (${staging.reason}). The note is on disk but will not\n` +
        '  be part of this commit.',
    );
  }

  if (total > AUTO_LINE_WARN_THRESHOLD) {
    console.log(
      `  ! The auto block now holds ${total} lines, past ${AUTO_LINE_WARN_THRESHOLD}. That is a\n` +
        '    file inventory rather than a briefing. Fold the entries into prose and prune it.',
    );
  }

  record('AGENTS.md update', 'pass', `${appended.length} line(s) appended`);
}

/**
 * Staged decision records: refuse one that cannot be read as a decision, and refresh the
 * list in AGENTS.md so it lands in the same commit.
 *
 * Only structure blocks a commit — a record with no status or title is not a decision yet.
 * Everything that may simply be stale (no source, an old proposal) is the audit's job,
 * because a hook that refused those would refuse every commit in a repository with old
 * ADRs.
 */
async function checkDecisionRecords(cwd, stagedFiles, { append }) {
  const { dir } = await decisionsDir(cwd);
  const records = stagedFiles.filter((file) => file.startsWith(`${dir}/`) && /\.md$/i.test(file) && !/\/(?:readme|index|template)[^/]*$/i.test(file));
  if (records.length === 0) return;

  const problems = [];
  for (const file of records) {
    const text = await readFile(path.join(cwd, file), 'utf8').catch(() => null);
    if (text === null) continue;
    const record = parseDecision(file, text);
    if (!record.status) problems.push(`${record.id}: no status`);
    if (!/^#\s+\S/m.test(text)) problems.push(`${record.id}: no title`);
  }
  if (problems.length > 0) {
    record('Decision records', 'fail', problems.join('; '));
    return;
  }
  record('Decision records', 'pass', `${records.length} staged`);
  if (!append) return;

  // The list is part of the records being committed, so it is staged with them — unless
  // somebody has their own unstaged edits in it, which are not this hook's to commit.
  const index = indexFileOf(dir);
  const dirty = (await run('git', ['diff', '--quiet', '--', index], { cwd })).code !== 0;
  const { outcome } = await syncDecisionIndex(cwd);
  if (!['created', 'updated', 'appended'].includes(outcome)) return;
  if (dirty) {
    console.log(`  Refreshed ${index}; left it unstaged, because it already had edits of yours.`);
    return;
  }
  await run('git', ['add', '--', index], { cwd });
  console.log(`  Refreshed ${index} and staged it with this commit.`);
}

/**
 * A handoff whose NOW has outgrown its cap. A warning and never a refusal: the handoff is
 * notes, and a commit is not the moment to make somebody tidy them. It names the command
 * that fixes it. No handoff, no row: most commits have nothing to say about it.
 */
async function checkHandoff(cwd) {
  const located = await locateHandoff(cwd).catch(() => null);
  const text = located ? await readFile(located.file, 'utf8').catch(() => null) : null;
  if (text === null) return;
  const lines = nowLineCount(text);
  if (lines > NOW_CAP) {
    record('Handoff', 'warn', `NOW is ${lines} lines, over its cap of ${NOW_CAP}; run: ${nasoCommand()} handoff trim`);
  }
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

async function runSecrets(cwd, staged, prefixes, strictScope) {
  const paths = await changedPaths(cwd, staged);

  if (paths === null) {
    record('Secrets', 'fail', 'could not read git status — is this a git repository?');
    return false;
  }

  const settings = staged ? await gateConfig(cwd) : { committedEnvFiles: new Set(), problems: [] };
  for (const problem of settings.problems) {
    console.log(`## ${problem}\n`);
    record('Secrets config', 'warn', problem);
  }

  const { blocks, envFiles, testWarnings } = await scanSecrets(cwd, paths, staged, settings.committedEnvFiles);

  if (blocks.length > 0) {
    console.log('## BLOCKING — high-confidence secret rule match\n');
    for (const b of blocks) {
      console.log(`- ${b.line ? `${b.path}:${b.line}` : b.path}  ${b.rule}`);
    }
    console.log(
      'Next: unstage the file and move the value to a deployment secret store.\n' +
        '      Path and rule only are shown; the matched text is never printed.\n',
    );
    if (blocks.some((b) => b.rule === 'ENV_FILE')) {
      console.log(
        'An env file your team commits on purpose can be listed in .naso/config.json as\n' +
          '"secrets": { "committedEnvFiles": ["<path>"] }; its added lines are then checked instead.\n',
      );
    }
    record('Secrets', 'fail', `${blocks.length} blocking finding(s)`);
  } else {
    const read = envFiles.length > 0 ? `, ${plural(envFiles.length, 'committed env file')} read line by line` : '';
    record('Secrets', 'pass', `${plural(paths.length, 'path')} checked${read}`);
  }

  if (testWarnings.length > 0) {
    console.log('\n## Token or URL password in a test file (warn only)');
    for (const w of testWarnings) console.log(`- ${w.path}:${w.line}  ${w.rule}`);
    console.log('Next: confirm it is signed with a test key or made up. A real one belongs in a secret store.\n');
    record('Secrets in tests', 'warn', `${testWarnings.length} line(s)`);
  }

  for (const { guidance, files } of await secretWarnings(paths)) {
    console.log(`\n## ${guidance.title}`);
    for (const file of files) console.log(`- ${file}`);
    console.log(`Next: ${guidance.next}\n`);
    record(guidance.title, 'warn', `${files.length} path(s)`);
  }

  const outside = prefixes ? outOfScopePaths(paths, prefixes) : [];
  if (outside.length > 0) {
    console.log('## Out-of-scope paths changed');
    for (const file of outside) console.log(`- ${file}`);
    console.log(
      `Next: only paths under ${prefixes.join(', ')} were in scope. Split unrelated work into ` +
        'its own commit.\n',
    );
    if (strictScope) {
      record('Scope', 'fail', `${outside.length} out-of-scope path(s), strict scope is on`);
    } else {
      record('Scope', 'warn', `${outside.length} out-of-scope path(s) (warn-only)`);
    }
  } else if (prefixes) {
    record('Scope', 'pass', `everything changed is under ${prefixes.join(', ')}`);
  } else {
    record('Scope', 'skip', 'no scope configured — set NASO_SCOPE to enable this check');
  }

  return blocks.length === 0 && !(outside.length > 0 && strictScope);
}

async function runStaged(cwd, pkg, pm, { append, prefixes, strictScope }) {
  // Secrets and scope first: they are the findings a person must act on before
  // anything else, and running them first means a leaked key is reported before
  // a slow lint has a chance to bury it.
  await runSecrets(cwd, true, prefixes, strictScope);

  const stagedFiles = await getStagedFiles(cwd);

  if (stagedFiles.length === 0) {
    record('Format', 'skip', 'no staged files');
    record('Lint', 'skip', 'no staged files');
  } else {
    const hasPrettier =
      (await allExisting(cwd, PRETTIER_CONFIG_CANDIDATES)).length > 0 || Boolean(pkg?.prettier);

    if (!hasPrettier) {
      record('Format', 'skip', 'no prettier configuration found');
    } else if (!(await hasLocalBin(cwd, 'prettier'))) {
      record('Format', 'skip', 'prettier is configured but not installed locally');
    } else {
      const [cmd, args] = pmExecCommand(pm, 'prettier', [
        '--check',
        '--ignore-unknown',
        ...stagedFiles,
      ]);
      await runStep('Format', cmd, args, cwd);
    }

    const lintable = stagedFiles.filter((f) => /\.(js|jsx|ts|tsx|mjs|cjs|vue|svelte)$/.test(f));
    if (!pkg?.scripts?.lint || !(await hasLocalBin(cwd, 'eslint'))) {
      record('Lint', 'skip', 'no "lint" script or eslint is not installed locally');
    } else if (lintable.length === 0) {
      record('Lint', 'skip', 'no staged files with a lintable extension');
    } else {
      const [cmd, args] = pmExecCommand(pm, 'eslint', lintable);
      await runStep('Lint', cmd, args, cwd);
    }
  }

  await checkBranchName(cwd);
  await checkBriefingHealth(cwd);

  if (append) {
    await appendBriefingNotes(cwd);
  } else {
    record('AGENTS.md update', 'skip', '--no-append');
  }
  await checkDecisionRecords(cwd, stagedFiles, { append });
  await checkHandoff(cwd);

  printSummary();
}

async function runFull(cwd, pkg, pm, { prefixes, strictScope }) {
  const scripts = pkg.scripts ?? {};

  await runSecrets(cwd, false, prefixes, strictScope);

  if (scripts.lint) {
    const [cmd, args] = pmRunCommand(pm, 'lint');
    await runStep('Lint', cmd, args, cwd);
  } else {
    record('Lint', 'skip', 'no "lint" script in package.json');
  }

  // Prefer the project's own "typecheck" script — it may wrap tsc with required
  // pre-steps (codegen, migrations). Fall back to a bare `tsc --noEmit` only when
  // the project has not defined one.
  const hasTsconfig = await pathExists(path.join(cwd, 'tsconfig.json'));
  if (scripts.typecheck) {
    const [cmd, args] = pmRunCommand(pm, 'typecheck');
    await runStep('TypeScript', cmd, args, cwd);
  } else if (/^\s*tsc(?:\s+(?:--noEmit|-p\s+\S+|--project\s+\S+))*\s*$/.test(String(scripts.lint ?? '')) && /--noEmit/.test(scripts.lint)) {
    // A "lint" that is `tsc --noEmit` already ran above; running tsc again doubles the slowest
    // step and reports the same errors twice.
    record('TypeScript', 'skip', 'the "lint" script is the type-check');
  } else if (hasTsconfig && (await hasLocalBin(cwd, 'tsc'))) {
    const [cmd, args] = pmExecCommand(pm, 'tsc', ['--noEmit']);
    await runStep('TypeScript', cmd, args, cwd);
  } else {
    record('TypeScript', 'skip', hasTsconfig ? 'tsc is not installed locally' : 'no tsconfig.json');
  }

  if (scripts.test) {
    const [cmd, args] = pmRunCommand(pm, 'test');
    await runStep('Tests', cmd, args, cwd);
  } else {
    record('Tests', 'skip', 'no "test" script in package.json');
  }

  const hasPrettier =
    (await allExisting(cwd, PRETTIER_CONFIG_CANDIDATES)).length > 0 || Boolean(pkg.prettier);
  if (!hasPrettier) {
    record('Format', 'skip', 'no prettier configuration found');
  } else if (!(await hasLocalBin(cwd, 'prettier'))) {
    record('Format', 'skip', 'prettier is configured but not installed locally');
  } else {
    const [cmd, args] = pmExecCommand(pm, 'prettier', ['--check', '.']);
    await runStep('Format', cmd, args, cwd);
  }

  await checkBriefingHealth(cwd);

  printSummary();
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  console.log(`NASO validate

Usage:
  ${nasoCommand()} validate [dir]                          full run: secrets, lint, types, tests, format
  ${nasoCommand()} validate [dir] --staged                  the pre-commit gate
  ${nasoCommand()} validate [dir] --staged --no-append      same, without touching AGENTS.md
  ${nasoCommand()} validate [dir] --scope src,docs          refuse work outside those prefixes
  ${nasoCommand()} validate [dir] --strict                  turn scope warnings into a refusal

Environment:
  NASO_SCOPE=src,docs         same as --scope
  NASO_SCOPE_STRICT=1         same as --strict

Exit codes: 0 all blocking checks passed, 1 otherwise.
Support: ${SUPPORT_EMAIL}`);
}

export async function main(argv = process.argv.slice(2)) {
  const { flags, values, positional } = parseArgs(argv);

  if (flags.has('help') || flags.has('h')) {
    usage();
    return;
  }

  const staged = flags.has('staged');
  const cwd = path.resolve(positional[0] ?? process.cwd());

  if (!(await pathExists(cwd))) {
    console.error(`naso-dev validate: target directory does not exist: ${cwd}`);
    process.exitCode = 1;
    return;
  }

  const prefixes = resolveScope(values.get('scope') ?? null, process.env.NASO_SCOPE);
  const strictScope = flags.has('strict') || process.env.NASO_SCOPE_STRICT === '1';

  console.log(`# NASO Validate (${staged ? 'staged' : 'full'}) — ${cwd}`);
  console.log(`Scope: ${prefixes ? prefixes.join(', ') : 'not set (scope check skipped)'}\n`);

  const pkg = await readJSONFile(path.join(cwd, 'package.json'));

  if (!pkg) {
    // No package.json: not a JS/TS project. The secret, scope and briefing checks
    // are language-neutral, so they still run — they are the useful signal here.
    if (staged) {
      await runSecrets(cwd, true, prefixes, strictScope);
      record('Format', 'skip', 'no package.json — nothing to validate for a JS/TS project');
      record('Lint', 'skip', 'no package.json — nothing to validate for a JS/TS project');
      await checkBranchName(cwd);
      await checkBriefingHealth(cwd);
      if (flags.has('no-append')) {
        record('AGENTS.md update', 'skip', '--no-append');
      } else {
        await appendBriefingNotes(cwd);
      }
    } else {
      await runSecrets(cwd, false, prefixes, strictScope);
      await checkBriefingHealth(cwd);
      console.log('\nNo package.json found — nothing to validate for a JS/TS project.');
    }
    printSummary();
    return;
  }

  // The manager's *name*. detectPackageManager returns { name, source, evidence }, and
  // pmRunCommand / pmExecCommand switch on a string — handing them the object fell
  // through to npm and npx in every repository, pnpm, yarn and bun alike.
  const pm = (await detectPackageManager(cwd, pkg)).name;

  if (staged) {
    await runStaged(cwd, pkg, pm, {
      append: !flags.has('no-append'),
      prefixes,
      strictScope,
    });
  } else {
    // The scope main() resolved from --scope / --strict and the environment — the full
    // run used to re-read only the environment and silently drop the flags.
    await runFull(cwd, pkg, pm, { prefixes, strictScope });
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`naso-dev validate: unexpected error — ${err?.stack ?? err}`);
    console.error(`Support: ${SUPPORT_EMAIL}`);
    process.exitCode = 1;
  });
}
