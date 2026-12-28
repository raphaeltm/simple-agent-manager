import type {
  MachinesResponse,
  MachineTool,
  NodeResponse,
  UpdatableMachineTool,
} from '@simple-agent-manager/shared';
import { Alert, Button, Chip } from '@simple-agent-manager/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Wrench } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';

import { useQueryScope } from '../../hooks/useQueryScope';
import { ApiClientError } from '../../lib/api/client';
import { requestMachineToolUpdate } from '../../lib/api/machines';
import { isSecondFactorSetupRequired } from '../../lib/api/two-factor';
import { signMachineUpdate } from '../../lib/machine-lock';
import {
  howToUpdate,
  isUpdatable,
  toolName,
  updateIsOpen,
  updateNews,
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
import { MachineLock } from './MachineLock';

/** The versions of the owner's tools on their machine, and the button that updates one. */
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
  const [confirming, setConfirming] = useState<UpdatableMachineTool | null>(null);
  const { withStepUp, stepUpDialog } = useStepUp();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: machineQueryKeys.all(queryScope) });
  const update = useMutation({
    onMutate: () => ({ before: machine?.toolUpdate?.id }),
    mutationFn: async (tool: UpdatableMachineTool) => {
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
  const waiting = updateIsOpen(last) ? 'Updating…' : null;
  const progress = update.isPending ? 'Confirming…' : waiting;
  // An update that appeared since then says more: this tab's request got through after all, or
  // another tab was first.
  const failed =
    update.error &&
    !(update.error instanceof StepUpCancelledError) &&
    last?.id === update.context?.before;
  const news = last && !update.isPending ? updateNews(last, online) : null;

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
          {machine.tools.map((tool) => (
            <ToolRow
              key={tool.id}
              tool={tool}
              online={online}
              progress={progress}
              terms={data.toolUpdates}
              refusing={machine.lock?.state === 'broken'}
              onUpdate={() => {
                update.reset();
                // The passkey signs what the machine said last, which must not be too old.
                void refresh();
                if (isUpdatable(tool.id)) setConfirming(tool.id);
              }}
            />
          ))}
        </ul>
        <MachineLock
          machine={machine}
          nodeId={nodeId}
          disabled={!online || progress !== null}
          onOpenChange={setLocking}
        />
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
        message={
          <UpdateTerms
            tool={toolName(confirming ?? '')}
            openChats={openChats}
            locked={machine.lock?.state === 'on'}
          />
        }
      />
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
  const manual = tool.canUpdate ? null : howToUpdate(tool, !terms.enabled);
  const allowed = terms.secondFactor && !terms.waitUntil && !refusing;
  const current = tool.canUpdate && !tool.latest;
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
          {tool.canUpdate && !terms.secondFactor && (
            <SetUpSecondFactor waitHours={terms.waitHours} />
          )}
          {tool.canUpdate &&
            terms.secondFactor &&
            terms.waitUntil &&
            `Your two-factor authentication changed a short time ago. To protect your machine, you can update from here again from ${formatDateTime(terms.waitUntil)}.`}
        </p>
      </div>
      {tool.canUpdate && (progress || allowed) && (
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

const inHours = (hours: number) => (hours === 1 ? 'an hour' : `${hours} hours`);

function Refusal({ error, waitHours }: { error: Error | null; waitHours: number }) {
  if (isSecondFactorSetupRequired(error)) return <SetUpSecondFactor waitHours={waitHours} />;
  if (error instanceof ApiClientError) return error.message;
  // From the passkey of a locked machine. Nothing was sent.
  if (error instanceof DOMException) return describeTwoFactorError(error);
  return 'Could not reach SAM. Check your connection, then try again.';
}

function SetUpSecondFactor({ waitHours }: { waitHours: number }) {
  return (
    <>
      Updates from here need two-factor authentication, which your account does not have yet.{' '}
      <Link to="/settings/security" className="text-accent underline">
        Set it up
      </Link>
      {waitHours === 0
        ? ', then come back.'
        : `. To protect your machine, updates from here start to work ${inHours(waitHours)} later.`}
    </>
  );
}

function interrupted(openChats: number): string {
  if (openChats === 0) return 'No chat is open on this machine now.';
  if (openChats === 1) {
    return 'The chat that is open on this machine stops working. It comes back, and goes on when you send a message.';
  }
  return `The ${openChats} chats that are open on this machine stop working. They come back, and go on when you send a message.`;
}

/** What the person agrees to before they confirm with their second factor. */
function UpdateTerms({
  tool,
  openChats,
  locked,
}: {
  tool: string;
  openChats: number;
  locked: boolean;
}) {
  return (
    <div className="grid gap-3 [overflow-wrap:anywhere]">
      <p className="m-0">
        {tool} restarts. {interrupted(openChats)} Your own containers restart only if you set them
        up to.
      </p>
      <p className="m-0">
        If anything besides {tool} would change, the machine stops and tells you.
      </p>
      <p className="m-0">
        {locked
          ? 'You use the passkey of this machine first. Then you confirm as you do in SAM, with your passkey or authenticator app. That protects'
          : 'You confirm with your passkey or authenticator app. That protects'}{' '}
        you if someone else gets into your account, but not from the people who run this SAM
        installation.
      </p>
    </div>
  );
}
