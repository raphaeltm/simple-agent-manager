import type { VMSize } from '@simple-agent-manager/shared';

import type { SizeConfig } from './types';

export const UPCLOUD_SIZE_CONFIGS: Record<VMSize, SizeConfig> = {
  small: { type: '2xCPU-4GB', price: 'provider-priced', vcpu: 2, ramGb: 4, storageGb: 50 },
  medium: { type: '4xCPU-8GB', price: 'provider-priced', vcpu: 4, ramGb: 8, storageGb: 80 },
  large: { type: '8xCPU-16GB', price: 'provider-priced', vcpu: 8, ramGb: 16, storageGb: 160 },
};
