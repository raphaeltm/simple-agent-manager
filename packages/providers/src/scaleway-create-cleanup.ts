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
      return this.normalizeCreateFailure(original);
    } catch (cleanupErr) {
      rethrowIfProviderRequestAborted(cleanupErr, context);
      const originalError = this.normalizeCreateFailure(original);
      return new ProviderError(
        this.name,
        originalError instanceof ProviderError ? originalError.statusCode : undefined,
        originalError.message,
        {
          cause: originalError,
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

  private normalizeCreateFailure(err: unknown): Error {
    if (err instanceof Error) return err;
    return new ProviderError(this.name, undefined, `Scaleway createVM failed: ${String(err)}`);
  }
}
