/**
 * A deliberately small model of how S3 authorizes same-account requests, covering only the policy
 * features this stack uses. It catches policy mistakes before a deploy; the verifier Lambda
 * remains the real proof. Unknown condition operators throw instead of being ignored.
 */
const ACCOUNT = '111122223333';
const BUCKET = 'data-lake';
const BUCKET_ARN = `arn:aws:s3:::${BUCKET}`;

type Json = any;
type Context = Record<string, string | undefined>;

export const ACTIONS: Record<string, string> = {
  read: 's3:GetObject',
  write: 's3:PutObject',
  delete: 's3:DeleteObject',
  list: 's3:ListBucket',
};

const list = (x: Json): Json[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);
const like = (pattern: string, value: string) =>
  new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
  ).test(value);

/** Replaces the CloudFormation intrinsics in a template with fixed values. */
export function resolveIntrinsics(x: Json, resources: Json): Json {
  if (Array.isArray(x)) return x.map((v) => resolveIntrinsics(v, resources));
  if (x === null || typeof x !== 'object') return x;
  if (x.Ref === 'AWS::AccountId') return ACCOUNT;
  if (x.Ref === 'AWS::Partition') return 'aws';
  if (x.Ref) return resources[x.Ref]?.Type === 'AWS::S3::Bucket' ? BUCKET : x.Ref;
  if (x['Fn::GetAtt']) {
    const [id] = x['Fn::GetAtt'];
    return resources[id]?.Type === 'AWS::S3::Bucket'
      ? BUCKET_ARN
      : `arn:aws:iam::${ACCOUNT}:role/${id}`;
  }
  if (x['Fn::Join']) {
    const [sep, parts] = x['Fn::Join'];
    return resolveIntrinsics(parts, resources).join(sep);
  }
  return Object.fromEntries(
    Object.entries(x).map(([k, v]) => [k, resolveIntrinsics(v, resources)]),
  );
}

function conditionsMatch(conditions: Json, ctx: Context): boolean {
  return Object.entries(conditions ?? {}).every(([op, keys]) =>
    Object.entries(keys as Json).every(([key, wanted]) => {
      const actual = ctx[key];
      const any = (f: (w: string) => boolean) => list(wanted).some(f);
      switch (op) {
        case 'StringEquals':
        case 'Bool':
          return actual !== undefined && any((w) => w === actual);
        case 'StringLike':
          return actual !== undefined && any((w) => like(w, actual));
        case 'StringNotLike': // negated operators match when the key is absent
          return actual === undefined || !any((w) => like(w, actual));
        default:
          throw new Error(`Condition operator not modelled: ${op}`);
      }
    }),
  );
}

function matches(s: Json, action: string, resource: string, ctx: Context): boolean {
  if (s.NotAction || s.NotPrincipal) throw new Error('NotAction/NotPrincipal not modelled');
  const resourceMatches = s.NotResource
    ? !list(s.NotResource).some((r) => like(r, resource))
    : list(s.Resource).some((r) => like(r, resource));
  return (
    resourceMatches &&
    list(s.Action).some((a) => like(a, action)) &&
    conditionsMatch(s.Condition, ctx)
  );
}

/** One layer (access point, or bucket): its resource policy plus the caller's IAM policy. */
function layerAllows(
  role: string,
  identity: Json[],
  resourcePolicy: Json[],
  action: string,
  resource: string,
  ctx: Context,
): boolean {
  const names = (s: Json, arn: string) => list(s.Principal?.AWS).some((p) => p === '*' || p === arn);
  const root = `arn:aws:iam::${ACCOUNT}:root`;
  const fromIdentity = identity.filter((s) => matches(s, action, resource, ctx));
  const fromResource = resourcePolicy.filter((s) => matches(s, action, resource, ctx));
  const denied =
    fromIdentity.some((s) => s.Effect === 'Deny') ||
    fromResource.some((s) => s.Effect === 'Deny' && (names(s, role) || names(s, root)));
  if (denied) return false;
  // An Allow for the account root only delegates to IAM: on its own it grants a role nothing.
  return (
    fromIdentity.some((s) => s.Effect === 'Allow') ||
    fromResource.some((s) => s.Effect === 'Allow' && names(s, role))
  );
}

export interface Model {
  bucket: string;
  apps: Json[];
  authorize(check: { as: string; op: string; via: string; key: string }): 'ALLOW' | 'DENY';
}

export function buildModel(template: Json): Model {
  const r = resolveIntrinsics(template.Resources, template.Resources);
  const ofType = (type: string): [string, Json][] =>
    Object.entries<Json>(r).filter(([, v]) => v.Type === type);

  const [verifierFn] = ofType('AWS::Lambda::Function')
    .map(([, v]) => v.Properties)
    .filter((p) => p.Environment?.Variables?.APPS);
  // toJsonString() yields a Fn::Join whose pieces resolve to plain JSON text.
  const apps = JSON.parse(verifierFn.Environment.Variables.APPS);
  const roleOf: Record<string, string> = { verifier: verifierFn.Role };
  for (const app of apps) roleOf[app.name] = app.roleArn;

  const identityOf = (roleArn: string): Json[] => {
    const id = roleArn.split('/').pop()!;
    return [
      ...list(r[id].Properties.Policies).flatMap((p) => p.PolicyDocument.Statement),
      ...ofType('AWS::IAM::Policy')
        .filter(([, v]) => v.Properties.Roles.includes(id))
        .flatMap(([, v]) => v.Properties.PolicyDocument.Statement),
    ];
  };
  const bucketPolicy = ofType('AWS::S3::BucketPolicy')[0][1].Properties.PolicyDocument.Statement;
  const accessPointPolicy = Object.fromEntries(
    ofType('AWS::S3::AccessPoint').map(([, v]) => [
      `arn:aws:s3:us-east-1:${ACCOUNT}:accesspoint/${v.Properties.Name}`,
      v.Properties.Policy.Statement,
    ]),
  );

  return {
    bucket: BUCKET,
    apps,
    authorize({ as, op, via, key }) {
      const role = roleOf[as];
      const identity = identityOf(role);
      const viaAccessPoint = via !== BUCKET;
      const isList = op === 'list';
      const ctx: Context = {
        'aws:SecureTransport': 'true',
        's3:prefix': isList && key !== '' ? key : undefined,
        's3:DataAccessPointArn': viaAccessPoint ? via : undefined,
        's3:DataAccessPointAccount': viaAccessPoint ? ACCOUNT : undefined,
      };
      const layer = (policy: Json[], resource: string) =>
        layerAllows(role, identity, policy, ACTIONS[op], resource, ctx);

      const bucketOk = layer(bucketPolicy, isList ? BUCKET_ARN : `${BUCKET_ARN}/${key}`);
      const accessPointOk =
        !viaAccessPoint || layer(accessPointPolicy[via], isList ? via : `${via}/object/${key}`);
      return bucketOk && accessPointOk ? 'ALLOW' : 'DENY';
    },
  };
}
