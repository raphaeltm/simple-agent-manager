import { type AdminSettingDefinition, switchDefinition } from './admin-setting-definitions';

export type VmDockerSettingName = 'vmWorkspaces.rootlessDocker';

export const VM_DOCKER_SETTINGS: readonly AdminSettingDefinition[] = [
  switchDefinition(
    'vmWorkspaces.rootlessDocker',
    // Stays off by default until every check in
    // tasks/backlog/2026-12-29-rootless-docker-default-on-preconditions.md passes. The node reboot
    // check there is Raphaël's condition for turning it on (ask 01MB10BSC6B41PVX5KJA5ET6YE).
    false,
    'Operations',
    'Run workspaces on rented machines on a Docker daemon owned by an ordinary machine user instead of root, so containers started through it no longer run as root on the machine. Repository setup on the machine (the devcontainer CLI and the initializeCommand of the repository) runs as that user too, so a setup command that needs root fails. Each machine keeps the choice it was created with: turning this on or off reaches machines created afterwards. Not yet checked across a machine reboot. Reads as off while settings are unavailable.',
    // Off during a settings outage is the safe reading only while the default is off. Revisit
    // before turning the default on: tasks/backlog/2026-12-28-rootless-docker-settings-outage-default.md
    { unavailableValue: false }
  ),
];
