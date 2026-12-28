import { type AdminSettingDefinition, switchDefinition } from './admin-setting-definitions';

export type VmDockerSettingName = 'vmWorkspaces.rootlessDocker';

export const VM_DOCKER_SETTINGS: readonly AdminSettingDefinition[] = [
  switchDefinition(
    'vmWorkspaces.rootlessDocker',
    false,
    'Operations',
    'Run workspaces on rented machines on a Docker daemon owned by an ordinary machine user instead of root, so containers started through it no longer run as root on the machine. Devcontainer setup commands that run on the machine itself still run as root. Each machine keeps the choice it was created with: turning this on or off reaches machines created afterwards. Reads as off while settings are unavailable.',
    { unavailableValue: false }
  ),
];
