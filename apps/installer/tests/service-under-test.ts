// The service implementation the behaviour suites drive. The `bundle` Vitest
// project (vitest.config.ts) sets SAM_SERVICE_UNDER_TEST=bundle, so the same
// suites also run against the exact module provision.ts uploads.
import { maintenanceServiceSource } from '../src/maintenance-service.generated';
import * as source from '../src/service/index';

export const underTest = process.env.SAM_SERVICE_UNDER_TEST === 'bundle' ? 'bundle' : 'source';
export const service: typeof source =
  underTest === 'bundle'
    ? await import(
        /* @vite-ignore */ 'data:text/javascript;base64,' +
          Buffer.from(maintenanceServiceSource).toString('base64')
      )
    : source;
