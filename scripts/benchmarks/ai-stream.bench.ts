import { expect, test } from 'vitest';

import { collectStreamTokenUsage } from '../../packages/ai-proxy/src/ai-token-usage-accounting';

test('AI usage accounting', async ({ bench }) => {
  const bytes = new TextEncoder().encode(
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'.repeat(1_000) +
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":1000}}\n\n' +
      'data: [DONE]\n\n'
  );
  for (const size of [64, 4096]) {
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
    const replay = () =>
      collectStreamTokenUsage(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        'openai',
        true
      );
    expect(await replay()).toMatchObject({
      inputTokens: 11,
      outputTokens: 1000,
      outputBytes: 2000,
    });
    await bench(`read 1k events in ${size}-byte chunks`, async () => {
      await replay();
    }).run();
  }
});
