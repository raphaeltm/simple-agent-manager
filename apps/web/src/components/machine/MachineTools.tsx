import type {
  MachinesResponse,
  MachineTool,
  MachineToolAction,
  NodeResponse,
} from '@simple-agent-manager/shared';
import { Alert, Button, Chip } from '@simple-agent-manager/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Wrench } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { requestMachineToolUpdate } from '../../lib/api/machines';
import { isSecondFactorSetupRequired } from '../../lib/api/two-factor';
import { signMachineUpdate } from '../../lib/machine-lock';
import {
  howToUpdate,
  isContradicted,
  isUpdatable,
  switchAction,
  toolName,
  updateIsOpen,
  updateNews,
  updateProgress,
} from '../../lib/machine-tools';
import { machineStatus } from '../../lib/own-machine';
import { MACHINE_TOOL_UPDATE_POLL_MS, NODE_DETAIL_POLL_MS } from '../../lib/poll-intervals';
import { machineQueryKeys, machinesQueryOptions } from '../../lib/query-options';
import { formatDateTime } from '../../lib/time-utils';
import { ConfirmDialog } from '../ConfirmDialog';
import { Section } from '../node/Section';
import { SectionHeader } from '../node/SectionHeader';
import { describeTwoFactorError } from '../two-factor/SecondFactorForm';
import { StepUpCancelledError, useStepUp } from '../two-factor/StepUp';
import { DockerSwitchRow } from './DockerSwitchRow';
import { cannotAsk, MachineLock } from './MachineLock';
import { MacToolGuidance } from './MacToolGuidance';
import { FactorNeeded, SetUpSecondFactor, toolDialog, ToolTerms } from './ToolTerms';

/** The owner's tools on their machine: versions, updates, and the switch for the Docker of a Mac. */
export function MachineTools({ node, openChats }: { node: NodeResponse; openChats: number }) {
  const nodeId = node.id;
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const [locking, setLocking] = useState(false);
  const { data } = useQuery({
    ...machinesQueryOptions(queryScope),
    refetchInterval: ({ state }) => {
      const machine = state.data?.machines.find((entry) => entry.nodeId === nodeId);
      return locking || updateIsOpen(machine?.toolUpdate)
        ? MACHINE_TOOL_UPDATE_POLL_MS
        : NODE_DETAIL_POLL_MS;
    },
  });
  const machine = data?.machines.find((entry) => entry.nodeId === nodeId);
  const [confirming, setConfirming] = useState<MachineToolAction | null>(null);
  const { withStepUp, stepUpDialog } = useStepUp();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: machineQueryKeys.all(queryScope) });
  const update = useMutation({
    onMutate: () => ({ before: machine?.toolUpdate?.id }),
    mutationFn: async (tool: MachineToolAction) => {
      // First, because browsers show a passkey prompt only right after a click.
      const signature = machine && (await signMachineUpdate(machine, nodeId, tool));
      return withStepUp(() => requestMachineToolUpdate(nodeId, { tool, signature }), {
        always: true,
      });
    },
    // Also after a refusal: another tab may have started one.
    onSettled: refresh,
  });

  // The button that opened the dialogs is disabled by then, so the keyboard would start over.
  const content = useRef<HTMLDivElement>(null);
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !update.isPending && document.activeElement === document.body) {
      content.current?.focus();
    }
    wasPending.current = update.isPending;
  }, [update.isPending]);

  if (!data || !machine?.tools?.length) return null;
  const online = machineStatus(node)?.label === 'Online';
  const last = machine.toolUpdate;
  const waiting = last && updateIsOpen(last) ? updateProgress(last) : null;
  const progress = update.isPending ? 'Confirming…' : waiting;
  // An update that appeared since then says more: this tab's request got through after all, or
  // another tab was first.
  const failed =
    update.error &&
    !(update.error instanceof StepUpCancelledError) &&
    last?.id === update.context?.before;
  const news =
    last && !update.isPending && !isContradicted(last, machine.tools)
      ? updateNews(last, online)
      : null;
  const ask = (action: MachineToolAction) => {
    update.reset();
    // The passkey signs what the machine said last, which must not be too old.
    void refresh();
    setConfirming(action);
  };

  return (
    <Section>
      <SectionHeader
        icon={<Wrench size={20} color="var(--sam-node-info-fg)" />}
        iconBg="var(--sam-node-info-tint)"
        title="Your tools"
        description="Programs of yours on this machine that chats depend on"
      />
      <div
        ref={content}
        tabIndex={-1}
        aria-label="Your tools"
        role="group"
        className="outline-none"
      >
        <ul className="m-0 grid list-none gap-0 p-0">
          {machine.tools.map((tool) => {
            const shared = {
              tool,
              online,
              progress,
              terms: data.toolUpdates,
              refusing: machine.lock?.state === 'broken' || cannotAsk(machine.lock),
            };
            const action = switchAction(tool);
            return action ? (
              <DockerSwitchRow key={tool.id} {...shared} onSwitch={() => ask(action)} />
            ) : (
              <ToolRow
                key={tool.id}
                {...shared}
                onUpdate={() => isUpdatable(tool.id) && ask(tool.id)}
              />
            );
          })}
        </ul>
        <div className="grid" aria-live="polite">
          {failed ? (
            <Alert variant="error" role={null} className="mt-4">
              <Refusal error={update.error} waitHours={data.toolUpdates.waitHours} />
            </Alert>
          ) : (
            last &&
            news && (
              <Alert variant={news.tone} role={null} className="mt-4">
                <span className="[overflow-wrap:anywhere]">
                  {news.text}{' '}
                  <span className="whitespace-nowrap text-fg-muted">
                    {formatDateTime(last.finishedAt ?? last.requestedAt)}
                  </span>
                </span>
              </Alert>
            )
          )}
        </div>
        <MachineLock
          machine={machine}
          nodeId={nodeId}
          enabled={data.toolUpdates.enabled}
          disabled={!online || progress !== null}
          onFollow={setLocking}
        />
      </div>
      {confirming && (
        <ConfirmDialog
          isOpen
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            update.mutate(confirming);
            setConfirming(null);
          }}
          {...toolDialog(confirming, machine.name)}
          message={
            <ToolTerms
              action={confirming}
              openChats={openChats}
              locked={machine.lock?.state === 'on'}
            />
          }
        />
      )}
      {stepUpDialog}
    </Section>
  );
}

