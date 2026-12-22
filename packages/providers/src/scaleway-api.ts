import { providerFetch, rethrowIfProviderRequestAborted } from './provider-fetch';
import { classifyScalewayError } from './scaleway-metadata';
import { ProviderError } from './types';

/** Assign recovery categories at the HTTP boundary for VM operations and image lookup. */
export async function scalewayFetch(...args: Parameters<typeof providerFetch>): Promise<Response> {
  try {
    return await providerFetch(...args);
  } catch (err) {
    rethrowIfProviderRequestAborted(err, args[5]);
    throw mapScalewayProviderError(err);
  }
}

export function mapScalewayProviderError(err: unknown): unknown {
  if (!(err instanceof ProviderError)) return err;
  return new ProviderError('scaleway', err.statusCode, err.message, {
    cause: err,
    context: err.context,
    providerCode: err.providerCode,
    category: classifyScalewayError(err.statusCode, err.providerCode, err.message),
  });
}
