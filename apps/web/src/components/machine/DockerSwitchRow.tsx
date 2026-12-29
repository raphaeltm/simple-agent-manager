import type { MachinesResponse, MachineTool } from '@simple-agent-manager/shared';
import { Button, Chip } from '@simple-agent-manager/ui';

import { machineDockerCommand } from '../../lib/own-machine';
import { MachineCommand } from './MachineCommand';
import { FactorNeeded } from './ToolTerms';

/**
 * The Docker of a Mac, which SAM installs there when its owner wants it. A button and not a toggle:
 * it takes minutes, and the owner confirms it twice.
 */
export function DockerSwitchRow({
  tool,
  online,
  progress,
  terms,
  refusing,
  onSwitch,
}: {
  tool: MachineTool;
  online: boolean;
  progress: string | null;
  terms: MachinesResponse['toolUpdates'];
  refusing: boolean;
  onSwitch: () => void;
}) {
  const on = tool.switch === 'on';
  const allowed = terms.enabled && terms.secondFactor && !terms.waitUntil && !refusing;
  return (
    <li className="flex flex-wrap items-center gap-3 border-0 border-t border-solid border-border-default py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className="grid min-w-0 flex-[1_1_16rem] gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold text-fg-primary">Docker</span>
          <Chip tone={on ? 'success' : 'neutral'} size="sm">
            {on ? 'On' : 'Off'}
          </Chip>
        </div>
        <p className="m-0 text-sm text-fg-muted [overflow-wrap:anywhere]">
          {on
            ? 'Chats on this Mac can run containers. They share one Docker, so one chat can change the project files of another.'
            : 'Chats on this Mac cannot run containers. Turn Docker on if your projects need them.'}
        </p>
        {(!terms.enabled || !terms.secondFactor || terms.waitUntil) && (
          <p className="m-0 text-sm text-fg-primary [overflow-wrap:anywhere]">
            {terms.enabled ? (
              <FactorNeeded terms={terms} />
            ) : (
              'On this SAM installation, you can switch it only on the Mac itself.'
            )}
          </p>
        )}
      </div>
      {(progress || allowed) && (
        <Button variant="secondary" disabled={!online || progress !== null} onClick={onSwitch}>
          {progress ?? (online ? `Turn ${on ? 'off' : 'on'} Docker` : 'Machine is offline')}
        </Button>
      )}
      <details className="w-full min-w-0 text-sm text-fg-muted">
        <summary className="min-h-11 w-fit cursor-pointer content-center text-accent underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
          {on ? 'Change its size, or turn it off on the Mac' : 'Turn it on from the Mac'}
        </summary>
        <div className="grid gap-2">
          {on && (
            <>
              <p className="m-0">
                Run this in the Mac’s Terminal to give Docker more or less, for example 6 GB of
                memory and 4 processors. Docker restarts.
              </p>
              <MachineCommand
                label="command to change Docker’s size"
                command={`${machineDockerCommand('on')} --memory 6 --cpus 4`}
              />
            </>
          )}
          <p className="m-0">
            {on
              ? 'To turn Docker off on the Mac, run this there. It deletes all containers, images and volumes in it:'
              : 'Run this in the Mac’s Terminal:'}
          </p>
          <MachineCommand
            label={`command to turn Docker ${on ? 'off' : 'on'}`}
            command={machineDockerCommand(on ? 'off' : 'on')}
          />
        </div>
      </details>
    </li>
  );
}
