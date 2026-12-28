/**
 * What `get_instructions` tells an agent whose chat runs on a person's own Mac. Nothing else says so:
 * the agent sees a Mac, but not that other chats use it too, or what costs time there.
 *
 * Measured on an M2 Pro with Xcode 27: a new simulator keeps the processor busy for a minute or more
 * after its first start, and the first build of an app next to it took 132 to 145 seconds in place of 59
 * (idea 01MAX4AMHCEDBXZJECR2ZBE27C).
 */
import type { Env } from '../../env';
import { readStoredFacts } from '../../services/machine-enrollment';

export const MAC_INSTRUCTION =
  "This chat runs on a person's own Mac, in a hidden Mac account of its own. " +
  'With Xcode, build first, and start a simulator only when the build has finished: a new simulator keeps the processor busy for a minute or more after its first start, and a build at that time takes more than twice as long. After that, leave the simulator running. ' +
  'Xcode 27 or newer reuses what earlier chats on this project compiled, through the settings file in `XCODE_XCCONFIG_FILE`. Add `CLANG_COVERAGE_MAPPING=NO` to `xcodebuild` unless you need a code coverage report: with coverage on, which is the default for Swift packages and some test plans, nothing is reused. If a build fails in a way the code does not explain, run it once with `env -u XCODE_XCCONFIG_FILE`. ' +
  'There is no desktop: to see an app, take a screenshot of the simulator with `xcrun simctl io <device> screenshot <file>`. ' +
  "All chats on this Mac share its network ports, so take another port when one is in use. You cannot use `sudo`. Never look for the owner's own files. " +
  "Docker works here only if the Mac's owner switched it on: if `DOCKER_HOST` is not set, it is off, and you cannot install it. If it is set, all chats on this Mac share one Docker, so never stop, remove or prune what you did not start. Of your files, it sees only those in your project folder. Copy files there from your home folder or `/tmp` instead of moving them.";

/** One read by primary key and unique node ID, once per `get_instructions` call. */
export async function buildMacInstructions(
  env: Env,
  projectId: string,
  workspaceId: string | undefined
): Promise<string[]> {
  if (!workspaceId) return [];
  const row = await env.DATABASE.prepare(
    `SELECT m.facts_json AS factsJson FROM workspaces w
     JOIN machine_enrollments m ON m.node_id = w.node_id WHERE w.id = ? AND w.project_id = ?`
  )
    .bind(workspaceId, projectId)
    .first<{ factsJson: string | null }>();
  return readStoredFacts(row?.factsJson ?? null)?.os === 'darwin' ? [MAC_INSTRUCTION] : [];
}
