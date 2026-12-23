import type { MembershipSummary, Role } from '@queueos/contracts';

export interface NavItem {
  label: string;
  to: string;
  roles?: readonly Role[];
  platformOnly?: boolean;
}

export const PRIMARY_NAV_ITEMS: readonly NavItem[] = [
  { label: 'Book', to: '/book' },
  { label: 'Join Queue', to: '/join' },
  { label: 'Display Board', to: '/display' },
  {
    label: 'My Bookings',
    to: '/me/appointments',
    roles: ['customer'],
  },
  {
    label: 'Reception',
    to: '/reception',
    roles: ['receptionist', 'branch_manager', 'org_admin'],
  },
  {
    label: 'Counter',
    to: '/counter',
    roles: ['service_agent', 'branch_manager', 'org_admin'],
  },
  {
    label: 'Analytics',
    to: '/analytics',
    roles: ['branch_manager', 'org_admin'],
  },
  {
    label: 'Admin',
    to: '/admin/branches',
    roles: ['branch_manager', 'org_admin'],
    platformOnly: false,
  },
];

export function resolveHomeRouteForMemberships(
  memberships: readonly MembershipSummary[],
  isPlatformAdmin: boolean,
): string {
  if (isPlatformAdmin) return '/admin/notifications';
  const active = memberships.find((m) => m.status === 'active');
  if (!active) return '/book';

  switch (active.role) {
    case 'receptionist':
      return active.branchId ? `/reception/${active.branchId}` : '/reception';
    case 'service_agent':
      return '/counter';
    case 'branch_manager':
    case 'org_admin':
      return active.branchId ? `/analytics` : '/admin/branches';
    case 'customer':
    default:
      return '/me/appointments';
  }
}

export function canSeeNavItem(
  item: NavItem,
  role: Role | null,
  isPlatformAdmin: boolean,
): boolean {
  if (isPlatformAdmin && item.to.startsWith('/admin')) return true;
  if (!item.roles) return true;
  if (!role) return false;
  return item.roles.includes(role);
}
