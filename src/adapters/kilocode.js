import { parseRooKiloFile, discoverVsCodeTasks } from './roo-common.js';

export default {
  id: 'kilocode',
  label: 'Kilo Code',

  async discover(ctx) {
    return discoverVsCodeTasks(ctx, 'kilocode.kilo-code');
  },

  async parse(item) {
    // Kilo forked Roo's task-log format: tokensIn is gross of cache tokens.
    return parseRooKiloFile(item, { source: 'kilocode', grossInput: true, nativeId: item.nativeId });
  },
};
