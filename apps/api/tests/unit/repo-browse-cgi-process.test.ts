import { describe, expect, it } from 'vitest';

import { runCgiProcess } from '../support/repo-browse-memory/cgi-process';

const run = (source: string, body = Buffer.alloc(0)) =>
  runCgiProcess(process.execPath, ['-e', source], process.env, body);

describe('repo-browse CGI process ownership', () => {
  it('gives empty requests null input instead of a pipe the child need not read', async () => {
    const output = await run(`
      const fs = require('node:fs');
      if (fs.fstatSync(0).isFIFO() || fs.fstatSync(0).isSocket()) process.exit(9);
      process.stdout.write('Content-Type: text/plain\\r\\n\\r\\nempty');
    `);
    expect(output.toString()).toBe('Content-Type: text/plain\r\n\r\nempty');
  });

  it('delivers the complete nonempty request before accepting the response', async () => {
    const body = Buffer.alloc(1024 * 1024, 97);
    const output = await run(
      `
      let size = 0;
      process.stdin.on('data', chunk => { size += chunk.length; });
      process.stdin.on('end', () => process.stdout.write(String(size)));
    `,
      body
    );
    expect(output.toString()).toBe(String(body.length));
  });

  it('reports an early closed POST pipe even if the child returns successful headers', async () => {
    await expect(
      run(
        `
      require('node:fs').closeSync(0);
      process.stdout.write('Content-Type: text/plain\\r\\n\\r\\nok');
    `,
        Buffer.alloc(8 * 1024 * 1024)
      )
    ).rejects.toMatchObject({
      message: 'Git fixture stdin failed',
      cause: { code: 'EPIPE' },
    });
  });

  it('rejects a failed child after stdout has already ended', async () => {
    await expect(
      run(`process.stdout.end('Content-Type: text/plain\\r\\n\\r\\nok'); process.exitCode = 7;`)
    ).rejects.toThrow('Git fixture exited 7');
  });

  it('reports failure to spawn through the awaited request', async () => {
    await expect(
      runCgiProcess('/nonexistent/repo-browse-git-fixture', [], {}, Buffer.alloc(0))
    ).rejects.toMatchObject({ message: 'Git fixture failed to start', cause: { code: 'ENOENT' } });
  });
});
