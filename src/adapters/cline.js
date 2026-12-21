import path from 'node:path';
import { walkFiles } from '../util.js';
import { parseRooKiloFile, parseClineCliFile, discoverVsCodeTasks } from './roo-common.js';

function discoverClineCli(ctx) {
  const root = path.join(ctx.home, '.cline', 'data', 'sessions');
  return walkFiles(root, (file, name) => name.endsWith('.messages.json'), { maxDepth: 3 }).sort()
    .map((file) => {
      const base = path.basename(file).replace(/\.messages\.json$/, '');
      const nativeId = path.basename(path.dirname(file)) || base;
      return { path: file, nativeId, sessionKey: nativeId, cli: true };
    });
}

export default {
  id: 'cline',
  label: 'Cline',

  async discover(ctx) {
    const items = [
      ...discoverVsCodeTasks(ctx, 'saoudrizwan.claude-dev'),
      ...discoverClineCli(ctx),
    ];
    return items;
  },

  async parse(item) {
    if (item.cli || item.path.endsWith('.messages.json')) return parseClineCliFile(item);
    return parseRooKiloFile(item, { source: 'cline', grossInput: false, nativeId: item.nativeId });
  },
};
