import {
  ResourceRequirementsValidationError,
  serializeResourceRequirementsInput,
} from '@simple-agent-manager/scheduler-core';

import { errors } from '../middleware/error';

/** Explicit null clears the value. PATCH handlers check for omission before calling. */
export function serializeResourceRequirements(body: {
  resourceRequirements?: unknown;
  resourceRequirementsJson?: string | null;
}): string | null {
  try {
    if (body.resourceRequirements !== undefined) {
      return serializeResourceRequirementsInput(body.resourceRequirements);
    }
    return serializeResourceRequirementsInput(
      body.resourceRequirementsJson,
      'resourceRequirementsJson'
    );
  } catch (err) {
    if (err instanceof ResourceRequirementsValidationError) {
      throw errors.badRequest(err.message);
    }
    throw err;
  }
}
