import { defineConfig } from 'vitest/config';

import api from '../../apps/api/vitest.config';
import shared from '../../packages/shared/vitest.config';

// Use the existing CodSpeed plugin and Workers aliases without starting a Worker.
export default defineConfig({
  plugins: shared.plugins,
  resolve: api.resolve,
  test: {
    server: api.test?.server,
    benchmark: {
      include: ['packages/shared/bench/**/*.bench.ts', 'scripts/benchmarks/**/*.bench.ts'],
    },
  },
});
