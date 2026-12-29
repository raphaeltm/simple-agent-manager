/**
 * The class the deployed Worker exports as `VmAgentContainer` carries the SAM tools outbound
 * handler. Exported without it, every unit test of the handler still passes while no Instant chat
 * has SAM tools.
 */
import { expect, it } from 'vitest';

import { ContainerProxy, VmAgentContainer } from '../../src/index';
import { SAM_TOOLS_INTERNAL_HOST } from '../../src/services/sam-tools-internal-address';

it('the Worker entry exports VmAgentContainer with the internal host intercepted', () => {
  expect(Object.keys(VmAgentContainer.outboundByHost ?? {})).toEqual([SAM_TOOLS_INTERNAL_HOST]);
  // The library runs the handler inside this export.
  expect(ContainerProxy).toBeTypeOf('function');
});
