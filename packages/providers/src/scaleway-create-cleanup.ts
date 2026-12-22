import { rethrowIfProviderRequestAborted } from './provider-fetch';
import { ProviderError, type ProviderErrorContext, type ProviderRequestContext } from './types';

export class ScalewayCreateCleanup {
  private readonly name = 'scaleway';
  constructor(
    private readonly cleanupKnownServer: (
      zone: string,
      id: string,
      context?: ProviderRequestContext
    ) => Promise<void>
  ) {}

  async withCreatedServerCleanupContext(
    original: unknown,
    zone: string,
    serverId: string,
    failedStep: 'cloud-init-upload' | 'poweron',
    context?: ProviderRequestContext
  ): Promise<Error> {
    try {
      await this.cleanupKnownServer(zone, serverId, context);
      return this.normalizeCreateFailure(original, zone, serverId);
    } catch (cleanupErr) {
      rethrowIfProviderRequestAborted(cleanupErr, context);
      const originalError = this.normalizeCreateFailure(original, zone, serverId);
      return new ProviderError(
        this.name,
        originalError instanceof ProviderError ? originalError.statusCode : undefined,
        originalError.message,
        {
          cause: originalError,
          providerCode:
            originalError instanceof ProviderError ? originalError.providerCode : undefined,
          category: originalError instanceof ProviderError ? originalError.category : 'unknown',
          context: {
            failedStep,
            cleanup: this.cleanupContext(zone, serverId, cleanupErr),
          },
        }
      );
    }
  }

  private cleanupContext(
    zone: string,
    serverId: string,
    cleanupErr: unknown
  ): ProviderErrorContext {
    return {
      operation: 'cleanup-created-server',
      provider: this.name,
      zone,
      serverId,
      error: this.errorContext(cleanupErr),
    };
  }

  private errorContext(err: unknown): ProviderErrorContext {
    if (err instanceof ProviderError) {
      return {
        name: err.name,
        provider: err.providerName,
        statusCode: err.statusCode,
        message: err.message,
      };
    }
    if (err instanceof Error) {
      return {
        name: err.name,
        message: err.message,
      };
    }
    return {
      message: String(err),
    };
  }

  private normalizeCreateFailure(err: unknown, zone: string, serverId: string): Error {
    if (
      err instanceof ProviderError &&
      (err.category === 'transient_capacity' || err.category === 'quota_exceeded')
    ) {
      // Creation already succeeded. Even a terminate acknowledgement is not absence proof;
      // never let a later capacity or quota error authorize a second VM through offering fallback.
      return new ProviderError(this.name, err.statusCode, err.message, {
        cause: err,
        providerCode: err.providerCode,
        category: 'unknown',
        context: { ...err.context, zone, serverId },
      });
    }
    if (err instanceof Error) return err;
    return new ProviderError(this.name, undefined, `Scaleway createVM failed: ${String(err)}`);
  }
}
