import type { MachineTool } from '@simple-agent-manager/shared';

import { toolName } from '../../lib/machine-tools';

/** Apple update information is guidance only. No account credentials or update action enter SAM. */
export function MacToolGuidance({ tool }: Readonly<{ tool: MachineTool }>) {
  const macOS = tool.id === 'macos';
  const name = toolName(tool.id);
  return (
    <div className="grid min-w-0 gap-2 text-sm text-fg-muted [overflow-wrap:anywhere]">
      {macOS ? <MacOSOffers tool={tool} /> : <XcodeRelease tool={tool} />}
      <details>
        <summary className="min-h-11 cursor-pointer content-center text-accent underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
          How to update {name}
        </summary>
        <div className="grid gap-2 pt-2">
          {macOS ? (
            <>
              <ol className="m-0 grid list-decimal gap-2 pl-5">
                <li>
                  Back up your Mac and save your work. Connect it to power and make room for the
                  download.
                </li>
                <li>
                  On this Mac, open System Settings → General → Software Update. Choose the update
                  or major upgrade you want.
                </li>
                <li>
                  Authorize it in Apple’s window on the Mac and follow the restart instructions. A
                  restart interrupts every chat on this Mac.
                </li>
                <li>
                  Keep a way to reach the Mac and unlock it after restart. Check that it comes back
                  online in SAM.
                </li>
              </ol>
              <p className="m-0">
                A major macOS upgrade can affect your projects and whether your old Xcode still
                works. Check compatibility first.
              </p>
              <a
                className="text-accent underline"
                href="https://support.apple.com/108382"
                target="_blank"
                rel="noreferrer"
              >
                Apple’s macOS update instructions
              </a>
            </>
          ) : (
            <>
              <ol className="m-0 grid list-decimal gap-2 pl-5">
                <li>
                  Check the new Xcode’s macOS requirements and your projects before changing
                  compilers.
                </li>
                <li>
                  On this Mac, open the App Store and check Xcode for an update. Sign in to Apple
                  there if asked.
                </li>
                <li>
                  To keep the old Xcode usable, download a separate version from Apple Developer
                  Downloads and install it alongside the old one. An App Store update replaces its
                  copy.
                </li>
                <li>
                  Open the new Xcode on the Mac, review its license and let it finish installing
                  components. Choose it under Xcode → Settings → Locations → Command Line Tools only
                  when you are ready to change the default for all users.
                </li>
              </ol>
              <p className="m-0">
                Full Xcode includes Apple’s iOS SDK and is needed to build iOS apps. Command Line
                Tools alone do not provide it. Docker is not required on a Mac.
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                <a
                  className="text-accent underline"
                  href="https://developer.apple.com/xcode/resources/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Apple’s Xcode downloads
                </a>
                <a
                  className="text-accent underline"
                  href="https://developer.apple.com/support/xcode/"
                  target="_blank"
                  rel="noreferrer"
                >
                  Xcode compatibility
                </a>
              </div>
            </>
          )}
          <p className="m-0">
            SAM only checks and explains these updates. It never asks for or uses your Mac or Apple
            Account credentials. Authorize changes directly with Apple on the Mac.
          </p>
          <p className="m-0">
            If your company manages this Mac, its device management service may handle updates. Ask
            your administrator; SAM does not enroll or manage your Mac that way.
          </p>
        </div>
      </details>
    </div>
  );
}

function macOSCheckText(status: MachineTool['checkStatus']): string {
  if (status === 'current') return 'Apple found no macOS update offered to this Mac.';
  if (status === 'failed')
    return 'Could not check macOS updates. Check Software Update on the Mac.';
  return 'Available macOS versions are not known yet. Check Software Update on the Mac.';
}

function macOSOfferKind(version: string, installed: string): string {
  if (installed === 'unknown') return 'available version';
  if (Number.parseInt(version, 10) > Number.parseInt(installed, 10)) return 'major upgrade';
  return 'update';
}

function restartText(required: boolean | undefined): string {
  if (required === true) return 'Restart required.';
  if (required === false) return 'No restart reported for this update.';
  return 'Restart requirement unknown.';
}

const fileVaultMessages = {
  on: 'FileVault is on. After a restart, this Mac may stay offline until someone unlocks it on the Mac.',
  off: 'FileVault is off.',
  unknown:
    'FileVault status is unknown. Make sure someone can unlock this Mac if it needs it after restart.',
};

function MacOSOffers({ tool }: Readonly<{ tool: MachineTool }>) {
  return (
    <>
      {tool.checkStatus === 'available' && tool.osUpdates?.length ? (
        <ul className="m-0 grid list-none gap-1 p-0" aria-label="Available macOS versions">
          {tool.osUpdates.map((offer) => (
            <li key={offer.version}>
              macOS {offer.version} — {macOSOfferKind(offer.version, tool.version)}.{' '}
              {restartText(offer.restartRequired)}
              {offer.sizeKB
                ? ` Download: ${(offer.sizeKB / 1024 / 1024).toFixed(1)} GB; installation needs additional free space.`
                : ''}
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0">{macOSCheckText(tool.checkStatus)}</p>
      )}
      <p className="m-0">{fileVaultMessages[tool.fileVault ?? 'unknown']}</p>
    </>
  );
}

function XcodeRelease({ tool }: Readonly<{ tool: MachineTool }>) {
  let releaseText =
    'Apple’s latest Xcode release is not known yet. Check the App Store on the Mac.';
  if (tool.latest) {
    const requirements = tool.minimumOS ? `, which requires macOS ${tool.minimumOS} or later` : '';
    releaseText = `Apple publishes Xcode ${tool.latest}${requirements}. Check compatibility before updating. This is the US App Store release; availability on your Mac may differ.`;
  } else if (tool.checkStatus === 'current') {
    releaseText = 'No newer stable Xcode release found in Apple’s US App Store.';
  } else if (tool.checkStatus === 'failed') {
    releaseText = 'Could not check Apple’s Xcode release. Check the App Store on the Mac.';
  }
  return (
    <>
      {tool.selection === 'command_line_tools' && (
        <p className="m-0">
          Only Command Line Tools are selected. Full Xcode may be installed elsewhere; select it on
          the Mac for iOS builds.
        </p>
      )}
      {tool.version === 'unknown' && tool.selection !== 'command_line_tools' && (
        <p className="m-0">
          Could not identify a selected full Xcode. Check its installation and Command Line Tools
          selection on the Mac.
        </p>
      )}
      <p className="m-0">{releaseText}</p>
    </>
  );
}
