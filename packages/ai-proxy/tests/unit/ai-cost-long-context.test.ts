import { PLATFORM_AI_MODELS } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import { priceModelUsageUsd, priceReportedUsage } from '../../src/ai-cost-pricing';

describe('Anthropic Haiku 5.5 prompt-length pricing', () => {
  it.each([
    [99999, 0.0104999],
    [100000, 0.0105],
    [100001, 0.0525005],
  ])('prices %i input tokens at the published prompt-length tier', (inputTokens, expected) => {
    expect(
      priceReportedUsage('claude-haiku-5-5', {
        anthropicFormat: true,
        inputTokens,
        outputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }).costUsd
    ).toBeCloseTo(expected, 12);
  });

  it.each([
    [2, 99998, 0, 0.00100018],
    [3, 99998, 0, 0.0050014],
    [2, 0, 99998, 0.01249995],
    [3, 0, 99998, 0.06250025],
  ])(
    'includes fresh %i, cached %i and cache-write %i tokens in the threshold',
    (inputTokens, cacheReadTokens, cacheWriteTokens, expected) => {
      expect(
        priceReportedUsage('claude-haiku-5-5', {
          anthropicFormat: true,
          inputTokens,
          outputTokens: 0,
          cacheReadTokens,
          cacheWriteTokens,
        }).costUsd
      ).toBeCloseTo(expected, 12);
    }
  );
});

describe('OpenAI long-context list pricing', () => {
  it.each([
    [11739, 19, 11736, 0.0029574],
    [11782, 69, 11779, 0.00302815],
  ])(
    'reconciles the Luna gateway call with %i input tokens including cache writes',
    (inputTokens, outputTokens, cacheWriteTokens, charged) => {
      // Staging gateway usage_metadata, 2026-11-17; cache writes cost 1.25x input.
      const { costUsd } = priceReportedUsage('gpt-5.6-luna', {
        anthropicFormat: false,
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens,
      });
      expect(costUsd).toBeCloseTo(charged, 12);
    }
  );

  it.each([
    ['gpt-5.6-luna', 0.2, 1.2, 0.02],
    ['gpt-6-luna', 0.1, 0.5, 0.01],
  ] as const)(
    'prices reported %s usage with cache discounts and the 272K boundary',
    (id, input, output, cached) => {
      // Published USD per million tokens, checked 2026-12-22 on each OpenAI model page.
      for (const inputTokens of [11782, 272000, 272001]) {
        const long = inputTokens > 272000;
        for (const cacheReadTokens of [0, inputTokens - 1000]) {
          const { costUsd } = priceReportedUsage(id, {
            anthropicFormat: false,
            inputTokens,
            outputTokens: 100,
            cacheReadTokens,
            cacheWriteTokens: 0,
          });
          const expected =
            ((inputTokens - cacheReadTokens) * input * (long ? 2 : 1) +
              cacheReadTokens * cached * (long ? 2 : 1) +
              100 * output * (long ? 1.5 : 1)) /
            1_000_000;
          expect(costUsd).toBeCloseTo(expected, 12);
        }
      }
    }
  );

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
