// Shared zero-dependency helpers for the NASO tools in this directory.
// Built entirely on Node.js core modules — no npm packages.

import { access, readFile, readdir, constants } from 'node:fs/promises';
import { realpathSync, readFileSync, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Does a path exist on disk? */
export async function pathExists(targetPath) {
  try {
    await access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Read and parse a JSON file. Returns null if missing or invalid. */
export async function readJSONFile(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Return every candidate filename that exists directly under cwd. */
export async function allExisting(cwd, candidates) {
  const found = [];
  for (const name of candidates) {
    if (await pathExists(path.join(cwd, name))) found.push(name);
  }
  return found;
}

/**
 * Run a command safely (array args, no shell interpolation).
 * By default captures stdout/stderr. Pass { inherit: true } to stream
 * output directly to the parent process instead (useful for lint/test/tsc).
 * Never throws — command failures and spawn errors both resolve normally.
 */
/** An environment variable by name, in any case: Windows has `Path`, not `PATH`. */
function envValue(env, name) {
  const key = Object.keys(env ?? {}).find((candidate) => candidate.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function isFileSync(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** What cmd.exe reads as syntax outside quotes. Escaped with ^, quotes included. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * The program part of a cmd.exe line: every metacharacter escaped with ^, no quotes. A
 * folder called "a&b" would otherwise end the command at the &.
 */
export function escapeCommand(file) {
  return String(file).replace(CMD_META, '^$1');
}

/**
 * One argument for a cmd.exe line, escaped the way cross-spawn does (https://qntm.org/cmd).
 *
 * First quoted for the program's own parser (MSVCRT rules): backslashes before a quote or
 * at the end are doubled, and an inner quote becomes \". Then every metacharacter, the
 * quotes too, gets a ^, so cmd.exe reads none of it as syntax: no &, |, < or > can start a
 * command and no %NAME% is expanded. Escaped quotes also mean cmd.exe never enters a
 * quoted state where ^ would stop working.
 *
 * `twice` escapes again, for a shim that passes %* on to another program (passesArgsOn):
 * cmd.exe parses the line once to start the shim and again when the shim runs its own line.
 */
export function escapeArgument(arg, twice = false) {
  let quoted = String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  quoted = `"${quoted}"`.replace(CMD_META, '^$1');
  return twice ? quoted.replace(CMD_META, '^$1') : quoted;
}

/** Package managers whose Windows .cmd shim hands %* to node. */
const ARG_FORWARDING_SHIMS = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'bun', 'bunx', 'corepack']);

/**
 * Whether a .cmd re-parses its arguments by passing %* on to another program, so cmd.exe
 * reads them a second time and they need escaping twice. True for the package-manager
 * shims and for every node_modules\\.bin shim (cross-spawn's rule). A plain .cmd is escaped
 * once: escaping it twice would hand it literal carets.
 */
export function passesArgsOn(file) {
  const normal = String(file).replace(/\//g, '\\');
  if (/node_modules\\\.bin\\[^\\]+\.cmd$/i.test(normal)) return true;
  return /\.cmd$/i.test(normal) && ARG_FORWARDING_SHIMS.has(path.win32.basename(normal, path.win32.extname(normal)).toLowerCase());
}

/**
 * How to start `cmd` on this platform: `{ cmd, args, shell, verbatim }` for spawn.
 *
 * Off Windows it is the command as given, with no shell. On Windows the command is looked
 * up on Path in PATHEXT order, as cmd.exe would. An .exe runs directly and nothing reads
 * its arguments but the program. A .cmd or .bat (npm, npx, pnpm, yarn, bun) cannot: Node
 * 18.20.2, 20.12.2 and 21.7.3 and later refuse to spawn one without a shell (EINVAL), after
 * CVE-2024-27980. Quoting alone is not enough there, because cmd.exe still reads %, ^, &,
 * |, <, >, ( ) and quotes as syntax. So NASO runs `%ComSpec% /d /s /c "<line>"` itself,
 * with every part escaped (escapeCommand, escapeArgument) and `windowsVerbatimArguments`
 * so Node adds no quoting of its own. /d skips AutoRun commands from the registry. A
 * command not found is left as it is, for spawn to report the way it always has.
 */
export function spawnPlan(cmd, args = [], { platform = process.platform, env = process.env, isFile = isFileSync } = {}) {
  const asIs = { cmd, args, shell: false, verbatim: false };
  if (platform !== 'win32') return asIs;
  const win = path.win32;
  const exts = String(envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = exts.some((ext) => cmd.toUpperCase().endsWith(ext.toUpperCase()));
  const names = hasExt ? [cmd] : exts.map((ext) => `${cmd}${ext}`);
  const dirs = /[\\/]/.test(cmd) ? [''] : String(envValue(env, 'PATH') ?? '').split(';').filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? win.join(dir, name) : name;
      if (!isFile(candidate)) continue;
      if (/\.(cmd|bat)$/i.test(candidate)) {
        const twice = passesArgsOn(candidate);
        const line = [escapeCommand(candidate), ...args.map((arg) => escapeArgument(arg, twice))].join(' ');
        return { cmd: envValue(env, 'COMSPEC') || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], shell: false, verbatim: true };
      }
      return { cmd: candidate, args, shell: false, verbatim: false };
    }
  }
  return asIs;
}

export function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      const plan = spawnPlan(cmd, args);
      child = spawn(plan.cmd, plan.args, {
        cwd: opts.cwd ?? process.cwd(),
        stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        shell: plan.shell,
        windowsVerbatimArguments: plan.verbatim,
        env: process.env,
      });
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(err?.message ?? err) });
      return;
    }

    let stdout = '';
    let stderr = '';

    if (!opts.inherit) {
      child.stdout?.on('data', (chunk) => (stdout += chunk));
      child.stderr?.on('data', (chunk) => (stderr += chunk));
    }

    child.on('error', (err) => {
      resolve({ ok: false, code: -1, stdout, stderr: String(err?.message ?? err) });
    });

    child.on('close', (code) => {
      resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
    });
  });
}

const KNOWN_PACKAGE_MANAGERS = ['npm', 'yarn', 'pnpm', 'bun'];

/** Lockfile name → manager, most specific first. Two lockfiles is a broken repo, not a choice. */
const LOCKFILE_MANAGERS = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

