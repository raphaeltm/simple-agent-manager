// Release channels: which SAM releases the owner's "Check for an update" offers.
//
// | Channel   | Ref                                   | Cut by                                   |
// | --------- | ------------------------------------- | ---------------------------------------- |
// | Edge      | `refs/heads/edge`                     | .github/workflows/edge.yml, after every  |
// |           |                                       | green main CI run, fast-forward only     |
// | Daily     | `refs/tags/vYYYY.MM.DD[.N]`           | .github/workflows/release.yml (daily)    |
// | Versioned | `refs/tags/vMAJOR.MINOR.PATCH`        | .github/workflows/cut-version.yml (hand) |
//
// Daily is the default for every installation, new or existing: anything but an explicit stored
// channel is Daily, so behaviour is unchanged until the owner opts in. The Daily tag shape must
// never change: services deployed before channels existed ask git only for `refs/tags/v` and keep
// only DAILY_TAG, so they keep following Daily. Edge is a branch (never seen by them) and a
// version tag's major has at most three digits (never a four-digit year), so neither matches.
//
// A channel only chooses the candidate commit. Every update still passes the same checks
// (update-flow.ts): forward-only from the deployed commit, a supported installer protocol, and
// the owner's approval. Switching to a slower channel therefore never moves backwards: the owner
// is told they are ahead and is offered that channel's next release containing their version.
//
// Written only by the owner route `/update-channel` (coordinator.ts), behind the
// recovery-credential session and the same-origin check. No agent route reads or writes it.
import {
  GIT_UPLOAD_PACK,
  GITHUB_API,
  githubBytes,
  githubJson,
  type GithubReads,
  ReadFailure,
} from './github-read';
import { escape } from './html';
import { chip } from './section';
import type { InstallationManifest, ServiceContext } from './types';

export const UPDATE_CHANNELS = ['edge', 'daily', 'versioned'] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'daily';

/** Daily releases. Exactly the shape deployed services recognise: never change it. */
export const DAILY_TAG = /^refs\/tags\/(v(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d{1,4}))?)$/;
/** Versioned releases. A major of at most three digits can never be read as a Daily year. */
export const VERSION_TAG = /^refs\/tags\/(v(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2}))$/;
/** The Edge channel's moving ref, a branch only edge.yml writes. */
export const EDGE_REF = 'refs/heads/edge';

export const CHANNEL_NAMES: Record<UpdateChannel, string> = {
  edge: 'Edge',
  daily: 'Daily',
  versioned: 'Versioned',
};
const CHANNEL_TEXT: Record<UpdateChannel, string> = {
  edge: "Every change merged to SAM's main branch once its checks pass, often several a day. The newest features first, and the least time for problems to show up.",
  daily: 'One release a day: the newest main commit whose checks passed. This is the default.',
  versioned:
    'Numbered versions such as v1.2.0, cut by hand from a Daily release, with release notes. The fewest updates.',
};

export function isUpdateChannel(value: unknown): value is UpdateChannel {
  return typeof value === 'string' && (UPDATE_CHANNELS as readonly string[]).includes(value);
}

const KEY = 'updateChannel';
interface StoredChannel {
  channel: UpdateChannel;
  changedAt: number;
}

/** The owner's channel. Anything but a valid stored channel is Daily. */
export async function updateChannel(service: ServiceContext): Promise<UpdateChannel> {
  const stored = await service.state.storage.get<Partial<StoredChannel>>(KEY);
  return isUpdateChannel(stored?.channel) ? stored.channel : DEFAULT_UPDATE_CHANNEL;
}

/**
 * Sets the channel (owner route only). False for an unknown channel, which changes nothing.
 * A change drops an update the owner reviewed but did not approve yet: it came from the old
 * channel, so it is reviewed again on the new one.
 */
export async function saveUpdateChannel(
  service: ServiceContext,
  value: string | null
): Promise<boolean> {
  if (!isUpdateChannel(value)) return false;
  const previous = await updateChannel(service);
  if (previous === value) return true;
  await service.state.storage.put(KEY, {
    channel: value,
    changedAt: Date.now(),
  } satisfies StoredChannel);
  const manifest = await service.state.storage.get<InstallationManifest>('installation');
  if (manifest?.pendingUpdate) {
    delete manifest.pendingUpdate;
    await service.state.storage.put('installation', manifest);
  }
  console.log('Update channel changed by the owner', { from: previous, to: value });
  return true;
}

// --- The newest release on a channel, over git's smart-HTTP protocol (v2 `ls-refs`) ---
//
// One POST lists the channel's refs with their peeled commits (Daily: about 8 KB in December 2026,
// growing by about 40 KB a year; Edge: one ref). git's protocol is not counted by the REST quota.
// Condition: "the newest published release". Signal: "the newest matching ref". They differ only
// between a workflow's tag push and its `gh release create`, or when a release is deleted and its
// tag kept. Either way the commit is pinned, shown to the owner for approval, and passes the same
// forward-only and protocol checks.

/** Largest ls-refs answer read: decades of daily tags. */
const LS_REFS_LIMIT = 4 * 1024 * 1024;

function pktLine(text: string): string {
  return (new TextEncoder().encode(text).byteLength + 4).toString(16).padStart(4, '0') + text;
}
/** The ls-refs request for refs under `prefix`, annotated tags peeled to their commit. */
export function lsRefsRequest(prefix: string): string {
  return (
    pktLine('command=ls-refs\n') +
    pktLine('object-format=sha1\n') +
    '0001' +
    pktLine('peel\n') +
    pktLine('ref-prefix ' + prefix + '\n') +
    '0000'
  );
}
const PREFIX: Record<UpdateChannel, string> = {
  edge: EDGE_REF,
  // The prefix deployed services already send.
  daily: 'refs/tags/v',
  versioned: 'refs/tags/v',
};

