/** Reserved by container-entrypoints/vm-agent-bootstrap.sh before execing vm-agent. */
export const BAKED_ARTIFACT_MISSING_EXIT_CODE = 78;

/**
 * The Container SDK exposes platform exit codes through this error message, not
 * a typed code. Match its complete contract; arbitrary process output is not proof.
 */
function isMissingArtifactExit(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.toLowerCase() ===
      `container exited with unexpected exit code: ${BAKED_ARTIFACT_MISSING_EXIT_CODE}`
  );
}

/** Runs inside the existing lifecycle lock, before any workspace provisioning. */
export async function startWithBootstrapRetry(input: {
  start: () => Promise<void>;
  isStopped: () => boolean;
  onRetry: () => void;
}): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await input.start();
      return;
    } catch (error) {
      if (!isMissingArtifactExit(error)) throw error;
      // Retry the same physical container and identity only after positive exit
      // proof. Never retry a timeout or unknown outcome that might still be live.
      if (attempt === 0 && input.isStopped()) {
        input.onRetry();
        continue;
      }
      throw new Error(
        'Instant container bootstrap failed: baked_artifact_missing ' +
          '(vm-agent is not executable or version metadata is unreadable). Retry after the update completes.'
      );
    }
  }
}