/**
 * The manager a packageManager field names, unless the lockfiles contradict it.
 *
 * `exists(file)` answers for the repository root. A field whose manager has no lockfile
 * while another manager's lockfile is there was never adopted: in the field a pnpm pin sat
 * over a maintained package-lock.json, every doc said npm, and the briefing said pnpm.
 * Returns `{ name, overruledBy }`, where overruledBy is the lockfile that wins, or null.
 */
function fieldManager(field, exists) {
  const name = KNOWN_PACKAGE_MANAGERS.find((pm) => String(field ?? '').startsWith(`${pm}@`)) ?? null;
  if (!name) return null;
  const own = LOCKFILE_MANAGERS.filter(([, pm]) => pm === name).some(([file]) => exists(file));
  const other = own ? null : LOCKFILE_MANAGERS.find(([file, pm]) => pm !== name && exists(file));
  return { name, overruledBy: other ? { file: other[0], name: other[1] } : null };
}

// ---------------------------------------------------------------------------
// The branch-name convention the repository wrote down
// ---------------------------------------------------------------------------

const CONTRIBUTING_FILES = ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md'];

const TICKET_PLACEHOLDER = /key|ticket|issue|jira/i;
const NUMBER_PLACEHOLDER = /^(?:n|num|number|id|\d+)$/i;

/**
 * A branch template as a regex. Most placeholders match one or more characters other than a
 * slash. A ticket placeholder (`<KEY>`, `<JIRA-KEY>`, `<ticket>`) matches an uppercase key,
 * `SCRUM` before a number placeholder and `SCRUM-142` otherwise. A number placeholder (`<n>`)
 * matches digits. With every placeholder free, `<type>/<JIRA-KEY>-<short-name>` passed
 * `local/preview-1121-0104`, which has no key in it.
 */
export function branchTemplateRegex(template) {
  const parts = template.split(/(<[^>]+>)/).filter((part) => part !== '');
  const name = (part) => /^<([^>]+)>$/.exec(part)?.[1] ?? null;
  const pattern = parts
    .map((part, i) => {
      const placeholder = name(part);
      if (placeholder === null) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (NUMBER_PLACEHOLDER.test(placeholder)) return '\\d+';
      if (TICKET_PLACEHOLDER.test(placeholder)) {
        const numberFollows = parts[i + 1] === '-' && NUMBER_PLACEHOLDER.test(name(parts[i + 2] ?? '') ?? '');
        return numberFollows ? '[A-Z][A-Z0-9]*' : '[A-Z][A-Z0-9]*-\\d+';
      }
      return '[^/\\s]+';
    })
    .join('');
  return new RegExp(`^${pattern}$`);
}

/**
 * The branch pattern a contributing guide states, as `{ source, text, regex }`, or null.
 *
 * Read from a backticked template with placeholders on a line about branches:
 * `<type>/<KEY>-<n>-<slug>`. Placeholders match as `branchTemplateRegex` says; everything
 * else is literal. A guide with examples only and no template gives
 * nothing, because an example does not say which of its parts are fixed. The gate used to
 * accept any `x/y`, which passed every branch a team's own rule would have rejected.
 */