/** Parses a protocol v2 ls-refs answer into ref -> commit (peeled when the tag is annotated). */
export function parseLsRefs(bytes: Uint8Array): Map<string, string> {
  // Packet lengths count bytes, so the cursor moves over bytes and each payload is decoded on
  // its own: a ref name with non-ASCII characters must not shift the next packet.
  const decoder = new TextDecoder();
  const invalid = () => new ReadFailure({ check: 'release', cause: 'invalid' });
  const refs = new Map<string, string>();
  let at = 0;
  for (;;) {
    if (at + 4 > bytes.byteLength) throw invalid();
    const header = decoder.decode(bytes.subarray(at, at + 4));
    if (!/^[0-9a-f]{4}$/.test(header)) throw invalid();
    const length = Number.parseInt(header, 16);
    if (length === 0) return refs; // flush-pkt: the end of the list
    if (length < 4 || at + length > bytes.byteLength) throw invalid();
    const line = decoder.decode(bytes.subarray(at + 4, at + length)).replace(/\n$/, '');
    at += length;
    const match = /^([0-9a-f]{40}) (\S+)(?: peeled:([0-9a-f]{40}))?$/.exec(line);
    const [, sha, ref, peeled] = match ?? [];
    if (sha && ref) refs.set(ref, peeled ?? sha);
  }
}

/** Whether sort key `a` sorts after `b`. */
function newer(a: number[], b: number[]): boolean {
  for (let index = 0; index < a.length; index++)
    if (a[index] !== b[index]) return (a[index] ?? 0) > (b[index] ?? 0);
  return false;
}

/** A channel's candidate: the tag (`edge` for Edge) and the commit it names. */
export interface ChannelRelease {
  channel: UpdateChannel;
  tag: string;
  commit: string;
}

/** Picks the channel's newest release from listed refs, or undefined when it has none. */
export function pickRelease(
  refs: Map<string, string>,
  channel: UpdateChannel
): ChannelRelease | undefined {
  if (channel === 'edge') {
    const commit = refs.get(EDGE_REF);
    return commit ? { channel, tag: 'edge', commit } : undefined;
  }
  const pattern = channel === 'daily' ? DAILY_TAG : VERSION_TAG;
  let best: { tag: string; commit: string; key: number[] } | undefined;
  for (const [ref, commit] of refs) {
    const [, tag, ...parts] = pattern.exec(ref) ?? [];
    if (!tag) continue;
    const key = parts.map((part) => Number(part ?? '0'));
    if (!best || newer(key, best.key)) best = { tag, commit, key };
  }
  return best ? { channel, tag: best.tag, commit: best.commit } : undefined;
}

/** The newest release on `channel`, undefined when it has none, or throws ReadFailure('release'). */
export async function latestOnChannel(
  reads: GithubReads,
  channel: UpdateChannel
): Promise<ChannelRelease | undefined> {
  const answer = await githubBytes('release', GIT_UPLOAD_PACK, reads, LS_REFS_LIMIT, {
    method: 'POST',
    headers: {
      'Git-Protocol': 'version=2',
      'Content-Type': 'application/x-git-upload-pack-request',
      Accept: 'application/x-git-upload-pack-result',
    },
    body: lsRefsRequest(PREFIX[channel]),
  });
  return pickRelease(parseLsRefs(answer), channel);
}

/**
 * Whether the installed commit is strictly ahead of the channel's release: the release is an
 * ancestor of it. Asked only after the forward-only check refused the release, to tell "you are
 * ahead of this channel" from "this release diverges". Any failure answers false, which keeps
 * the plain refusal: it can never turn a refusal into an update.
 */
export async function installedAhead(
  channelCommit: string,
  installed: string,
  reads: GithubReads
): Promise<boolean> {
  try {
    const compared = await githubJson<{ status?: unknown; behind_by?: unknown }>(
      'compare',
      GITHUB_API + '/compare/' + channelCommit + '...' + installed + '?per_page=1&page=2',
      reads
    );
    return compared.status === 'ahead' && compared.behind_by === 0;
  } catch {
    return false;
  }
}

/** How the owner reads a channel's release: "release v2026.12.22", "Edge build", "version v1.2.0". */
export function releaseLabel(release: ChannelRelease): string {
  if (release.channel === 'edge') return 'Edge build';
  return (release.channel === 'daily' ? 'Release ' : 'Version ') + release.tag;
}

/** The owner's channel control (the Settings section). */
export async function updateChannelSection(service: ServiceContext): Promise<string> {
  const current = await updateChannel(service);
  return (
    '<section class="svc-pane sam-glass sam-glass-rim update-channel"><div class="svc-pane-head"><h2>Update channel</h2>' +
    chip(CHANNEL_NAMES[current], current === 'edge' ? 'warn' : 'neutral') +
    '</div><p>Which SAM releases <strong>Check for an update</strong> offers. Every update still needs your approval and only moves forward.</p><form method="post" action="/update-channel"><fieldset><legend class="sr-only">Update channel</legend>' +
    UPDATE_CHANNELS.map(
      (channel) =>
        '<label class="svc-choice"><input type="radio" name="channel" value="' +
        channel +
        '"' +
        (channel === current ? ' checked' : '') +
        '><span><strong>' +
        escape(CHANNEL_NAMES[channel]) +
        '</strong> ' +
        escape(CHANNEL_TEXT[channel]) +
        '</span></label>'
    ).join('') +
    '</fieldset><p class="muted">Moving to a slower channel never takes your installation back: you are offered that channel&#39;s next release that contains your current version.</p><button class="svc-btn sam-raised">Save channel</button></form></section>'
  );
}
