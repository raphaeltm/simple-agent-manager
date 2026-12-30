/** How the app names the tools on a person's own machine, and says how an update of one went. */
import {
  type MachineTool,
  type MachineToolAction,
  type MachineToolUpdate,
  UPDATABLE_MACHINE_TOOLS,
  type UpdatableMachineTool,
} from '@simple-agent-manager/shared';

import { machineDockerCommand } from './own-machine';

const TOOL_NAMES: Record<string, string> = { docker: 'Docker', macos: 'macOS', xcode: 'Xcode' };

export const toolName = (id: string): string => TOOL_NAMES[id] ?? id;

export function isUpdatable(id: string): id is UpdatableMachineTool {
  return (UPDATABLE_MACHINE_TOOLS as readonly string[]).includes(id);
}

/** What the switch of a tool does next, or null for a tool without one. */
export function switchAction(tool: MachineTool): MachineToolAction | null {
  if (tool.id !== 'docker' || !tool.switch) return null;
  return tool.switch === 'on' ? 'docker-off' : 'docker-on';
}

/** What an action switches Docker to, or null for an update. */
const switchesTo = (action: string): 'on' | 'off' | null =>
  action === 'docker-on' ? 'on' : action === 'docker-off' ? 'off' : null;

export const updateIsOpen = (
  update: Pick<MachineToolUpdate, 'status'> | null | undefined
): boolean => update?.status === 'requested' || update?.status === 'running';

/** How to update a tool that SAM does not update on this machine. */
export function howToUpdate(
  tool: MachineTool,
  turnedOff = false
): { text: string; href?: string; link?: string } {
  if (tool.id === 'docker') {
    return {
      text: turnedOff
        ? 'Updates from SAM are turned off on this installation. Update it on the machine, the way it was installed.'
        : 'SAM cannot update Docker on this machine. Update it there, the way it was installed.',
      href: 'https://docs.docker.com/engine/install/',
      link: "Docker's instructions",
    };
  }
  return { text: 'Update it on the machine itself.' };
}

/** The button's text while the machine works on it. */
export function updateProgress({ tool }: MachineToolUpdate): string {
  const to = switchesTo(tool);
  return to ? `Turning ${to}…` : 'Updating…';
}

/** Docker was switched again since then, by the command on the Mac. So this is no news any more. */
export function isContradicted({ tool, status }: MachineToolUpdate, tools: MachineTool[]): boolean {
  const to = switchesTo(tool);
  const now = tools.find(({ id }) => id === 'docker')?.switch;
  if (to === null || updateIsOpen({ status })) return false;
  return status === 'succeeded' || status === 'current' ? now !== to : now === to;
}