export async function documentedBranchPattern(cwd) {
  for (const source of CONTRIBUTING_FILES) {
    const text = await readFile(path.join(cwd, source), 'utf8').catch(() => null);
    if (text === null) continue;
    const lines = text.split('\n');
    let heading = '';
    for (const [index, line] of lines.entries()) {
      if (/^#+\s/.test(line)) heading = line;
      if (!/branch/i.test(line) && !/branch/i.test(heading)) continue;
      for (const match of line.matchAll(/`([^`\s]*<[^`\s]+>[^`\s]*)`/g)) {
        const template = match[1];
        if (!template.includes('/')) continue;
        const exceptions = branchExceptions(lines, index, template);
        const main = branchTemplateRegex(template);
        const regex = exceptions.length === 0 ? main : new RegExp(`(?:${[main, ...exceptions.map((entry) => entry.regex)].map((re) => re.source).join(')|(?:')})`);
        return { source, text: template, regex, exceptions: exceptions.map((entry) => entry.text) };
      }
    }
  }
  return null;
}

/** `hotfix/vX.Y.Z`: a branch written with a version template rather than `<placeholders>`. */
const VERSION_BRANCH = /^[\w.-]+\/[\w.-]*?[vV]?X\.Y(?:\.Z)?[\w.-]*$/;

/**
 * The other branch templates the same rule allows: on the template's line, and on the lines
 * after it up to the next heading or blank line, a backticked branch with placeholders or a
 * version template (`hotfix/vX.Y.Z`). Without them the gate warned on every hotfix branch
 * the guide itself allowed.
 */
function branchExceptions(lines, index, template) {
  const found = [];
  for (let i = index; i < lines.length; i++) {
    const line = lines[i];
    if (i > index && (/^#+\s/.test(line) || line.trim() === '')) break;
    for (const match of line.matchAll(/`([^`\s]+)`/g)) {
      const token = match[1];
      if (token === template || !token.includes('/') || found.some((entry) => entry.text === token)) continue;
      if (/<[^>]+>/.test(token)) found.push({ text: token, regex: branchTemplateRegex(token) });
      else if (VERSION_BRANCH.test(token)) {
        const pattern = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/X\\\.Y(\\\.Z)?/, (_, z) => `\\d+\\.\\d+${z ? '\\.\\d+' : ''}`);
        found.push({ text: token, regex: new RegExp(`^${pattern}$`) });
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// How to run NASO itself, in this repository's package manager
// ---------------------------------------------------------------------------

let nasoTarget = null;

/** The repository the printed commands are for; null means the working directory. */
export function setNasoTarget(dir) {
  nasoTarget = dir ? path.resolve(dir) : null;
}

const readSync = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/**
 * The package manager this repository uses, read synchronously, for printing commands.
 *
 * Same order as detectPackageManager — the packageManager field, then a lockfile — and then
 * the manager that launched this process, from npm_config_user_agent (`pnpm dlx`, `bunx`
 * and `yarn dlx` set it too). Synchronous and uncached on purpose: it is read where a
 * command is printed, and the answer changes mid-run when setup records the dev dependency.
 */
function runnerFacts() {
  const dir = nasoTarget ?? process.cwd();
  let pkg = null;
  try {
    pkg = JSON.parse(readSync(path.join(dir, 'package.json')) ?? 'null');
  } catch {
    pkg = null;
  }
  const field = String(pkg?.packageManager ?? '');
  const pinned = fieldManager(field, (file) => existsSync(path.join(dir, file)));
  let pm = pinned ? (pinned.overruledBy?.name ?? pinned.name) : null;
  if (!pm) pm = LOCKFILE_MANAGERS.find(([file]) => existsSync(path.join(dir, file)))?.[1] ?? null;
  if (!pm) {
    const agent = String(process.env.npm_config_user_agent ?? '').split('/')[0];
    pm = KNOWN_PACKAGE_MANAGERS.includes(agent) ? agent : 'npm';
  }
  const installed = Boolean(pkg?.devDependencies?.['naso-dev'] || pkg?.dependencies?.['naso-dev']);
  // Yarn 1 has no `dlx`. Berry announces itself with .yarnrc.yml or a yarn@2+ pin.
  const berry = existsSync(path.join(dir, '.yarnrc.yml')) || /^yarn@(?:[2-9]|\d{2})/.test(field);
  return { pm, installed, berry };
}

/**
 * The command a person types to run NASO here: `npx naso-dev`, `pnpm exec naso-dev`...
 *
 * Installed, each manager runs the local copy with its own short form. Not installed, it
 * needs the manager's one-off runner — and yarn 1 has none, so npx stands in, since a
 * machine with yarn 1 has npm. A version (`latest`) always means fetching, so it is
 * always the one-off form.
 */
export function nasoCommand({ version = null } = {}) {
  const { pm, installed, berry } = runnerFacts();
  const spec = version ? `naso-dev@${version}` : 'naso-dev';
  const local = installed && !version;
  switch (pm) {
    case 'pnpm':
      return local ? 'pnpm exec naso-dev' : `pnpm dlx ${spec}`;
    case 'yarn':
      return local ? 'yarn naso-dev' : berry ? `yarn dlx ${spec}` : `npx ${spec}`;
    case 'bun':
      return `bunx ${spec}`;
    default:
      return `npx ${spec}`;
  }
}

/** Commands a block may tell agents to run, and the naso-dev version that added each. */
export const COMMAND_SINCE = { handoff: '1.6.0', lesson: '1.6.0', lessons: '1.6.0', claude: '1.6.0', stats: '1.6.0', agents: '2.0.0', workspace: '2.0.0' };

/**
 * The command for one subcommand, as this repository can run it. Where package.json pins a
 * naso-dev older than the subcommand, plain \`npx naso-dev\` resolves the pin and answers
 * "unknown command", so the version that has it is named. \`facts\` carries \`nasoPin\` (the
 * pinned version, or null) and \`nasoVersion\` (this tool's).
 */
export function nasoCommandFor(name, { nasoPin = null, nasoVersion = null } = {}) {
  const since = COMMAND_SINCE[name];
  const behind = since && nasoPin && nasoVersion && /^\d+\.\d+\.\d+/.test(nasoPin) && compareVersions(nasoPin, since) < 0;
  return `${nasoCommand(behind ? { version: nasoVersion } : {})} ${name}`;
}

/** The command that records the latest naso-dev as a dev dependency, in this manager. */
export function nasoUpgradeCommand() {
  const { pm } = runnerFacts();
  return {
    pnpm: 'pnpm add --save-dev naso-dev@latest',
    yarn: 'yarn add --dev naso-dev@latest',
    bun: 'bun add --dev naso-dev@latest',
  }[pm] ?? 'npm install --save-dev naso-dev@latest';
}

/**
 * Which package manager CI installs with, as a last resort before guessing.
 *
 * Only reached when the manifest declares nothing and no lockfile is committed — which
 * happens in exactly the repositories where getting it wrong is most annoying, because a
 * team that standardises on one manager usually says so in the same file everyone else
 * copied from. Order is explicit-then-implicit: `pnpm/action-setup` is a deliberate choice,
 * `npm ci` is often just the default nobody edited.
 */
export async function packageManagerFromCI(cwd) {
  const dir = path.join(cwd, '.github', 'workflows');
  const names = await readdir(dir).catch(() => []);
  const text = (
    await Promise.all(
      names
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => readFile(path.join(dir, name), 'utf8').catch(() => '')),
    )
  ).join('\n');

  if (text === '') return null;
  if (/pnpm\/(?:action-setup|version)|(?:^|\W)pnpm\s+(?:install|run|--filter)\b/i.test(text)) {
    return { name: 'pnpm', source: 'ci', evidence: 'pnpm in .github/workflows' };
  }
  if (/\byarn\s+(?:install|run|add)\b|\byarn\b/.test(text)) {
    return { name: 'yarn', source: 'ci', evidence: 'yarn in .github/workflows' };
  }
  if (/\bbun\s+(?:install|run)\b|\bbunx\b/.test(text)) {
    return { name: 'bun', source: 'ci', evidence: 'bun in .github/workflows' };
  }
  if (/\bnpm\s+(?:ci|install|run)\b/.test(text)) {
    return { name: 'npm', source: 'ci', evidence: 'npm in .github/workflows' };
  }
  return null;
}

/**
 * Which package manager this repository uses, and how we know.
 *
 * Three sources in descending authority, and `source` travels with the answer because
 * "packageManager: pnpm@9.1.0" and "a pnpm-lock.yaml nobody has opened since" are not the
 * same claim and the briefing should not present them as one:
 *
 *   field  package.json `packageManager` — corepack pinned it, which is a decision
 *   lock   a committed lockfile — the manager that actually produced node_modules
 *   ci     the workflow file — weaker, but better than assuming npm
 *
 * The npm fallback is not a guess in the dangerous sense: `npm run <script>` is valid in
 * every manager, so a wrong default produces a command that works, just with an extra
 * lockfile nobody asked for. It is still reported as `default` rather than `lock`, so the
 * briefing can say so.
 */
export async function detectPackageManager(cwd, pkg) {
  if (pkg?.packageManager) {
    const present = new Set();
    for (const [file] of LOCKFILE_MANAGERS) if (await pathExists(path.join(cwd, file))) present.add(file);
    const pinned = fieldManager(pkg.packageManager, (file) => present.has(file));
    if (pinned?.overruledBy) {
      const ownLock = LOCKFILE_MANAGERS.find(([, pm]) => pm === pinned.name)[0];
      return {
        name: pinned.overruledBy.name,
        source: 'lock',
        evidence: `${pinned.overruledBy.file}; package.json "packageManager" names ${pinned.name}, but there is no ${ownLock}`,
      };
    }
    if (pinned) {
      return { name: pinned.name, source: 'field', evidence: `package.json "packageManager": ${pkg.packageManager}` };
    }
  }

  for (const [file, name] of LOCKFILE_MANAGERS) {
    if (await pathExists(path.join(cwd, file))) {
      return { name, source: 'lock', evidence: file };
    }
  }

  const fromCI = await packageManagerFromCI(cwd);
  if (fromCI) return fromCI;

  return pkg
    ? { name: 'npm', source: 'default', evidence: 'no packageManager field, no lockfile' }
    : { name: 'npm', source: 'none', evidence: 'no package.json, no lockfile' };
}

/** The copy-pasteable form of `pmRunCommand`, for text in the briefing. */
export function pmRunText(pm, scriptName) {
  return `${pm} run ${scriptName}`;
}

/** Build [cmd, args] to run a package.json script via the detected package manager. */
export function pmRunCommand(pm, scriptName) {
  switch (pm) {
    case 'pnpm':
      return ['pnpm', ['run', scriptName]];
    case 'yarn':
      return ['yarn', ['run', scriptName]];
    case 'bun':
      return ['bun', ['run', scriptName]];
    case 'npm':
    default:
      return ['npm', ['run', scriptName]];
  }
}

/** Build [cmd, args] to execute a locally-installed binary via the detected package manager. */
export function pmExecCommand(pm, bin, args = []) {
  switch (pm) {
    case 'pnpm':
      return ['pnpm', ['exec', bin, ...args]];
    case 'yarn':
      return ['yarn', [bin, ...args]];
    case 'bun':
      return ['bunx', [bin, ...args]];
    case 'npm':
    default:
      return ['npx', ['--no-install', bin, ...args]];
  }
}

/** Does a locally-installed binary exist in node_modules/.bin? */
export async function hasLocalBin(cwd, bin) {
  const binName = process.platform === 'win32' ? `${bin}.cmd` : bin;
  return pathExists(path.join(cwd, 'node_modules', '.bin', binName));
}

/** Split NUL-delimited git output into fields, dropping the empty tail. */
export function splitNul(stdout) {
  return String(stdout).split('\0').filter((field) => field.length > 0);
}

/**
 * Parse `git status --porcelain -z` into { status, path, from } entries.
 *
 * `-z`, always, for two reasons. A newline-delimited status breaks on any filename
 * containing one, and git *quotes* a path with a non-ASCII character unless
 * `core.quotePath` is off — so `café/` arrives as `"caf\303\251/"`, which no command line
 * and no human can paste. NUL output is the only form where every byte of the name
 * survives, and it is unambiguous.
 *
 * A rename or copy record is `XY new\0old\0` — the destination comes first, then the
 * source in its own field. Parsing it as a line would leave the source stranded and
 * shift every record after it, which is the kind of bug that shows up as one mysterious
 * unlisted file rather than as a crash.
 */
export function parseGitStatusPorcelainZ(raw) {
  const fields = String(raw).split('\0');
  const entries = [];
  let i = 0;

  while (i < fields.length) {
    const record = fields[i++];
    if (record.length < 4) continue; // trailing empty, or a truncated tail

    const status = record.slice(0, 2);
    const filePath = record.slice(3);
    // A rename or copy consumes a second field; everything else does not.
    const from = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C'
      ? (fields[i++] ?? null)
      : null;

    entries.push({ status: status.trim() || '??', path: filePath, from });
  }

  return entries;
}

/** Paths currently staged for commit (added/copied/modified/renamed — not deleted). */
export async function getStagedFiles(cwd) {
  const res = await run(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd },
  );
  return res.ok ? splitNul(res.stdout) : [];
}

/**
 * Flags that are switches, never followed by a value.
 *
 * Declared rather than guessed. Without this list `--yes ./repo` read `./repo` as the
 * value of `--yes`, so the flag was never set and the directory was never the target —
 * and that was the exact command the flow printed for people to paste.
 */
const BOOLEAN_FLAGS = new Set([
  'yes',
  'dry-run',
  'track',
  'no-hook',
  'force',
  'why',
  'no-color',
  'no-colour',
  'color',
  'colour',
  'help',
  'version',
  'staged',
  'strict',
  'no-append',
  'list',
  'tour',
  'save-dev',
  'accept',
  'discard-edits',
  'no-ignore-files',
  'json',
  'deny',
  'hooks',
  'skills',
  'claude-deny',
  'claude-hooks',
  'claude-skills',
]);

/** Single-letter spellings, mapped to the long flag they stand for. */
const SHORT_FLAGS = new Map([
  ['y', 'yes'],
  ['h', 'help'],
  ['v', 'version'],
]);

/**
 * Minimal argv parser shared by every script's CLI.
 *
 * Supports `--flag`, `-y`, `--key=value` and `--key value`. The returned `flags` Set
 * holds switches; `values` holds the last value seen for each key, so `--scope src,docs`
 * works without a bespoke parser; `lists` holds every value seen for each key, in order,
 * for options that repeat (`--exclude a --exclude b`).
 *
 * `valued` names options that take a value in this command even though another command
 * uses them as a switch: setup's `--why` prints the rationale, decide's `--why "…"` is the
 * reason. Read as a switch there, the reason became the target directory.
 */
export function parseArgs(argv, { valued = [] } = {}) {
  const flags = new Set();
  const values = new Map();
  const lists = new Map();
  const positional = [];

  const setValue = (key, value) => {
    values.set(key, value);
    lists.set(key, [...(lists.get(key) ?? []), value]);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (/^-[A-Za-z]$/.test(arg)) {
      flags.add(SHORT_FLAGS.get(arg.slice(1)) ?? arg.slice(1));
      continue;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      setValue(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    if (BOOLEAN_FLAGS.has(body) && !valued.includes(body)) {
      flags.add(body);
      continue;
    }
    // Only treat the next token as this option's value if it isn't another flag.
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      setValue(body, next);
      i++;
    } else {
      flags.add(body);
    }
  }

  return { flags, values, lists, positional };
}

/** Every value given for a repeatable, comma-separable option, trimmed and de-duplicated. */
export function listOption(lists, key) {
  return [
    ...new Set(
      (lists.get(key) ?? [])
        .flatMap((value) => String(value).split(','))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}

// ---------------------------------------------------------------------------
// Briefing coverage
// ---------------------------------------------------------------------------

// Directories whose presence is not news about the repo's structure.
const NOISY_DIR_PATTERN =
  /^(node_modules|dist|build|out|coverage|vendor|__pycache__|target|\.venv|venv|\.next|\.nuxt|\.output|\.turbo|\.svelte-kit|\.gradle|\.idea|\.vscode|\.cache|tmp|temp|logs?)$/i;

/** Is this directory name build output or tooling rather than project structure? */
export function isNoisyDir(name) {
  return NOISY_DIR_PATTERN.test(name);
}

/**
 * Does the briefing already cover this unit?
 *
 * A plain substring test is wrong in the direction that matters. If the
 * briefing mentions `apps/web/docs/`, a naive `includes('docs/')` says a new
 * top-level `docs/` is covered — it is not, they are different areas, and the
 * briefing would tell the next agent to look in the wrong place.
 *
 * So a match only counts when the unit is not immediately preceded by a path
 * character. `[A-Za-z0-9_./-]` covers the separators and the characters that
 * can legally appear in the preceding segment, which is exactly the set of
 * cases where the match is a suffix of a longer path rather than the path
 * itself. Case-insensitive, because a briefing that says `Docs/` covers `docs/`.
 */
export function coversUnit(briefingText, unit) {
  if (!briefingText || !unit) return false;
  const needle = escapeRegExp(unit);
  // The line saying where the decisions list is names a path in docs/ without describing
  // docs/; counting it hid the area line the first `decide` should have earned.
  const text = String(briefingText)
    .split('\n')
    .filter((line) => !line.startsWith(DECISIONS_LEAD))
    .join('\n');
  return new RegExp(`(^|[^A-Za-z0-9_./-])${needle}`, 'i').test(text);
}

/** The opening words of the Decisions section's lead line in AGENTS.md; see decisions.mjs. */
export const DECISIONS_LEAD = 'Decisions the team already made are recorded one per file, with who decided and where.';

/** Escape a string for literal use inside a RegExp. */
export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Count unfilled markers in a briefing.
 *
 * TODO(fill) comes from the template; TODO(describe) is what validate.mjs
 * appends for a newly-appeared area. Both mean "an agent still owes work here".
 */
export function countTodoMarkers(text) {
  const matches = String(text ?? '').match(/TODO\((fill|describe)\)/g);
  return matches ? matches.length : 0;
}

// ---------------------------------------------------------------------------
// NASO tool identity
// ---------------------------------------------------------------------------

/** Where a human goes when the tooling does something they did not expect. */
export const SUPPORT_EMAIL = 'contactmrval@gmail.com';

/**
 * The tools this directory ships, in the order setup presents them.
 *
 * Kept as data rather than prose so `setup`, `doctor` and `guide` cannot drift
 * apart: all three read this list, so a tool that is added here appears in the
 * confirmation screen and in the diagnostics without a second edit.
 */
export const TOOLS = [
  {
    name: 'briefing',
    file: 'briefing.mjs',
    blurb: 'Scan this repository, then write or re-verify the NASO block in AGENTS.md',
  },
  {
    name: 'guide',
    file: 'guide.mjs',
    blurb: 'Read back one area — or the whole briefing — against the code',
  },
  {
    name: 'validate',
    file: 'validate.mjs',
    blurb: 'Pre-commit gate: secret blocking, scope, format, lint, briefing upkeep',
  },
  {
    name: 'doctor',
    file: 'doctor.mjs',
    blurb: 'Check Node, git, the vendored copy, the hook, the briefing and the install',
  },
  {
    name: 'refresh',
    file: 'refresh.mjs',
    blurb: 'After upgrading: re-copy the toolset, move the version stamp, reinstall the hook',
  },
  {
    name: 'setup',
    file: 'setup.mjs',
    blurb: 'The one-time install: read the repository, plan, then write on your accept',
  },
];

/** Absolute path to the `.naso` tool directory these tools live in. */
export function nasoDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * Current tool version.
 *
 * Two places, because this file runs from two places. Installed from npm the
 * VERSION file is a sibling of tooling/, and in a vendored copy it sits beside
 * this file. Reading only the first made every vendored install report 0.0.0 and
 * then warn that AGENTS.md had been written by a newer NASO — a false alarm, on
 * every repository, forever, caused by the copy nobody looked at.
 */
export async function toolVersion() {
  for (const candidate of [
    path.join(nasoDir(), 'VERSION'),
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'VERSION'),
  ]) {
    try {
      const raw = await readFile(candidate, 'utf8');
      if (raw.trim()) return raw.trim();
    } catch {
      // Try the next location.
    }
  }
  return '0.0.0';
}

/**
 * Is a human sitting at this terminal?
 *
 * Everything that can prompt checks this first. A prompt written to a
 * non-interactive stream — CI, a pipe, `npx naso-dev setup | tee log` — blocks
 * forever on input nobody can type, which is a far worse failure than refusing
 * to run and printing the same information as plain text.
 */
/**
 * A style set that does nothing.
 *
 * Lives here rather than in ui.mjs because this module gets vendored into a
 * repository and run by a pre-commit hook, and ui.mjs is not vendored. The
 * vendored modules therefore style nothing and accept a style as an argument.
 */
export const plainStyle = new Proxy(
  { enabled: false, identity: (text) => String(text) },
  {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (text) => String(text);
    },
  },
);

export function isInteractive() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Compare two dotted version strings.
 * Returns -1 / 0 / 1 so callers can use it directly.
 */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Staged content scan
// ---------------------------------------------------------------------------

/**
 * Content rules for leaked credentials. Every pattern is an unambiguous shape
 * — something that is a secret by construction, never a word that merely
 * appears near credentials. Reporting is `file:line  rule-name` only; the
 * matched text is never returned or printed, so a finding is safe to log.
 */
export const CONTENT_RULES = [
  { name: 'PEM_PRIVATE_KEY', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'AWS_ACCESS_KEY_ID', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // Paystack secret keys share Stripe's `sk_live_` and `sk_test_` prefixes, so this covers both.
  { name: 'STRIPE_SECRET_KEY', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: 'GITHUB_TOKEN', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { name: 'GITLAB_TOKEN', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { name: 'NPM_TOKEN', pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  // The prefix alone used to match, so a README that said "bot tokens start with xoxb-" could
  // not be committed. A token has numeric workspace and user ids after it.
  { name: 'SLACK_TOKEN', pattern: /\bxox[baprs]-\d{6,}-[0-9A-Za-z-]{6,}/ },
  // Firebase's client config files carry the app's API key by design, are generated, and are
  // JSON or plist, where no allow marker can go. Every mobile app commits them.
  {
    name: 'GOOGLE_API_KEY',
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/,
    skipPath: /(^|\/)(google-services[^/]*\.json|GoogleService-Info[^/]*\.plist)$/i,
  },
  // Header and payload both start `eyJ`, the base64 of `{"`: a dotted pair of those is a token.
  { name: 'JWT', test: (text) => [...text.matchAll(JWT_PATTERN)].some(([, payload]) => !isPublicJwt(payload)) },
  { name: 'SENDGRID_API_KEY', pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/ },
  // The API key SID. The account SID (`AC…`) is an identifier printed on every invoice, not a secret.
  { name: 'TWILIO_API_KEY', pattern: /\bSK[0-9a-fA-F]{32}\b/ },
  // `re_` is also how Python code names regexes: a key mixes cases and digits, an identifier does not.
  {
    name: 'RESEND_API_KEY',
    test: (text) =>
      [...text.matchAll(/\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/g)].some(
        ([key]) => /[a-z]/.test(key) && /[A-Z]/.test(key) && /\d/.test(key),
      ),
  },
  { name: 'URL_PASSWORD', test: (text) => urlCredentials(text).some(isRealUrlPassword) },
];

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g;

/**
 * A JWT meant to ship in client code: a Supabase anon key (`"role": "anon"`), or one of the
 * keys every local Supabase prints (`"iss": "supabase-demo"`). Their payload says so, so it
 * is decoded, read for those two fields and dropped; it is never printed. Every app built on
 * Supabase commits its anon key, and the dry run that tested this rule found nothing else.
 */
function isPublicJwt(payload) {
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims?.role === 'anon' || claims?.iss === 'supabase-demo';
  } catch {
    return false;
  }
}

/**
 * `scheme://user:password@host` in a line, as `{ user, password, host }`.
 * Only the password is judged; nothing here is ever printed.
 */
function urlCredentials(text) {
  return [...text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/([^\s:/@'"`<>]*):([^\s@/'"`]+)@([^\s/:'"`?#]+)/gi)].map(
    ([, user, password, host]) => ({ user, password, host }),
  );
}

/**
 * Is this URL's password a real one? Connection strings fill READMEs, compose files and CI
 * configs with `postgres:postgres@db`, `user:password@`, `${DB_PASSWORD}` and localhost, and
 * a rule that refused those would be switched off in a day. A password that is a
 * reference, a placeholder, a stock word, the user name again, or one for this machine or
 * an example domain passes.
 */
function isRealUrlPassword({ user, password, host }) {
  if (isHarmlessValue(password) || password === user) return false;
  if (/^(password|passwd|pass|pwd|secret|token|changeme|example|test|guest|admin|root)$/i.test(password)) return false;
  if (/^(%[sd]|\{.*\}|:\w+)$/.test(password)) return false;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i.test(host)) return false;
  return !/(^|\.)example\.(com|org|net)$/i.test(host);
}

/**
 * A value that cannot be a credential: nothing, a switch, a number, a duration, a
 * reference to a variable set somewhere else, or a placeholder. `${DB_PASSWORD:-hunter2}`
 * is not a reference, because its default is a value; `${DB_PASSWORD:-}` is.
 *
 * Placeholders pass because a committed env file is mostly a template for the values that
 * live elsewhere: across the `.env*` templates we sampled, `<set in vault>` and
 * `your-sentry-token` were most of what a secret name held. Refusing them would put an
 * allow marker on every such line, and a marker on every line hides the one real value.
 * The test is the whole value, not a word inside it: `hunter2-your` is a password.
 */
export function isHarmlessValue(value) {
  const v = value.trim();
  return (
    v === '' ||
    /^(true|false|yes|no|on|off)$/i.test(v) ||
    /^-?\d+(\.\d+)?$/.test(v) ||
    /^\d+(\.\d+)?\s*(ms|s|sec|m|min|h|d|w|y)$/i.test(v) ||
    /^\$\{[A-Za-z_]\w*(:?-)?\}$/.test(v) ||
    /^\$[A-Za-z_]\w*$/.test(v) ||
    isPlaceholder(v)
  );
}

// Words only, to the end: `your-sentry-token` is a placeholder, `your-a8f3kq` is a token
// someone typed after the placeholder's first word.
function isPlaceholder(v) {
  return (
    /^<[^<>]*>$/.test(v) ||
    /^your([-_ ][a-z]+)+$/i.test(v) ||
    /^(replace|change)[-_ ]?(me|with|this)([-_ ][a-z]+)*$/i.test(v) ||
    /^(x{3,}|\*{3,})$/i.test(v)
  );
}

/** Escape hatch for a line that legitimately contains a secret-shaped string. */
export const ALLOW_MARKER = 'naso-allow-secret';

export const LOCKFILE_PATTERN =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|bun\.lock|Cargo\.lock|go\.sum|composer\.lock|poetry\.lock|Pipfile\.lock|Podfile\.lock|packages\.lock\.json)$/i;

/**
 * Parse `git diff --cached -U0` into per-file added lines.
 *
 * Only added lines are considered: a secret already in history is a separate
 * (much larger) problem, and scanning context lines would re-report unchanged
 * content on every subsequent commit.
 *
 * Binary files are skipped — the hunk header for one carries no line data, so
 * they simply produce no entries.
 */
export function parseAddedLines(diffText) {
  const files = new Map();
  let current = null;
  // New-file line number of the next `+` line, seeded from the @@ hunk header.
  let nextLine = 0;

  for (const rawLine of diffText.split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (rawLine.startsWith('@@')) {
      // @@ -oldStart,oldCount +newStart,newCount @@
      const m = rawLine.match(/^@@[^@]*\+(\d+)/);
      if (m) nextLine = Number.parseInt(m[1], 10);
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      // "+++ /dev/null" means the file was deleted; nothing to scan.
      if (target === '/dev/null') {
        current = null;
        continue;
      }
      // Unquote before stripping the b/ prefix: git quotes the *whole* header
      // (`+++ "b/caf\303\251.env"`), so the prefix is inside the quotes and a
      // replace(/^b\//) on the raw line finds nothing.
      current = unquoteGitPath(target).replace(/^b\//, '');
      files.set(current, []);
      continue;
    }
    // "Binary files ... differ" — skip, no line data follows.
    if (rawLine.startsWith('Binary files ')) {
      current = null;
      continue;
    }
    if (!current || !rawLine.startsWith('+') || rawLine.startsWith('+++')) continue;

    // A `+` line is a real line in the new file at nextLine; a context or `-`
    // line still occupies a position, so advance on every non-metadata line.
    const lines = files.get(current);
    if (rawLine.startsWith('+')) {
      lines.push({ text: rawLine.slice(1), line: nextLine });
      nextLine++;
    } else if (rawLine.startsWith('-')) {
      // Deleted lines do not advance the new-file counter.
    } else {
      nextLine++;
    }
  }

  return files;
}

/**
 * Find content-rule hits across the staged diff.
 * Returns [{ path, line, rule }] — never the matched text.
 */
export function scanAddedLines(files) {
  const hits = [];
  for (const [filePath, entries] of files) {
    // Lockfiles contain hashes that trip these shapes constantly.
    if (LOCKFILE_PATTERN.test(filePath)) continue;

    for (const { text, line } of entries) {
      if (text.includes(ALLOW_MARKER)) continue;
      for (const rule of CONTENT_RULES) {
        if (rule.skipPath?.test(filePath)) continue;
        if (rule.test ? rule.test(text) : rule.pattern.test(text)) hits.push({ path: filePath, line, rule: rule.name });
      }
    }
    const account = serviceAccountLine(entries);
    if (account) hits.push({ path: filePath, line: account, rule: 'GCP_SERVICE_ACCOUNT' });
  }
  return hits;
}

/**
 * The `"type": "service_account"` line of a Google service-account key file, when the same
 * added lines also hold a private key. The PEM rule already refuses the key's line; this
 * names what the file is, since the rest of it (client email, key id) tells an attacker
 * where the key works. A template with an empty `private_key` is not a key file.
 */
function serviceAccountLine(entries) {
  const type = entries.find(({ text }) => /"type"\s*:\s*"service_account"/.test(text) && !text.includes(ALLOW_MARKER));
  if (!type) return null;
  return entries.some(({ text }) => /"private_key"\s*:\s*"[^"]/.test(text)) ? type.line : null;
}

/**
 * Turn git's C-style quoted path back into the path.
 *
 * With `core.quotePath` off — and `scanStagedContent` always passes it off — a path
 * containing a quote, a control character or a backslash is still emitted wrapped in
 * double quotes with `\nnn` octal escapes, because there is no other way to keep the
 * header parseable. Decoding is therefore not optional tidiness: without it, a file
 * genuinely named `he"llo.ts` is reported under a name that does not exist, and a
 * hit attributed to it cannot be found in an editor to be removed.
 */
export function unquoteGitPath(value) {
  const raw = String(value);
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;

  const body = raw.slice(1, -1);
  let out = '';
  // Octal escapes are bytes, not code points: `\303\251` is one character, é, and
  // decoding each escape as a code unit would hand back `Ã©`. Consecutive escapes are
  // therefore collected and decoded as UTF-8 as a group, while the literal text
  // between them is already a decoded JS string and passes straight through.
  let bytes = [];

  const flushBytes = () => {
    if (bytes.length > 0) {
      out += Buffer.from(bytes).toString('utf8');
      bytes = [];
    }
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') {
      flushBytes();
      out += ch;
      continue;
    }
    const next = body[i + 1];
    if (next >= '0' && next <= '7') {
      const octal = body.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8));
        i += 3;
        continue;
      }
    }
    flushBytes();
    if (next === 'n') { out += '\n'; i += 1; continue; }
    if (next === 't') { out += '\t'; i += 1; continue; }
    if (next === 'r') { out += '\r'; i += 1; continue; }
    if (next === '"' || next === '\\') { out += next; i += 1; continue; }
    out += next ?? '';
    i += 1;
  }
  flushBytes();
  return out;
}

/** The staged diff's added lines, per file: what every content rule reads. */
export async function stagedAddedLines(cwd) {
  // core.quotePath=false keeps `é.env` readable; unquoteGitPath handles the rest,
  // since a path with a quote or a control character is quoted whether or not you asked.
  const res = await run(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '--cached', '-U0'],
    { cwd },
  );
  return res.ok ? parseAddedLines(res.stdout) : new Map();
}

/** Run the staged-diff content scan for a repository. */
export async function scanStagedContent(cwd) {
  return scanAddedLines(await stagedAddedLines(cwd));
}

/**
 * Is this module the process entry point?
 *
 * Scripts here both export helpers (for test/naso.test.mjs to import) and run
 * main() on load. Without this guard, importing one from the test suite would
 * execute its CLI against whatever directory the test happened to run in.
 */
export function isMainModule(importMetaUrl) {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    const asUrl = fileURLToPath(importMetaUrl);
    // Compare real paths, not resolved strings. On macOS `/tmp` and `/var` are
    // symlinks: the ESM loader reports the real path in import.meta.url while
    // process.argv[1] keeps the symlinked one, so `path.resolve` alone would say a
    // vendored tool invoked from a temp directory is not the main module and it
    // would exit silently with code 0.
    const real = (p) => {
      try {
        return realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    return real(invoked) === real(asUrl);
  } catch {
    return false;
  }
}

/** Escape a string for safe single-quoted use inside a POSIX shell script. */
export function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/**
 * Normalize a path for embedding in a `#!/bin/sh` hook.
 *
 * Git for Windows runs hooks through its bundled POSIX shell, so the hook
 * script itself must stay POSIX. But the *paths* inside it may come from a
 * Windows drive (`C:\Users\Ada Lovelace\project`) where backslashes are
 * meaningful and the shell's own PATH separator rules differ. Converting to
 * forward slashes and quoting is what makes one hook body valid on both
 * platforms.
 */
export function toPosixPath(value) {
  const p = String(value);
  if (p.includes('\\')) return p.replaceAll('\\', '/');
  return p;
}

// ---------------------------------------------------------------------------
// Terminal output
// ---------------------------------------------------------------------------

// No colour, no box drawing. These tools get piped into CI logs, issue bodies and
// chat messages, and an escape sequence in a copied-paste error report helps
// nobody. Structure comes from whitespace and headings instead.

/** `# NASO <tool> — <subject>` header every tool prints first. */
export function banner(tool, subject) {
  console.log(`# NASO ${tool} — ${subject}\n`);
}

/** A titled block inside a tool's output. */
export function section(title) {
  console.log(`## ${title}`);
}

/** A status line with a fixed-width, text-only marker. */
const ICONS = { pass: 'OK  ', fail: 'FAIL', warn: 'WARN', skip: 'SKIP', info: '    ' };

export function status(kind, message) {
  console.log(`${ICONS[kind] ?? ICONS.info} ${message}`);
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

/**
 * A support request pre-filled with everything a maintainer would ask for.
 *
 * The point of a template is that the reader does not have to remember what a
 * maintainer needs. Every field here is something only the reporter's machine
 * can produce, so the reply can start with the facts instead of a questionnaire.
 */
export async function supportTemplate({ command, targetDir, version, now }) {
  const git = await gitVersionOrUnknown();

  return `Subject: NASO ${version} — setup did not behave as documented

Hi, I ran NASO setup and it did not do what the README says. Details below.

--- REPORT ---
NASO version:   ${version}
Command:        ${command}
Repository:     ${targetDir}
Date:           ${now}
Platform:       ${process.platform} ${process.arch}
Node:           ${process.version}
Git:            ${git}

--- WHAT I EXPECTED ---
(paste the step number from the README, e.g. "step 3 should write AGENTS.md")

--- WHAT HAPPENED ---
(paste the full terminal output, including any FAIL or WARN lines)

--- REPO STATE ---
  git status --porcelain : (paste the output)
  does AGENTS.md exist? : yes / no
  is .git/hooks/pre-commit installed? : yes / no

--- WHAT I TRIED ---
(e.g. re-running the command, deleting AGENTS.md first, --track flag, etc.)

--- SECRET CHECK ---
Please redact any credentials, tokens, customer names or internal URLs before
sending. Paths, versions and error output are enough to diagnose this.
`;
}

async function gitVersionOrUnknown() {
  const res = await run('git', ['--version']);
  return res.ok ? res.stdout.trim() : 'not found';
}

const RENOVATE_FILES = ['renovate.json', 'renovate.json5', '.renovaterc', '.renovaterc.json', '.github/renovate.json', '.github/renovate.json5', '.gitlab/renovate.json'];
const RENOVATE_PINS = /rangeStrategy["']?\s*:\s*["']pin["']|:pin(?:AllExceptPeerDependencies|Dependencies|DevDependencies|Versions)\b|config:js-app|":js-app"/;

/**
 * Whether this repository pins exact versions, so naso-dev is recorded as `1.5.0`, not `^1.5.0`.
 *
 * Read from what the repository says: `save-exact` in .npmrc, a Renovate config that pins,
 * or a package.json whose every dependency is already an exact version. A caret range in a
 * repository that pins is a line its own review would reject.
 */
export async function pinsExactVersions(cwd, pkg) {
  const npmrc = await readFile(path.join(cwd, '.npmrc'), 'utf8').catch(() => '');
  if (/^\s*save-exact\s*=\s*true\s*$/m.test(npmrc)) return true;
  for (const name of RENOVATE_FILES) {
    if (RENOVATE_PINS.test(await readFile(path.join(cwd, name), 'utf8').catch(() => ''))) return true;
  }
  if (pkg?.renovate && RENOVATE_PINS.test(JSON.stringify(pkg.renovate))) return true;
  const specs = Object.values({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }).filter((spec) => typeof spec === 'string');
  return specs.length >= 3 && specs.every((spec) => /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(spec));
}

/** The command that records naso-dev at exactly `version` as a dev dependency, for this package manager. */
export function exactDevInstallText(pm, version) {
  const spec = `naso-dev@${version}`;
  return {
    pnpm: `pnpm add --save-dev --save-exact ${spec}`,
    yarn: `yarn add --dev --exact ${spec}`,
    bun: `bun add --dev --exact ${spec}`,
  }[pm] ?? `npm install --save-dev --save-exact ${spec}`;
}

/**
 * The naso-dev version package.json and its npm lockfile record: `{ spec, installed }`, or
 * null when package.json does not list it. `installed` is null without a readable lockfile.
 */
export async function recordedNasoVersion(cwd) {
  const pkg = await readJSONFile(path.join(cwd, 'package.json'));
  const spec = pkg?.devDependencies?.['naso-dev'] ?? pkg?.dependencies?.['naso-dev'] ?? null;
  if (!spec) return null;
  const lock = await readJSONFile(path.join(cwd, 'package-lock.json'));
  const installed = lock?.packages?.['node_modules/naso-dev']?.version ?? null;
  return { pkg, spec, installed };
}

/**
 * What to run when package.json and the vendored toolset record different naso-dev versions.
 *
 * The direction decides the command. A toolset behind the pin is brought up with the pinned
 * version's own refresh; a toolset ahead of it means a teammate upgraded, so the pin moves,
 * because a refresh from the pinned install refuses to move the toolset back. "Run refresh
 * with the version the team uses" left the reader to guess which way to go.
 */
export function pinAdvice({ recorded, vendored, pm }) {
  if (!recorded || !vendored) return null;
  const pinned = recorded.installed ?? recorded.spec.replace(/^[\^~=v]+/, '');
  if (pinned === vendored) return null;
  const said = `package.json records naso-dev ${recorded.spec}${recorded.installed ? ` (installed ${recorded.installed})` : ''} and .naso/tooling/ is ${vendored}`;
  return compareVersions(vendored, pinned) < 0
    ? `${said}, behind it. \`${nasoCommand({ version: pinned })} refresh\` brings the toolset up to ${pinned}.`
    : `${said}, ahead of it. \`${exactDevInstallText(pm, vendored)}\` records the toolset's version (refresh refuses to move the toolset back without --force).`;
}
