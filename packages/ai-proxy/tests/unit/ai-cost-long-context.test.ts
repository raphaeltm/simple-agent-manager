import { PLATFORM_AI_MODELS } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import { priceModelUsageUsd, priceReportedUsage } from '../../src/ai-cost-pricing';

describe('OpenAI long-context list pricing', () => {
  it.each(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'])(
    'prices the full %s request only above 272K input tokens',
    (id) => {
      const model = PLATFORM_AI_MODELS.find((candidate) => candidate.id === id)!;
      expect(model).toBeDefined();
      const inputRate = id === 'gpt-6.2-sol' ? 0.002 : 0.008;
      const outputRate = id === 'gpt-6.2-sol' ? 0.01 : 0.04;
      for (const input of [271999, 272000, 272001]) {
        const long = input > 272000;
        expect(priceModelUsageUsd(model, { inputTokens: input, outputTokens: 1000 })).toBeCloseTo(
          (input * inputRate * (long ? 2 : 1)) / 1000 + outputRate * (long ? 1.5 : 1)
        );
      }
    }
  );

  it('counts cached input toward the threshold and uses the long cached rate', () => {
    const { costUsd } = priceReportedUsage('gpt-6.3-astra', {
      anthropicFormat: false,
      inputTokens: 300000,
      outputTokens: 1000,
      cacheReadTokens: 290000,
      cacheWriteTokens: 0,
    });
    expect(costUsd).toBeCloseTo((10000 * 0.016 + 290000 * 0.0008 + 1000 * 0.06) / 1000);
  });

  it('leaves models without long-context metadata at their existing rates', () => {
    const model = PLATFORM_AI_MODELS.find((candidate) => candidate.id === 'gpt-6.1-sol')!;
    expect(priceModelUsageUsd(model, { inputTokens: 300000, outputTokens: 1000 })).toBeCloseTo(
      0.61
    );
  });
});
