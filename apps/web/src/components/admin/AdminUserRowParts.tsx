/**
 * Row parts for Admin → Users (`pages/AdminUsers.tsx`): avatar, role and status badges, the
 * per-user actions, and the two-factor badge and reset control.
 */
import type { AdminUser } from '@simple-agent-manager/shared';
import { Button, StatusBadge } from '@simple-agent-manager/ui';

export function UserAvatar({ user }: { user: AdminUser }) {
  if (user.avatarUrl) {
    return <img src={user.avatarUrl} alt="" className="w-8 h-8 rounded-full shrink-0" />;
  }
  return (
    <div className="w-8 h-8 rounded-full bg-surface-hover flex items-center justify-center text-xs font-semibold text-fg-muted shrink-0">
      {(user.name || user.email)[0]?.toUpperCase()}
    </div>
  );
}

export function UserRoleBadge({ role }: { role: string }) {
  if (role === 'superadmin') return <StatusBadge status="running" label="Superadmin" />;
  if (role === 'admin') return <StatusBadge status="creating" label="Admin" />;
  return <span className="text-fg-muted text-sm">User</span>;
}

export function UserStatusBadge({ status }: { status: string }) {
  if (status === 'active') return <StatusBadge status="running" label="Active" />;
  if (status === 'pending') return <StatusBadge status="pending" label="Pending" />;
  return <StatusBadge status="error" label="Suspended" />;
}

export function UserActions({
  user,
  isLoading,
  onAction,
  onRoleChange,
}: {
  user: AdminUser;
  isLoading: boolean;
  onAction: (id: string, action: 'approve' | 'suspend') => void;
  onRoleChange: (id: string, role: 'admin' | 'user') => void;
}) {
  return (
    <>
      {user.status === 'pending' && (
        <Button
          size="sm"
          variant="primary"
          onClick={() => onAction(user.id, 'approve')}
          disabled={isLoading}
        >
          {isLoading ? 'Approving...' : 'Approve'}
        </Button>
      )}
      {user.status === 'active' && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onAction(user.id, 'suspend')}
          disabled={isLoading}
        >
          Suspend
        </Button>
      )}
      {user.status === 'suspended' && (
        <Button
          size="sm"
          variant="primary"
          onClick={() => onAction(user.id, 'approve')}
          disabled={isLoading}
        >
          {isLoading ? 'Restoring...' : 'Restore'}
        </Button>
      )}
      {user.status === 'active' && user.role === 'user' && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onRoleChange(user.id, 'admin')}
          disabled={isLoading}
        >
          Make Admin
        </Button>
      )}
      {user.status === 'active' && user.role === 'admin' && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onRoleChange(user.id, 'user')}
          disabled={isLoading}
        >
          Remove Admin
        </Button>
      )}
    </>
  );
}

/** An enrolment fact, not a live state: a neutral chip, not a status colour. */
export function TwoFactorBadge() {
  return (
    <span className="rounded-full bg-inset px-2 py-0.5 text-xs font-semibold text-fg-secondary">
      2FA
    </span>
  );
}

export function ResetTwoFactorButton({
  email,
  disabled,
  onClick,
}: {
  readonly email: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={onClick}
      disabled={disabled}
      aria-label={`Reset 2FA for ${email}`}
    >
      Reset 2FA
    </Button>
  );
}
