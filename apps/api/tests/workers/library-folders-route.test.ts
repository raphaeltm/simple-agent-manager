/**
 * Library folders through the combined app on D1: uploading into folders whose
 * names contain `_`, then listing child folders and searching filenames. Proves the
 * folder SQL (substr/instr) and the LIKE ... ESCAPE filters run on D1, not only on
 * better-sqlite3.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, expect, it } from 'vitest';

import worker from '../../src/index';
import { seedInstallation, seedProject, seedSignedInUser, seedUser } from './helpers/seed-d1';

const project = `library-folders-${crypto.randomUUID()}`;
const base = `https://api.test.example.com/api/projects/${project}/library`;
let cookie = '';

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${base}${path}`, {
      ...init,
      headers: { Cookie: cookie, Origin: 'https://app.test.example.com' },
    }),
    env,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function upload(directory: string, filename: string): Promise<void> {
  const form = new FormData();
  form.append('file', new File(['content'], filename, { type: 'text/plain' }));
  form.append('directory', directory);
  const response = await call('/upload', { method: 'POST', body: form });
  expect(response.status, await response.clone().text()).toBe(201);
}

beforeAll(async () => {
  const user = `library-folders-user-${crypto.randomUUID()}`;
  const installation = `library-folders-inst-${crypto.randomUUID()}`;
  await seedUser(user);
  await seedInstallation(installation, user);
  await seedProject(project, user, installation);
  cookie = await seedSignedInUser(user);

  await upload('/team_docs/specs/', 'x_card.txt');
  await upload('/team_docs/', 'readme.txt');
  await upload('/teamxdocs/wrong/', 'xycard.txt');
});

it('lists the child folders of a folder whose name contains an underscore', async () => {
  const response = await call('/directories?parentDirectory=/team_docs/');
  expect(response.status).toBe(200);
  const body = await response.json<{ directories: Array<{ path: string; fileCount: number }> }>();
  expect(body.directories).toEqual([{ path: '/team_docs/specs/', name: 'specs', fileCount: 1 }]);

  const root = await (await call('/directories')).json<{ directories: Array<{ path: string }> }>();
  expect(root.directories.map((d) => d.path)).toEqual(['/team_docs/', '/teamxdocs/']);
});

it('searches filenames containing an underscore literally', async () => {
  const response = await call('?search=x_card&recursive=true');
  expect(response.status).toBe(200);
  const body = await response.json<{ files: Array<{ filename: string }>; total: number }>();
  expect(body.files.map((f) => f.filename)).toEqual(['x_card.txt']);
  expect(body.total).toBe(1);
});

it('lists files recursively under a folder whose name contains an underscore', async () => {
  const response = await call('?directory=/team_docs/&recursive=true');
  expect(response.status).toBe(200);
  const body = await response.json<{ files: Array<{ filename: string }> }>();
  expect(body.files.map((f) => f.filename).sort()).toEqual(['readme.txt', 'x_card.txt']);
});
