import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import type { AppConfig } from '../lib/apps';
import { PrefixIsolationStack } from '../lib/stack';
import { buildModel } from './policy-model';

const load = () => import('../verifier/matrix.mjs');

function synth(apps?: readonly AppConfig[]): any {
  const stack = new PrefixIsolationStack(new cdk.App(), 'Test', {
    apps,
    env: { account: '111122223333', region: 'us-east-1' },
  });
  return Template.fromStack(stack).toJSON();
}
const pristine = synth();

/** Runs the verifier's own matrix against the policies in a template; returns the mismatches. */
async function mismatches(template: any) {
  const { buildChecks, runChecks } = await load();
  const model = buildModel(template);
  const checks = buildChecks(model.apps, model.bucket, 'run');
  const results = await runChecks(checks, async (c: any) => model.authorize(c));
  return results.filter((r: any) => !r.pass);
}

function accessPoint(template: any, name: string): any {
  return Object.values<any>(template.Resources).find(
    (r) => r.Type === 'AWS::S3::AccessPoint' && r.Properties.Name === `prefix-isolation-${name}`,
  ).Properties;
}
function appRole(template: any, name: string): any {
  return Object.entries<any>(template.Resources).find(
    ([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith(`App${name}Role`),
  )![1].Properties;
}

test('three access points on one bucket, and the synthesized policies pass every check', async () => {
  const t = Template.fromJSON(pristine);
  t.resourceCountIs('AWS::S3::Bucket', 1);
  t.resourceCountIs('AWS::S3::AccessPoint', 3);
  assert.deepEqual(await mismatches(pristine), []);
});

// Each of these breaks isolation in one way; the matrix must notice every one of them.
const sabotage: Record<string, (t: any) => void> = {
  'access point loses its object Deny': (t) => {
    const p = accessPoint(t, 'orders').Policy;
    p.Statement = p.Statement.filter((s: any) => s.Sid !== 'DenyObjectsOutsidePrefix');
  },
  'access point loses its list Deny': (t) => {
    const p = accessPoint(t, 'billing').Policy;
    p.Statement = p.Statement.filter((s: any) => s.Sid !== 'DenyListOutsidePrefix');
  },
  'list Deny lets an unprefixed listing through': (t) => {
    const s = accessPoint(t, 'orders').Policy.Statement.find(
      (x: any) => x.Sid === 'DenyListOutsidePrefix',
    );
    s.Condition = { StringLike: { 's3:prefix': ['billing/*', 'reports/*'] } };
  },
  'role can skip the access point': (t) => {
    for (const s of appRole(t, 'reports').Policies[0].PolicyDocument.Statement) delete s.Condition;
  },
  'read-only app gains write': (t) => {
    appRole(t, 'reports').Policies[0].PolicyDocument.Statement[0].Action = [
      's3:GetObject',
      's3:PutObject',
    ];
  },
  'app loses access to its own prefix': (t) => {
    appRole(t, 'orders').Policies[0].PolicyDocument.Statement.shift();
    accessPoint(t, 'orders').Policy.Statement.shift();
  },
};
for (const [name, breakIt] of Object.entries(sabotage)) {
  test(`verification fails when: ${name}`, async () => {
    const t = structuredClone(pristine);
    breakIt(t);
    assert.notEqual((await mismatches(t)).length, 0);
  });
}

// S3 rejects the whole access point policy otherwise ("Conditions do not apply to combination of
// actions and resources in statement"). Source: servicereference.us-east-1.amazonaws.com/v1/s3/s3.json
test('access point policies only use actions S3 accepts there', () => {
  const onAccessPoint = ['s3:ListBucket', 's3:ListBucketVersions']; // both support s3:prefix
  const onObjects = ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'];
  for (const name of ['orders', 'billing', 'reports']) {
    for (const s of accessPoint(pristine, name).Policy.Statement) {
      if (s.Sid === 'DenyObjectsOutsidePrefix') {
        assert.equal(s.Condition, undefined);
        continue;
      }
      const allowed = s.Condition ? onAccessPoint : onObjects;
      for (const action of [s.Action].flat()) assert.ok(allowed.includes(action), action);
    }
  }
});

test('an unrelated error does not count as a denial', async () => {
  const { runChecks } = await load();
  const [r] = await runChecks([{ expect: 'DENY' }], async () => 'ERROR: NoSuchKey');
  assert.equal(r.pass, false);
});

test('the verifier re-runs when only a policy changes', () => {
  const hash = (t: any) =>
    Object.values<any>(t.Resources).find((r) => r.Properties?.Environment?.Variables?.POLICY_HASH)
      .Properties.Environment.Variables.POLICY_HASH;
  const changed = synth([{ name: 'orders', prefix: 'orders/', permissions: ['read'] }]);
  assert.equal(hash(synth()), hash(pristine));
  assert.notEqual(hash(changed), hash(pristine));
});

test('demo mode adds example files and empties the bucket on destroy; retainData does neither', () => {
  const counts = (retainData: boolean) => {
    const stack = new PrefixIsolationStack(new cdk.App(), 'Test', { retainData });
    const t = Template.fromStack(stack);
    const deployments = Object.values<any>(t.findResources('Custom::CDKBucketDeployment'));
    return {
      files: deployments.flatMap((d) => d.Properties.SourceObjectKeys).length,
      prune: deployments.some((d) => d.Properties.Prune !== false),
      autoDelete: Object.keys(t.findResources('Custom::S3AutoDeleteObjects')).length,
    };
  };
  assert.deepEqual(counts(false), { files: 3, prune: false, autoDelete: 1 });
  assert.deepEqual(counts(true), { files: 0, prune: false, autoDelete: 0 });
});

test('rejects prefixes that would break isolation', () => {
  const app = (name: string, prefix: string): AppConfig => ({ name, prefix, permissions: ['read'] });
  assert.throws(() => synth([app('aa', 'data/'), app('bb', 'data/raw/')]), /overlaps/);
  assert.throws(() => synth([app('aa', 'data')]), /Invalid prefix/);
  assert.throws(() => synth([app('aa', '*/')]), /Invalid prefix/);
});
