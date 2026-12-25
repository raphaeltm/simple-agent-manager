import * as v from 'valibot';

const vmAgentErrorBody = v.pipe(v.string(), v.parseJson(), v.object({ code: v.string() }));

/** A non-2xx VM agent answer. `message` repeats the remote body: never show it without a check. */
export class VmAgentResponseError extends Error {
  /** The VM agent's own cause, when it names one. */
  readonly code: string | null;

  constructor(
    readonly status: number,
    body: string
  ) {
    super(`VM agent returned ${status}: ${body}`);
    this.name = 'VmAgentResponseError';
    const parsed = v.safeParse(vmAgentErrorBody, body);
    this.code = parsed.success ? parsed.output.code : null;
  }
}
