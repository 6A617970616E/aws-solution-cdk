export type Permission = 'read' | 'write' | 'delete' | 'list';

export interface AppConfig {
  /** Used in the access point name and stack outputs. */
  readonly name: string;
  /** The only prefix this app can reach. Must end with "/". */
  readonly prefix: string;
  /** What the app may do inside its prefix. */
  readonly permissions: readonly Permission[];
}

export const APPS: readonly AppConfig[] = [
  { name: 'orders', prefix: 'orders/', permissions: ['read', 'write', 'delete', 'list'] },
  { name: 'billing', prefix: 'billing/', permissions: ['read', 'write', 'list'] },
  { name: 'reports', prefix: 'reports/', permissions: ['read', 'list'] },
];

export const OBJECT_ACTIONS: Record<Exclude<Permission, 'list'>, string> = {
  read: 's3:GetObject',
  write: 's3:PutObject',
  delete: 's3:DeleteObject',
};

export function validateApps(apps: readonly AppConfig[]): void {
  for (const app of apps) {
    if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(app.name)) {
      throw new Error(`Invalid app name "${app.name}": use lowercase letters, digits and hyphens`);
    }
    // Wildcards would widen the policies; the trailing "/" keeps "app/" from matching "app-2/".
    if (!/^([A-Za-z0-9_.-]+\/)+$/.test(app.prefix)) {
      throw new Error(`Invalid prefix "${app.prefix}": expected something like "orders/"`);
    }
    if (!app.permissions.some((p) => p !== 'list')) {
      throw new Error(`App "${app.name}" needs at least one of read, write, delete`);
    }
  }
  if (new Set(apps.map((a) => a.name)).size !== apps.length) {
    throw new Error('App names must be unique');
  }
  for (const a of apps) {
    for (const b of apps) {
      if (a !== b && a.prefix.startsWith(b.prefix)) {
        throw new Error(`Prefix "${a.prefix}" overlaps "${b.prefix}"`);
      }
    }
  }
}
