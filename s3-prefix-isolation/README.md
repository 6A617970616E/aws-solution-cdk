# S3 prefix isolation: one bucket, three access points, verified on deploy

English | [中文](README.zh-CN.md)

```mermaid
flowchart LR
    O["orders role"] --> OA["AP prefix-isolation-orders"] --> OP["orders/*"]
    B["billing role"] --> BA["AP prefix-isolation-billing"] --> BP["billing/*"]
    R["reports role"] --> RA["AP prefix-isolation-reports"] --> RP["reports/*"]
    subgraph S3["One S3 bucket"]
        OP
        BP
        RP
    end
    V["Verifier Lambda<br/>runs on deploy"] -.-> OA & BA & RA
```

| App | Only reachable prefix | Read | Write | Delete | List |
| --- | --- | --- | --- | --- | --- |
| orders | `orders/` | ✓ | ✓ | ✓ | ✓ |
| billing | `billing/` | ✓ | ✓ | ✗ | ✓ |
| reports | `reports/` | ✓ | ✗ | ✗ | ✓ |

## Which policy does what

| Where | Decides |
| --- | --- |
| Access point policy | **Which prefix.** Explicitly denies every principal any object or listing outside the prefix, including an administrator who comes in through this access point |
| App IAM role | **Which access point, and which actions.** The `s3:DataAccessPointArn` condition makes direct bucket calls and other access points fail |
| Bucket policy | Written once: delegates access control to this account's access points. Adding an app does not change it |

The delegation names the account as principal, not `"*"`. With `"*"`, any principal in the account could get `s3:*` just by using an access point.

**Limits.** An administrator who already has S3 permissions can still skip the access points and go straight to the bucket; this sample restricts the access points and the app roles. Access point policies also cannot restrict `s3:ListBucketMultipartUploads`. The app roles don't have that permission, but an administrator who does may see unfinished multipart uploads under other prefixes.

## Deploy

You need Node.js 22+ and AWS credentials.

```bash
npm install
```

```bash
npm test
```

```bash
npx cdk bootstrap   # once per account and region
```

```bash
npm run deploy
```

## Example files

The deployment puts an `example.txt` under each prefix (such as `orders/example.txt`) so you can try the access points right away. It never touches files you upload yourself.
Example files are written on the first deployment or when their content changes. If you delete one by hand, redeploying without changes does not bring it back.

## Verification

1. **Before deploying, `npm test`.** Needs no AWS account. Runs the full access matrix against the synthesized policies using a small policy model, then breaks the policies on purpose to confirm that the matrix notices. It is a model and does not replace real S3.
2. **On deploy, automatically.** The Verifier Lambda assumes the three app roles and runs the same matrix against real S3. Any mismatch fails the deployment and rolls it back. It runs again whenever the app configuration or a policy changes.
3. **Any time, `npm run verify`.** Runs the deployed Verifier again, to catch policies edited outside CDK. Needs the AWS CLI.

The matrix ([`verifier/matrix.mjs`](verifier/matrix.mjs)) covers:

- Own access point, own prefix: exactly the actions in the table above, and nothing else
- Own access point, another prefix or the whole bucket: denied
- Another app's access point: denied
- Straight to the bucket: denied
- An identity that is not limited to a prefix, through each access point: still only that access point's prefix, which proves the limit comes from the access point itself

Only `AccessDenied` counts as a denial. Any other error, such as `NoSuchKey` or throttling, fails the check. New policies take time to apply, so the Verifier retries for up to about 5 minutes. Its test objects live under `<prefix>/_verify/` and are deleted afterwards.

## Add an app

Add one line to [`lib/apps.ts`](lib/apps.ts) and deploy again. The access point, role and checks are generated:

```ts
{ name: 'marketing', prefix: 'marketing/', permissions: ['read', 'list'] },
```

## Clean up

The default is a demo setup: **deleting the stack first empties the bucket, including files you uploaded, and then deletes it.** No separate cleanup script is needed:

```bash
npm run destroy
```

To keep your data, use this from the first deployment. It also skips the example files:

```bash
npx cdk deploy -c retainData=true
```