function ToolRow({
  tool,
  online,
  progress,
  terms,
  refusing,
  onUpdate,
}: {
  tool: MachineTool;
  online: boolean;
  progress: string | null;
  terms: MachinesResponse['toolUpdates'];
  /** The machine takes no update until its owner repaired something there. */
  refusing: boolean;
  onUpdate: () => void;
}) {
  const name = toolName(tool.id);
  const apple = tool.id === 'macos' || tool.id === 'xcode';
  const canUpdate = tool.canUpdate && isUpdatable(tool.id);
  const manual = apple || canUpdate ? null : howToUpdate(tool, !terms.enabled);
  const allowed = terms.secondFactor && !terms.waitUntil && !refusing;
  const current = canUpdate && !tool.latest;
  return (
    <li className="flex flex-wrap items-center gap-3 border-0 border-t border-solid border-border-default py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className="grid min-w-0 flex-[1_1_16rem] gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold text-fg-primary">{name}</span>
          <span className="min-w-0 font-mono text-sm text-fg-primary [overflow-wrap:anywhere]">
            {tool.version === 'unknown' ? 'Version unknown' : tool.version}
          </span>
          {tool.old && (
            <Chip tone="warning" size="sm">
              Old
            </Chip>
          )}
        </div>
        <p className="m-0 text-sm text-fg-muted [overflow-wrap:anywhere]">
          {tool.old && 'Its makers no longer fix problems in this version. Chats still run here. '}
          {!apple && tool.latest && `Version ${tool.latest} is available. `}
          {manual?.text}
          {manual?.href && (
            <>
              {' '}
              <a
                href={manual.href}
                target="_blank"
                rel="noreferrer"
                className="text-accent underline"
              >
                {manual.link}
              </a>
            </>
          )}
          {current && 'The machine has found no newer version. '}
          {canUpdate && <FactorNeeded terms={terms} />}
        </p>
        {apple && <MacToolGuidance tool={tool} />}
      </div>
      {canUpdate && (progress || allowed) && (
        <Button
          variant={tool.latest ? 'primary' : 'secondary'}
          disabled={!online || progress !== null}
          onClick={onUpdate}
        >
          {progress ?? (online ? `Update ${name}` : 'Machine is offline')}
        </Button>
      )}
    </li>
  );
}

function Refusal({ error, waitHours }: { error: Error | null; waitHours: number }) {
  if (isSecondFactorSetupRequired(error)) return <SetUpSecondFactor waitHours={waitHours} />;
  return describeTwoFactorError(error);
}
