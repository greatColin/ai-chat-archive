import { parseRooKiloFile, discoverVsCodeTasks } from './roo-common.js';

export default {
  id: 'roocode',
  label: 'Roo Code',

  async discover(ctx) {
    return discoverVsCodeTasks(ctx, 'rooveterinaryinc.roo-cline');
  },

  async parse(item) {
    // Roo Code's tokensIn is gross of cache tokens (newer builds).
    return parseRooKiloFile(item, { source: 'roocode', grossInput: true, nativeId: item.nativeId });
  },
};
