// Read-only diagnostics for the auto-handoff plugin. Never reads .credentials.json.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ID = 'auto-handoff@auto-handoff';
const RANGE = '^0.1.0';

// shortcut: minimal semver (caret only, no pre-release); swap for a library if the range gets complex.
export function satisfiesCaret(version, range = RANGE) {
  const p = (s) => /^\d+\.\d+\.\d+$/.test(s ?? '') ? s.split('.').map(Number) : null;
  const v = p(version), r = p(range.replace(/^\^/, ''));
  if (!v || !r) return false;
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (cmp(v, r) < 0) return false;
  if (r[0] > 0) return v[0] === r[0];
  if (r[1] > 0) return v[0] === 0 && v[1] === r[1];
  return v[0] === 0 && v[1] === 0 && v[2] === r[2];
}

const defaultRunCli = (args) => new Promise((resolve, reject) => {
  // shell only on Windows (claude is a .cmd); args are constants.
  execFile('claude', args, { timeout: 10_000, windowsHide: true, shell: process.platform === 'win32', maxBuffer: 8e6 },
    (err, stdout) => (err ? reject(err) : resolve(stdout)));
});

const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));

function classify(entry, source) {
  if (!entry) return { state: 'missing', source, note: `${ID} not found` };
  const { version, installPath, enabled } = entry;
  const base = { version, installPath, source };
  if (enabled === false) return { state: 'disabled', ...base, note: 'plugin installed but disabled' };
  if (!satisfiesCaret(version)) return { state: 'version_mismatch', ...base, note: `version ${version} outside ${RANGE}` };
  return { state: 'ok', ...base, note: 'ok' };
}

async function viaFiles(configDir) {
  try {
    const inst = await readJson(join(configDir, 'plugins', 'installed_plugins.json'));
    let enabledMap = {};
    try { enabledMap = (await readJson(join(configDir, 'settings.json'))).enabledPlugins ?? {}; } catch { /* no settings */ }
    const list = inst.plugins?.[ID];
    const e = Array.isArray(list) ? list[0] : undefined;
    return classify(e && { version: e.version, installPath: e.installPath, enabled: enabledMap[ID] !== false && ID in enabledMap }, 'file');
  } catch (err) {
    return { state: 'unknown', source: 'file', note: `could not read state: ${err.code ?? err.message}` };
  }
}

export async function doctor({ configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), runCli = defaultRunCli } = {}) {
  let autoHandoff;
  try {
    const parsed = JSON.parse(await runCli(['plugin', 'list', '--json']));
    const list = Array.isArray(parsed) ? parsed : parsed.plugins ?? [];
    autoHandoff = classify(list.find((x) => x.id === ID), 'cli');
  } catch {
    autoHandoff = await viaFiles(configDir);
  }
  const major = Number(process.versions.node.split('.')[0]);
  return { autoHandoff, node: { version: process.versions.node, ok: major >= 20 }, platform: process.platform };
}
