import os from 'node:os';
import path from 'node:path';

export function resolvePanelDataDir({ explicitDataDir = '', env = process.env, home = os.homedir() } = {}) {
  const explicit = String(explicitDataDir || '').trim();
  const fromEnv = String(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  const configured = explicit || fromEnv;
  if (!configured) return path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-colab-panel');
  // Never depend on the caller's CWD: main and the importer may run elsewhere.
  return path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(home, configured);
}
