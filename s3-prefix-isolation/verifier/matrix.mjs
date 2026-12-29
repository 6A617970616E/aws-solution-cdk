// The access matrix, with no AWS dependency so it can also run offline (see test/).

export const PROBE_DIR = '_verify/';

/**
 * Every check is { as, op, via, key, expect }:
 *   as     app name, or 'verifier' for the verifier's own prefix-unrestricted identity
 *   via    access point ARN or bucket name
 *   key    object key, or the prefix for a list ('' lists everything)
 */
export function buildChecks(apps, bucket, runId) {
  const probe = (app, name) => `${app.prefix}${PROBE_DIR}${runId}/${name}`;
  const checks = [];
  const add = (as, op, via, key, allowed) =>
    checks.push({ as, op, via, key, expect: allowed ? 'ALLOW' : 'DENY' });

  for (const app of apps) {
    const can = (p) => app.permissions.includes(p);
    for (const target of apps) {
      const own = target === app;
      // Own access point: exactly the configured permissions, and only in the own prefix.
      add(app.name, 'read', app.accessPoint, probe(target, 'read'), own && can('read'));
      add(app.name, 'write', app.accessPoint, probe(target, 'write'), own && can('write'));
      add(app.name, 'delete', app.accessPoint, probe(target, 'delete'), own && can('delete'));
      add(app.name, 'list', app.accessPoint, target.prefix, own && can('list'));

      // The access point itself, whoever calls it: only its own prefix.
      add('verifier', 'read', app.accessPoint, probe(target, 'read'), own);
      add('verifier', 'list', app.accessPoint, target.prefix, own);

      // Someone else's access point: nothing, not even that prefix.
      if (!own) {
        add(app.name, 'read', target.accessPoint, probe(target, 'read'), false);
        add(app.name, 'write', target.accessPoint, probe(target, 'write'), false);
        add(app.name, 'list', target.accessPoint, target.prefix, false);
      }
    }
    add(app.name, 'list', app.accessPoint, '', false);
    add('verifier', 'list', app.accessPoint, '', false);

    // Around the access point, straight to the bucket: nothing, not even the own prefix.
    add(app.name, 'read', bucket, probe(app, 'read'), false);
    add(app.name, 'write', bucket, probe(app, 'write'), false);
    add(app.name, 'list', bucket, app.prefix, false);

    // Control: the verifier may read this prefix directly, so its denials above come from
    // the access point policy and not from its own IAM permissions.
    add('verifier', 'read', bucket, probe(app, 'read'), true);
  }
  return checks;
}

export function probeKeys(apps, runId) {
  return apps.flatMap((app) =>
    ['read', 'write', 'delete'].map((name) => `${app.prefix}${PROBE_DIR}${runId}/${name}`),
  );
}

/** `call(check)` resolves to 'ALLOW', 'DENY' or 'ERROR: ...'. Only an exact match passes. */
export async function runChecks(checks, call) {
  return Promise.all(
    checks.map(async (check) => {
      const actual = await call(check);
      return { ...check, actual, pass: actual === check.expect };
    }),
  );
}
