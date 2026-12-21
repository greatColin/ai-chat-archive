import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

/** Archive data directory (default ~/ai-archive, override with AI_ARCHIVE_HOME). */
export function archiveHome(env = process.env) {
  const raw = env.AI_ARCHIVE_HOME;
  return raw && raw.trim() ? path.resolve(raw) : path.join(os.homedir(), 'ai-archive');
}

/**
 * Root directory where source agent homes are looked up.
 * Defaults to os.homedir(); AI_ARCHIVE_SOURCE_HOME lets tests / fixtures point
 * the scan at a synthetic home directory without touching real data.
 */
export function sourceHome(env = process.env) {
  const raw = env.AI_ARCHIVE_SOURCE_HOME;
  return raw && raw.trim() ? path.resolve(raw) : os.homedir();
}

export function archivePaths(env = process.env) {
  const home = archiveHome(env);
  return {
    home,
    sessionsDir: path.join(home, 'sessions'),
    dbPath: path.join(home, 'index.db'),
    pricingPath: path.join(home, 'pricing.json'),
  };
}

export function ensureArchiveDirs(env = process.env) {
  const paths = archivePaths(env);
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  return paths;
}

/** Environment used by adapters when discovering sources. */
export function sourceContext(env = process.env) {
  const home = sourceHome(env);
  return {
    home,
    env,
    archiveHome: archiveHome(env),
    path(...parts) {
      return path.join(home, ...parts);
    },
  };
}
