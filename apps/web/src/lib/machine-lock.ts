/**
 * The browser's part of a machine's lock (`packages/vm-agent/internal/machine/lock.go` is the other).
 * The machine keeps the public key of a passkey and checks its signatures itself. The code from its
 * terminal signs the new key, so SAM between them cannot swap it. The code never leaves this page.
 */
import type {
  Machine,
  MachineLockAnswer,
  MachineSignature,
  UpdatableMachineTool,
} from '@simple-agent-manager/shared';

/** What the machine keeps at most. */
export const MAX_LOCK_PASSKEYS = 5;
const ES256 = -7;
const RS256 = -257;

const utf8 = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The code as the machine made it, however it was typed, or null when it cannot be one. */
export function readLockCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, '').replaceAll('O', '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{16}$/.test(code) ? code : null;
}

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');

async function mac(code: string, ...parts: string[]): Promise<string> {
  const usage = { name: 'HMAC', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('raw', utf8.encode(code), usage, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, utf8.encode(parts.join('\n'))));
}

/** Names the set-up that a code belongs to, without giving the code away. */
export const lockSetupId = (code: string): Promise<string> => mac(code, 'sam-machine-lock-id-v1');

/** What SAM shows of that id (`Machine.lockSetupHash`), to tell a wrong code before a passkey exists. */
export const lockSetupHash = async (code: string): Promise<string> =>
  hex(await crypto.subtle.digest('SHA-256', utf8.encode(await lockSetupId(code))));

/** What the machine checks before it takes a new passkey. */
export async function signLockPasskey(
  code: string,
  nodeId: string,
  passkey: Omit<MachineLockAnswer, 'setupId' | 'mac'>
): Promise<MachineLockAnswer> {
  const { passkeyId, publicKey, algorithm, name } = passkey;
  return {
    ...passkey,
    setupId: await lockSetupId(code),
    mac: await mac(
      code,
      'sam-machine-lock-passkey-v1',
      nodeId,
      passkeyId,
      publicKey,
      String(algorithm),
      name
    ),
  };
}

export class PasskeyNotUsableError extends Error {
  constructor() {
    super('This passkey does not work for a lock. Try another device or password manager.');
    this.name = 'PasskeyNotUsableError';
  }
}

type LockedMachine = Pick<Machine, 'name' | 'lock'>;

/** How the person's device lists the passkey. */
export const lockPasskeyLabel = ({ name }: Pick<Machine, 'name'>): string => `Lock of ${name}`;

/** Ask the person's device for a new passkey, and sign it with the code from the machine. */
export async function createLockPasskey(
  machine: LockedMachine,
  nodeId: string,
  code: string,
  name: string
): Promise<MachineLockAnswer> {
  const { startRegistration } = await import('@simplewebauthn/browser');
  const label = lockPasskeyLabel(machine);
  const { id, response } = await startRegistration({
    optionsJSON: {
      rp: { name: 'SAM' },
      // Its own user, so that it never replaces the passkey this person signs in to SAM with.
      user: {
        id: base64url(crypto.getRandomValues(new Uint8Array(32))),
        name: label,
        displayName: label,
      },
      // The code proves this passkey, so nothing checks this challenge.
      challenge: base64url(crypto.getRandomValues(new Uint8Array(32))),
      pubKeyCredParams: [
        { type: 'public-key', alg: ES256 },
        { type: 'public-key', alg: RS256 },
      ],
      excludeCredentials: allowed(machine),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      attestation: 'none',
    },
  });
  const { publicKey, publicKeyAlgorithm: algorithm } = response;
  if (!publicKey || (algorithm !== ES256 && algorithm !== RS256)) throw new PasskeyNotUsableError();
  return signLockPasskey(code, nodeId, { passkeyId: id, publicKey, algorithm, name });
}

const allowed = ({ lock }: LockedMachine) =>
  (lock?.passkeys ?? []).map(({ id }) => ({ id, type: 'public-key' as const }));

/** What a passkey signs for one update: this machine, this tool, this once. */
export const updateChallenge = (
  nodeId: string,
  tool: UpdatableMachineTool,
  nonce: string
): string => base64url(utf8.encode(['sam-machine-update-v1', nodeId, tool, nonce].join('\n')));

/** Have a passkey of the machine sign an update. Undefined when the machine has no lock. */
export async function signMachineUpdate(
  machine: LockedMachine,
  nodeId: string,
  tool: UpdatableMachineTool
): Promise<MachineSignature | undefined> {
  if (machine.lock?.state !== 'on' || !machine.lock.nonce) return undefined;
  const { startAuthentication } = await import('@simplewebauthn/browser');
  const { id, response } = await startAuthentication({
    optionsJSON: {
      challenge: updateChallenge(nodeId, tool, machine.lock.nonce),
      allowCredentials: allowed(machine),
      userVerification: 'required',
    },
  });
  return {
    passkeyId: id,
    authenticatorData: response.authenticatorData,
    clientData: response.clientDataJSON,
    signature: response.signature,
  };
}
