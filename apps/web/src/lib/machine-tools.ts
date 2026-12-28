/** How the app names the tools on a person's own machine, and says how an update of one went. */
import {
  type MachineTool,
  type MachineToolUpdate,
  UPDATABLE_MACHINE_TOOLS,
  type UpdatableMachineTool,
} from '@simple-agent-manager/shared';

const TOOL_NAMES: Record<string, string> = { docker: 'Docker', macos: 'macOS', xcode: 'Xcode' };

export const toolName = (id: string): string => TOOL_NAMES[id] ?? id;

export function isUpdatable(id: string): id is UpdatableMachineTool {
  return (UPDATABLE_MACHINE_TOOLS as readonly string[]).includes(id);
}

export const updateIsOpen = (update: MachineToolUpdate | null | undefined): boolean =>
  update?.status === 'requested' || update?.status === 'running';

/** How to update a tool that SAM does not update on this machine. */
export function howToUpdate(tool: MachineTool): { text: string; href?: string; link?: string } {
  switch (tool.id) {
    case 'macos':
      return { text: 'Update it on the Mac, in System Settings, General, Software Update.' };
    case 'xcode':
      return {
        text: 'Update it on the Mac, in the App Store. Then open Xcode once, so that it can finish.',
      };
    case 'docker':
      return {
        text: 'SAM cannot update Docker on this machine. Update it there, the way it was installed.',
        href: 'https://docs.docker.com/engine/install/',
        link: "Docker's instructions",
      };
    default:
      return { text: 'Update it on the machine itself.' };
  }
}

export interface UpdateNews {
  tone: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

/** What the page says about the last update. */
export function updateNews(update: MachineToolUpdate): UpdateNews {
  const tool = toolName(update.tool);
  switch (update.status) {
    case 'requested':
      return {
        tone: 'info',
        text: 'Waiting for the machine to pick it up. That can take two minutes.',
      };
    case 'running':
      return {
        tone: 'info',
        text: `The machine is updating ${tool}. New chats start there when it is done.`,
      };
    case 'succeeded':
      return {
        tone: 'success',
        text: update.toVersion
          ? `${tool} was updated${update.fromVersion ? ` from ${update.fromVersion}` : ''} to ${update.toVersion}.`
          : `${tool} was updated.`,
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

function failure({ problem, packages }: MachineToolUpdate, tool: string): string {
  const named = packages.length > 0 ? `: ${packages.join(', ')}` : '';
  switch (problem) {
    case 'unknown_tool':
    case 'not_updatable':
      return `SAM cannot update ${tool} on this machine. Nothing was changed.`;
    case 'unfinished_packages':
      return 'An earlier installation on the machine is unfinished, so nothing was changed. Run "sudo dpkg --configure -a" there, then try again.';
    case 'held':
      return `Someone fixed the version of these packages on the machine, so nothing was changed${named}.`;
    case 'other_packages':
      return `The update would also change packages that do not belong to ${tool}, so nothing was changed${named}. Update it on the machine itself.`;
    case 'sources_unreachable':
      return 'The machine could not read its package sources, so nothing was changed. Run "sudo apt-get update" there to see why.';
    case 'package_manager':
      return `Installing the update failed on the machine. Its log says why: "sudo journalctl -u sam-tool-update".`;
    case 'tool_silent':
      return `The update was installed, but ${tool} does not answer. Look at the machine itself: "sudo systemctl status docker".`;
    case 'interrupted':
      return `The update of ${tool} was cut off, for example by a restart of the machine. Try again.`;
    default:
      return `The update of ${tool} failed on the machine.`;
  }
}
