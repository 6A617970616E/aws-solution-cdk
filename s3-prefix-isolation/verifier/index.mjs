import { randomUUID } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { buildChecks, probeKeys, runChecks } from './matrix.mjs';

const RETRY_DELAY_MS = 10_000;
const STOP_RETRYING_MS = 45_000; // leave this much Lambda time for a last round and cleanup

const COMMANDS = {
  read: (Bucket, Key) => new GetObjectCommand({ Bucket, Key }),
  write: (Bucket, Key) => new PutObjectCommand({ Bucket, Key, Body: 'probe' }),
  delete: (Bucket, Key) => new DeleteObjectCommand({ Bucket, Key }),
  list: (Bucket, Prefix) => new ListObjectsV2Command({ Bucket, Prefix, MaxKeys: 1 }),
};

const sts = new STSClient({});
const s3 = new S3Client({});

async function assume(app) {
  const { Credentials: c } = await sts.send(
    new AssumeRoleCommand({ RoleArn: app.roleArn, RoleSessionName: 'verify', DurationSeconds: 900 }),
  );
  return new S3Client({
    credentials: {
      accessKeyId: c.AccessKeyId,
      secretAccessKey: c.SecretAccessKey,
      sessionToken: c.SessionToken,
    },
  });
}

async function attempt(client, { op, via, key }) {
  try {
    const res = await client.send(COMMANDS[op](via, key));
    if (op === 'read') await res.Body.transformToByteArray();
    return 'ALLOW';
  } catch (err) {
    // Anything but AccessDenied (missing key, throttling, typo) proves nothing about access.
    return err.name === 'AccessDenied' ? 'DENY' : `ERROR: ${err.name}: ${err.message}`;
  }
}

async function runRound(apps, bucket, runId) {
  const keys = probeKeys(apps, runId);
  await Promise.all(keys.map((k) => s3.send(COMMANDS.write(bucket, k))));
  const clients = { verifier: s3 };
  for (const app of apps) clients[app.name] = await assume(app);
  return runChecks(buildChecks(apps, bucket, runId), (check) => attempt(clients[check.as], check));
}

const describe = (c) => `${c.as} ${c.op} "${c.key}" via ${c.via}: expected ${c.expect}, got ${c.actual}`;

export async function handler(_event, context) {
  const apps = JSON.parse(process.env.APPS);
  const bucket = process.env.BUCKET;
  const runId = randomUUID();
  try {
    // New IAM and S3 policies take a while to apply everywhere, so retry whole rounds.
    // A real misconfiguration never turns into a pass; it just fails when time runs out.
    for (let round = 1; ; round++) {
      let problems;
      try {
        const results = await runRound(apps, bucket, runId);
        const failed = results.filter((r) => !r.pass);
        if (failed.length === 0) {
          results.forEach((r) => console.log(`PASS ${describe(r)}`));
          return { status: 'PASS', checks: results.length, rounds: round };
        }
        problems = failed.map(describe);
      } catch (err) {
        problems = [`setup failed: ${err.name}: ${err.message}`];
      }
      console.log(`Round ${round}: ${problems.length} problem(s)\n${problems.join('\n')}`);
      if (context.getRemainingTimeInMillis() < STOP_RETRYING_MS + RETRY_DELAY_MS) {
        throw new Error(
          `Prefix isolation check failed (${problems.length}): ${problems.slice(0, 5).join('; ')}`,
        );
      }
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  } finally {
    await Promise.allSettled(
      probeKeys(apps, runId).map((k) => s3.send(COMMANDS.delete(bucket, k))),
    );
  }
}
