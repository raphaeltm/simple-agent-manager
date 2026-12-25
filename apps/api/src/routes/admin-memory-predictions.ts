/**
 * GET /api/admin/memory-predictions/scorecard?days=30&confidence=0.8, superadmin only: how the
 * shadow memory predictions compare with the peaks tasks really reached
 * (`services/memory-prediction/scorecard.ts`). Read-only.
 */
import { Hono } from 'hono';

import type { Env } from '../env';
import { requireApproved, requireAuth, requireSuperadmin } from '../middleware/auth';
import { errors } from '../middleware/error';
import {
  DEFAULT_MEMORY_SCORECARD_CONFIDENCE,
  DEFAULT_MEMORY_SCORECARD_DAYS,
  MAX_MEMORY_SCORECARD_DAYS,
  readMemoryPredictionScorecard,
} from '../services/memory-prediction/scorecard';

export const adminMemoryPredictionRoutes = new Hono<{ Bindings: Env }>();

adminMemoryPredictionRoutes.get(
  '/scorecard',
  requireAuth(),
  requireApproved(),
  requireSuperadmin(),
  async (c) => {
    const days = Number(c.req.query('days') ?? DEFAULT_MEMORY_SCORECARD_DAYS);
    if (!Number.isInteger(days) || days < 1 || days > MAX_MEMORY_SCORECARD_DAYS) {
      throw errors.badRequest(`days must be a whole number from 1 to ${MAX_MEMORY_SCORECARD_DAYS}`);
    }
    const confidence = Number(c.req.query('confidence') ?? DEFAULT_MEMORY_SCORECARD_CONFIDENCE);
    if (!(confidence > 0 && confidence < 1)) {
      throw errors.badRequest('confidence must be a number between 0 and 1');
    }
    return c.json(await readMemoryPredictionScorecard(c.env.DATABASE, { days, confidence }));
  }
);
