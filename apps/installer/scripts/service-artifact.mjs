// Builds this commit's installation service bundle for the service's self-update.
//
// The installation builder container runs it from the approved, already deployed
// source checkout after the deploy engine succeeded (src/service/builder-supervisor.ts):
//   node apps/installer/scripts/service-artifact.mjs /sam/job/service-bundle.js
// It writes the bundle there and `<output>.json` = { version, sha256, bytes }. The
// builder hands both to the service, which verifies the version before uploading.
// It needs no credentials and the supervisor gives it none.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { bundleService } from './build-service.mjs';

const output = process.argv[2];
if (!output || !output.endsWith('.js')) throw new Error('Usage: service-artifact.mjs <output.js>');
// The bundle imports the generated brand module, which build-scene.mjs writes.
execFileSync(process.execPath, [fileURLToPath(new URL('./build-scene.mjs', import.meta.url))], {
  stdio: 'ignore',
});
const { source, version } = await bundleService();
const bytes = Buffer.from(source, 'utf8');
await writeFile(output, bytes, { mode: 0o600 });
await writeFile(
  `${output}.json`,
  JSON.stringify({
    version,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  }),
  { mode: 0o600 }
);
