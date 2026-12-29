/** Local only. Render real captures, then verify the private Library round trip. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import * as v from 'valibot';

import { readConfig } from '../deploy/staging-service-lib.mjs';
import { verifyRecord, videoRecord } from './check-staging-video';

const integer = v.pipe(v.number(), v.integer(), v.minValue(0));
const positive = v.pipe(integer, v.minValue(1));
const rect = v.strictTuple([integer, integer, positive, positive]);
const scene = v.strictObject({
  source: v.string(),
  start: v.pipe(v.number(), v.minValue(0)),
  seconds: positive,
  speed: v.optional(positive, 1),
  crop: v.optional(rect),
  highlight: v.optional(rect),
  label: v.picklist(['Why', 'Change', 'Proof']),
  text: v.pipe(v.string(), v.regex(/^[^\r\n<>]+$/)),
});
const plan = v.strictObject({
  pr: positive,
  installation: v.picklist(Object.keys(readConfig())),
  scenes: v.array(scene),
});
type Scene = v.InferOutput<typeof scene>;
type Plan = v.InferOutput<typeof plan>;

/** The producer and CI receipt both use the same registered installation names. */
export function parseVideoPlan(value: unknown): Plan {
  return v.parse(plan, value);
}
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const currentHead = () =>
  execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

function timeline(p: Plan) {
  let duration = 0;
  const cues = p.scenes.map(({ seconds, label, text }) => {
    const at = duration;
    duration += seconds;
    return { at, label, text };
  });
  // Bind every edit decision without embedding local source paths.
  const planHash = createHash('sha256').update(JSON.stringify(p)).digest('hex');
  return { planHash, pr: p.pr, head: currentHead(), installation: p.installation, duration, cues };
}

function wrap(text: string) {
  const lines = [''];
  for (const word of text.split(/\s+/)) {
    const index = lines.length - 1;
    const line = (lines[index] + ' ' + word).trim();
    if (line.length <= 62) lines[index] = line;
    else lines.push(word);
  }
  if (lines.length > 2 || lines.some((l) => l.length > 62))
    throw new Error('Shorten the caption to two readable lines.');
  return lines.join('\n');
}

function filter(s: Scene, index: number, dir: string, banner: string) {
  const chain = ['setpts=(PTS-STARTPTS)/' + s.speed, 'fps=24'];
  if (s.crop) {
    const [x, y, w, h] = s.crop;
    chain.push(`crop=${w}:${h}:${x}:${y}`);
  }
  if (s.highlight) {
    const [x, y, w, h] = s.highlight;
    chain.push(`drawbox=${x}:${y}:${w}:${h}:color=0x16dfbf:t=4`);
  }
  chain.push(
    'scale=1280:618:force_original_aspect_ratio=decrease:force_divisible_by=2',
    'setsar=1',
    'pad=1280:800:(ow-iw)/2:64+(618-ih)/2:0x101a2b',
    'format=yuv420p'
  );
  const label = banner + '   /   ' + s.label + (s.speed > 1 ? '   /   ' + s.speed + 'x' : '');
  writeFileSync(join(dir, 'label' + index), label);
  writeFileSync(join(dir, 'text' + index), wrap(s.text));
  // No caption or source text is interpolated into a filter or shell command.
  const draw = 'drawtext=expansion=none:font=Sans:x=36:textfile=';
  chain.push(
    draw + 'label' + index + ':y=18:fontcolor=0x60efcf:fontsize=24',
    draw + 'text' + index + ':y=697:fontcolor=white:fontsize=32:line_spacing=8'
  );
  return `[${index}:v]${chain.join(',')}[v${index}]`;
}

function render(p: Plan, out: string) {
  if (!out.endsWith('.mp4') || !p.scenes.some((s) => s.crop) || !p.scenes.some((s) => s.highlight))
    throw new Error('Use an .mp4 output and both zoom and highlight the evidence.');
  const report = timeline(p);
  const title = `PR #${p.pr}    /   ${p.installation}    /   ${report.head.slice(0, 9)}`;
  const dir = mkdtempSync(join(tmpdir(), 'staging-video-'));
  try {
    const inputs = p.scenes.flatMap((s) => [
      '-ss',
      String(s.start),
      '-t',
      String(s.seconds * s.speed),
      '-protocol_whitelist',
      'file',
      '-i',
      realpathSync(s.source),
    ]);
    const filters = p.scenes.map((s, i) => filter(s, i, dir, title));
    filters.push(
      p.scenes.map((_, i) => '[v' + i + ']').join('') +
        'concat=n=' +
        filters.length +
        ':v=1:a=0[out]'
    );
    execFileSync(
      '/usr/bin/ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-n',
        ...inputs,
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[out]',
        '-an',
        '-map_metadata',
        '-1',
        '-metadata',
        'comment=' + JSON.stringify(report),
        '-c:v',
        'libx264',
        '-crf',
        '22',
        '-movflags',
        '+faststart',
        resolve(out),
      ],
      { cwd: dir }
    );
    inspect(out, report);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function inspect(file: string, report: ReturnType<typeof timeline>) {
  const metadata = execFileSync(
    '/usr/bin/ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-show_entries',
      'stream=codec_name,codec_type,duration:format_tags=major_brand,comment',
      '-of',
      'json',
      realpathSync(file),
    ],
    { encoding: 'utf8' }
  );
  const info = v.parse(
    v.object({
      streams: v.strictTuple([
        v.object({
          codec_name: v.literal('h264'),
          codec_type: v.literal('video'),
          duration: v.pipe(v.string(), v.transform(Number), v.finite()),
        }),
      ]),
      format: v.object({ tags: v.object({ major_brand: v.literal('isom'), comment: v.string() }) }),
    }),
    JSON.parse(metadata)
  );
  if (
    info.format.tags.comment !== JSON.stringify(report) ||
    Math.abs(info.streams[0].duration - report.duration) >= 0.2
  )
    throw new Error('Wrong revision, plan or duration. Check each input covers its full cut.');
}

function verify(p: Plan, local: string, download: string, url: string) {
  const report = timeline(p);
  const original = statSync(local),
    copy = statSync(download);
  if ((original.dev === copy.dev && original.ino === copy.ino) || sha(local) !== sha(download))
    throw new Error('Supply a separate Library download identical to the rendered MP4.');
  inspect(download, report);
  execFileSync('/usr/bin/ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-xerror',
    '-protocol_whitelist',
    'file',
    '-i',
    realpathSync(download),
    '-map',
    '0:v:0',
    '-f',
    'null',
    '-',
  ]);
  const record = videoRecord({ ...report, sha256: sha(download), url });
  const library = new URL(url);
  if (
    library.protocol !== 'https:' ||
    library.username ||
    library.password ||
    !/^\/projects\/[0-9A-Z]{26}\/library$/.test(library.pathname)
  )
    throw new Error('Expected the HTTPS project Library preview URL.');
  verifyRecord(
    record,
    p.pr,
    report.head,
    process.env.SAM_VIDEO_LIBRARY ?? library.origin + library.pathname
  );
  console.log(record);
}

function main() {
  const [command, path, local, copy, url, reviewed] = process.argv.slice(2);
  if (!path || !local) throw new Error('See scripts/quality/staging-video.md.');
  const p = parseVideoPlan(JSON.parse(readFileSync(path, 'utf8')));
  if (command === 'render') render(p, local);
  else if (command === 'verify' && copy && url && reviewed === '--reviewed')
    verify(p, local, copy, url);
  else throw new Error('Render, check playback, then verify the Library download with --reviewed.');
}
if (import.meta.url === 'file://' + process.argv[1]) main();
