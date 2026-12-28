import type { MachineTool, UpdatableMachineTool } from '@simple-agent-manager/shared';
import { Alert, Button, Chip } from '@simple-agent-manager/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Wrench } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';

import { useQueryScope } from '../../hooks/useQueryScope';
import { requestMachineToolUpdate } from '../../lib/api/machines';
import { isSecondFactorSetupRequired } from '../../lib/api/two-factor';
import {
  howToUpdate,
  isUpdatable,
  toolName,
  updateIsOpen,
  updateNews,
} from '../../lib/machine-tools';
import { machineStatus } from '../../lib/own-machine';
import { MACHINE_TOOL_UPDATE_POLL_MS } from '../../lib/poll-intervals';
import { machineQueryKeys, machinesQueryOptions } from '../../lib/query-options';
import { timeAgo } from '../../lib/time-utils';
import { ConfirmDialog } from '../ConfirmDialog';
import { Section } from '../node/Section';
import { SectionHeader } from '../node/SectionHeader';
import { StepUpCancelledError, useStepUp } from '../two-factor/StepUp';

/** The versions of the owner's tools on their machine, and the button that updates one. */
export function MachineTools({ nodeId, openChats }: { nodeId: string; openChats: number }) {
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const { data } = useQuery({
    ...machinesQueryOptions(queryScope),
    refetchInterval: ({ state }) => {
      const machine = state.data?.machines.find((entry) => entry.nodeId === nodeId);
      return updateIsOpen(machine?.toolUpdate) ? MACHINE_TOOL_UPDATE_POLL_MS : false;
    },
  });
  const machine = data?.machines.find((entry) => entry.nodeId === nodeId);
  const [confirming, setConfirming] = useState<UpdatableMachineTool | null>(null);
  const { withStepUp, stepUpDialog } = useStepUp();
  const update = useMutation({
    mutationFn: (tool: UpdatableMachineTool) =>
      withStepUp(() => requestMachineToolUpdate(nodeId, { tool })),
    // Also after a refusal: another tab may have started one.
    onSettled: () => queryClient.invalidateQueries({ queryKey: machineQueryKeys.all(queryScope) }),
  });

  if (!machine?.tools?.length) return null;
  const online = machineStatus(machine)?.label === 'Online';
  const last = machine.toolUpdate;
  const busy = update.isPending || updateIsOpen(last);
  const news = last ? updateNews(last) : null;
  const failed = update.error && !(update.error instanceof StepUpCancelledError);

  return (
    <Section>
      <SectionHeader
        icon={<Wrench size={20} color="var(--sam-node-info-fg)" />}
        iconBg="var(--sam-node-info-tint)"
        title="Your tools"
        description="Programs of yours on this machine that chats depend on"
      />
      <ul className="m-0 grid list-none gap-0 p-0">
        {machine.tools.map((tool) => (
          <ToolRow
            key={tool.id}
            tool={tool}
            online={online}
            busy={busy}
            onUpdate={() => {
              update.reset();
              if (isUpdatable(tool.id)) setConfirming(tool.id);
            }}
          />
        ))}
      </ul>
      <div className="mt-4 grid gap-3 empty:hidden" aria-live="polite">
        {failed ? (
          <Alert variant="error">
            {isSecondFactorSetupRequired(update.error) ? (
              <>
                Updates need two-factor authentication, and your account does not have it yet.{' '}
                <Link to="/settings/security" className="text-accent">
                  Set it up
                </Link>
                , then come back.
              </>
            ) : update.error instanceof Error ? (
              update.error.message
            ) : (
              'Could not start the update.'
            )}
          </Alert>
        ) : (
          last &&
          news && (
            <Alert variant={news.tone}>
              <span className="[overflow-wrap:anywhere]">
                {news.text}{' '}
                <span className="whitespace-nowrap text-fg-muted">
                  {timeAgo(last.finishedAt ?? last.requestedAt)}
                </span>
              </span>
            </Alert>
          )
        )}
      </div>
      <ConfirmDialog
        isOpen={confirming !== null}
        onClose={() => setConfirming(null)}
        onConfirm={() => {
          if (confirming) update.mutate(confirming);
          setConfirming(null);
        }}
        variant="warning"
        title={`Update ${toolName(confirming ?? '')} on ${machine.name}?`}
        confirmLabel="Update"
        message={<UpdateTerms tool={toolName(confirming ?? '')} openChats={openChats} />}
      />
      {stepUpDialog}
    </Section>
  );
}

function ToolRow({
  tool,
  online,
  busy,
  onUpdate,
}: {
  tool: MachineTool;
  online: boolean;
  busy: boolean;
  onUpdate: () => void;
}) {
  const name = toolName(tool.id);
  const manual = howToUpdate(tool);
  return (
    <li className="flex flex-wrap items-center gap-3 border-0 border-t border-solid border-border-default py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className="grid min-w-0 flex-[1_1_16rem] gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold text-fg-primary">{name}</span>
          <span className="min-w-0 font-mono text-sm text-fg-primary [overflow-wrap:anywhere]">
            {tool.version}
          </span>
          {tool.old && (
            <Chip tone="warning" size="sm">
              Old
            </Chip>
          )}
        </div>
        <p className="m-0 text-sm text-fg-muted [overflow-wrap:anywhere]">
          {tool.old && 'Its makers no longer fix problems in this version. Chats still run here. '}
          {tool.latest && `Version ${tool.latest} is available. `}
          {!tool.canUpdate && manual.text}
          {!tool.canUpdate && manual.href && (
            <>
              {' '}
              <a href={manual.href} target="_blank" rel="noreferrer" className="text-accent">
                {manual.link}
              </a>
            </>
          )}
          {tool.canUpdate && !tool.old && !tool.latest && 'The machine knows no newer version.'}
        </p>
      </div>
      {tool.canUpdate && (
        <Button
          variant={tool.old || tool.latest ? 'primary' : 'secondary'}
          disabled={!online || busy}
          onClick={onUpdate}
        >
          {busy ? 'Updating…' : online ? `Update ${name}` : 'Machine is offline'}
        </Button>
      )}
    </li>
  );
}

/** What the person agrees to before they confirm with their second factor. */
function UpdateTerms({ tool, openChats }: { tool: string; openChats: number }) {
  return (
    <div className="grid gap-3 [overflow-wrap:anywhere]">
      <p className="m-0">
        {tool} restarts.{' '}
        {openChats === 0
          ? 'No chat is open on this machine now.'
          : openChats === 1
            ? 'The chat that is open on this machine is interrupted, and comes back by itself.'
            : `The ${openChats} chats that are open on this machine are interrupted, and come back by themselves.`}{' '}
        Containers of your own restart only if you set them up to do so.
      </p>
      <p className="m-0">
        Only {tool}&apos;s own packages change, from the package sources that are set up on the
        machine. If anything else would change, the machine stops and tells you.
      </p>
      <p className="m-0">
        Next, you confirm with your second factor. It protects you if someone else gets into your
        SAM session. It does not protect the machine from the people who run this SAM installation.
      </p>
    </div>
  );
}
