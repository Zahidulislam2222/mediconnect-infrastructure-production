/** Roles from the verified token's groups: one reading for every service (T8-30). "doctors" is the older group name. */
const GROUPS = { doctor: ['doctor', 'doctors'], staff: ['staff'], admin: ['admin'] } as const;

export function hasRole(groups: unknown, role: keyof typeof GROUPS): boolean {
    return Array.isArray(groups) && groups.some(group => typeof group === 'string' && (GROUPS[role] as readonly string[]).includes(group.toLowerCase()));
}