export interface UpdateNews {
  tone: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

/** What the page says about the last update. */
export function updateNews(update: MachineToolUpdate, online = true): UpdateNews {
  const to = switchesTo(update.tool);
  if (to && update.status !== 'requested') return switchNews(update, to, online);
  const tool = toolName(update.tool);
  switch (update.status) {
    case 'requested':
      return {
        tone: 'info',
        text: online
          ? 'Waiting for the machine to pick it up. That can take two minutes.'
          : 'The machine is offline. If it does not come back in a few minutes, the request expires and nothing changes.',
      };
    case 'running':
      return {
        tone: 'info',
        text: online
          ? `The machine is updating ${tool}. New chats start there when it is done.`
          : `The machine went offline while it was updating ${tool}. When it is back, it says how the update ended.`,
      };
    case 'succeeded':
      return {
        tone: 'success',
        text: updated(update, tool),
      };
    case 'current':
      return {
        tone: 'success',
        text: `The machine has the newest ${tool} that its package sources offer.`,
      };
    case 'expired':
      return {
        tone: 'warning',
        text: `The machine did not pick up the update of ${tool} in time, so nothing was changed. Check that it is online, then try again.`,
      };
    case 'lost':
      return {
        tone: 'warning',
        text: `The machine began to update ${tool} and never said how it ended. Look at the machine itself.`,
      };
    case 'failed':
      return { tone: 'error', text: failure(update, tool) };
  }
}

function switchNews(
  { status, problem }: MachineToolUpdate,
  to: 'on' | 'off',
  online: boolean
): UpdateNews {
  switch (status) {
    case 'requested':
    case 'running':
      if (!online) {
        return {
          tone: 'info',
          text: `The Mac went offline while it was turning Docker ${to}. When it is back, it says how that ended.`,
        };
      }
      return {
        tone: 'info',
        text:
          to === 'on'
            ? 'The Mac is downloading and starting Docker. That can take a few minutes. Chats go on meanwhile.'
            : 'The Mac is turning Docker off and deleting what is in it.',
      };
    case 'succeeded':
    case 'current':
      return {
        tone: 'success',
        text:
          to === 'on'
            ? 'Docker is on. New chats can use it now. Open chats can use it after they sleep and wake up.'
            : 'Docker is off, and everything that was in it is deleted.',
      };
    case 'expired':
      return {
        tone: 'warning',
        text: 'The Mac did not pick up the request in time, so nothing was changed. Check that it is online, then try again.',
      };
    case 'lost':
      return {
        tone: 'warning',
        text: `The Mac began to turn Docker ${to} and never said how that ended. Look at the Mac itself.`,
      };
    case 'failed':
      return { tone: 'error', text: switchFailure(problem, to) };
  }
}

function switchFailure(problem: string | null, to: 'on' | 'off'): string {
  switch (problem) {
    case 'not_downloaded':
      return 'The Mac could not download Docker, so it stays off. Check the Mac’s internet connection and its free disk space, then try again.';
    case 'not_started':
      return 'Docker did not start on the Mac, so it stays off. The log there says why: "sudo tail -n 60 /opt/sam/state/machine.log".';
    case 'not_removed':
      return `The Mac could not remove Docker completely, so it still shows as on. Chats that start now cannot use it. Try again, or run "${machineDockerCommand('off')}" there to see why.`;
    case 'locked':
      return 'The lock on the machine did not accept this, so nothing was changed. Reload this page, then try again.';
    case 'interrupted':
      return `Turning Docker ${to} was cut off, for example by a restart of the Mac. Try again.`;
    case 'unknown_tool':
      return 'The version of SAM on the Mac cannot do this from here. Nothing was changed.';
    default:
      return `Turning Docker ${to} failed on the Mac.`;
  }
}

function updated({ fromVersion, toVersion }: MachineToolUpdate, tool: string): string {
  if (!toVersion) return `${tool} was updated.`;
  if (toVersion === fromVersion) {
    return `${tool} was updated with a fix. Its version is still ${toVersion}.`;
  }
  const before = fromVersion ? ` from ${fromVersion}` : '';
  return `${tool} was updated${before} to ${toVersion}.`;
}

function failure({ problem, packages }: MachineToolUpdate, tool: string): string {
  const named = packages.length > 0 ? `: ${packages.join(', ')}` : '';
  switch (problem) {
    case 'unknown_tool':
    case 'not_updatable':
      return `SAM cannot update ${tool} on this machine. Nothing was changed.`;
    case 'locked':
      return 'The lock on the machine did not accept this update, so nothing was changed. Reload this page, then try again.';
    case 'unfinished_packages':
      return "An earlier installation on the machine is unfinished, so nothing was changed. Finish or repair it with the machine's package manager, then try again.";
    case 'held':
      return `Packages on the machine are set to stay at their version, so nothing was changed${named}.`;
    case 'other_packages':
      return `The update would also change packages that do not belong to ${tool}, so nothing was changed${named}. Update it on the machine itself.`;
    case 'sources_unreachable':
      return 'The machine could not read all of its package sources, so nothing was changed. Check its package sources, network connection and package-manager logs, then try again.';
    case 'package_manager':
      return 'The update did not work on the machine. Check its package-manager logs before trying again.';
    case 'tool_silent':
      return `${tool} does not answer on the machine, so the update did not finish. Look at the machine itself: "sudo systemctl status docker".`;
    case 'interrupted':
      return `The update of ${tool} was cut off, for example by a restart of the machine. Try again.`;
    default:
      return `The update of ${tool} failed on the machine.`;
  }
}
