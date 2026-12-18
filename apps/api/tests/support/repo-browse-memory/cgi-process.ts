import { spawn } from 'node:child_process';

/** Own every child stream through process close, including delayed writable errors. */
export async function runCgiProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  body: Buffer
): Promise<Buffer> {
  // Discovery GETs have no input. Git may exit without reading stdin; providing
  // /dev/null avoids writing even an empty Buffer to an already closed pipe.
  const child = spawn(command, args, {
    env,
    stdio: [body.length ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  let inputError: Error | undefined;
  let spawnError: Error | undefined;
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (error) => {
      spawnError = error;
    });
    child.once('close', resolve);
  });
  // Install before end(): writable errors can arrive after stdout EOF. Retain
  // them until close and reject the request; a POST pipe failure is not benign.
  child.stdin?.on('error', (error) => {
    inputError = error;
  });
  const input = child.stdin
    ? new Promise<void>((resolve) =>
        child.stdin!.end(body, (error?: Error | null) => {
          if (error) inputError = error;
          resolve();
        })
      )
    : Promise.resolve();
  const collect = async (stream: NonNullable<typeof child.stdout>) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const [output, stderr, code] = await Promise.all([
    collect(child.stdout!),
    collect(child.stderr!),
    closed,
    input,
  ]);
  if (spawnError) throw new Error('Git fixture failed to start', { cause: spawnError });
  if (inputError) throw new Error('Git fixture stdin failed', { cause: inputError });
  if (code !== 0) throw new Error(`Git fixture exited ${code}: ${stderr.toString().trim()}`);
  return output;
}
