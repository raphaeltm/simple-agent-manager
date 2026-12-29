/** What a person has to know and do before a machine changes one of their tools. */
import type { MachinesResponse, MachineToolAction } from '@simple-agent-manager/shared';
import { Link } from 'react-router';

import { toolName } from '../../lib/machine-tools';
import { formatDateTime } from '../../lib/time-utils';

const inHours = (hours: number) => (hours === 1 ? 'an hour' : `${hours} hours`);

/** Why this person cannot change a tool from here yet, or nothing if they can. */
export function FactorNeeded({ terms }: { terms: MachinesResponse['toolUpdates'] }) {
  if (!terms.secondFactor) return <SetUpSecondFactor waitHours={terms.waitHours} />;
  if (!terms.waitUntil) return null;
  return `Your two-factor authentication changed a short time ago. To protect your machine, you can change it from here again from ${formatDateTime(terms.waitUntil)}.`;
}

export function SetUpSecondFactor({ waitHours }: { waitHours: number }) {
  return (
    <>
      Changes from here need two-factor authentication, which your account does not have yet.{' '}
      <Link to="/settings/security" className="text-accent underline">
        Set it up
      </Link>
      {waitHours === 0
        ? ', then come back.'
        : `. To protect your machine, changes from here start to work ${inHours(waitHours)} later.`}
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

/** The dialog in which the person agrees, before they confirm with their second factor. */
export function toolDialog(
  action: MachineToolAction,
  machine: string
): { title: string; confirmLabel: string; variant: 'warning' | 'danger' } {
  if (action === 'docker-on') {
    return { title: `Turn on Docker on ${machine}?`, confirmLabel: 'Turn on', variant: 'warning' };
  }
  if (action === 'docker-off') {
    return {
      title: `Turn off Docker on ${machine}?`,
      confirmLabel: 'Turn off and delete',
      variant: 'danger',
    };
  }
  return {
    title: `Update ${toolName(action)} on ${machine}?`,
    confirmLabel: 'Update',
    variant: 'warning',
  };
}

export function ToolTerms({
  action,
  openChats,
  locked,
}: {
  action: MachineToolAction;
  openChats: number;
  locked: boolean;
}) {
  return (
    <div className="grid gap-3 [overflow-wrap:anywhere]">
      <WhatHappens action={action} openChats={openChats} />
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

function WhatHappens({ action, openChats }: { action: MachineToolAction; openChats: number }) {
  if (action === 'docker-on') {
    return (
      <>
        <p className="m-0">
          <strong className="text-fg-primary">
            Your chats on this Mac are then less separate from each other.
          </strong>{' '}
          They share one Docker. With it, one chat can change the project files of another, and
          through them get at the accounts that chat is signed in to. Leave Docker off if you would
          not trust your chats with each other’s projects.
        </p>
        <p className="m-0">
          SAM downloads Docker, which takes a few minutes. Open chats go on. They can use Docker
          after they sleep and wake up. While it is on, it uses up to a quarter of the Mac’s memory,
          at most 8 GB, and up to 60 GB of disk.
        </p>
      </>
    );
  }
  if (action === 'docker-off') {
    return (
      <p className="m-0">
        <strong className="text-fg-primary">
          This deletes all containers, images and volumes in it,
        </strong>{' '}
        also databases that your projects keep there. The project files of your chats stay, and the
        chats go on without Docker.
      </p>
    );
  }
  const tool = toolName(action);
  return (
    <>
      <p className="m-0">
        {tool} restarts. {interrupted(openChats)} Your own containers restart only if you set them
        up to.
      </p>
      <p className="m-0">
        If anything besides {tool} would change, the machine stops and tells you.
      </p>
    </>
  );
}
