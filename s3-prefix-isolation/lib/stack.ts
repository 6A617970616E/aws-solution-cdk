import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as triggers from 'aws-cdk-lib/triggers';
import { Construct } from 'constructs';
import { APPS, AppConfig, validateApps } from './apps';
import { PrefixAccessPoint } from './prefix-access-point';

export interface PrefixIsolationStackProps extends cdk.StackProps {
  readonly apps?: readonly AppConfig[];
  /**
   * Keep the bucket and its data when the stack is deleted, and add no example files.
   * Default: false (demo: example files on deploy, bucket emptied and deleted on destroy).
   */
  readonly retainData?: boolean;
}

export class PrefixIsolationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: PrefixIsolationStackProps = {}) {
    super(scope, id, props);
    const apps = props.apps ?? APPS;
    const retainData = props.retainData ?? false;
    validateApps(apps);

    const bucket = new s3.Bucket(this, 'DataLake', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: retainData ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: !retainData, // empties the bucket on destroy, whoever put the files there
    });

    // Delegate access control to this account's access points, once; new apps never touch it.
    // The principal is the account, not "*": "*" would grant s3:* through an access point to
    // every principal in the account, while this still requires an IAM policy that allows it.
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DelegateToAccessPoints',
        principals: [new iam.AccountRootPrincipal()],
        actions: ['s3:*'],
        resources: [bucket.bucketArn, bucket.arnForObjects('*')],
        conditions: { StringEquals: { 's3:DataAccessPointAccount': this.account } },
      }),
    );

    const accessPoints = apps.map((app) => {
      const ap = new PrefixAccessPoint(this, `App-${app.name}`, {
        bucket,
        app,
        accessPointName: `prefix-isolation-${app.name}`,
      });
      const outputId = app.name.replace(/(^|-)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());
      new cdk.CfnOutput(this, `${outputId}AccessPointArn`, { value: ap.arn });
      new cdk.CfnOutput(this, `${outputId}AccessPointAlias`, { value: ap.accessPoint.attrAlias });
      new cdk.CfnOutput(this, `${outputId}RoleArn`, { value: ap.role.roleArn });
      return { app, ap };
    });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });

    if (!retainData) {
      new s3deploy.BucketDeployment(this, 'ExampleFiles', {
        destinationBucket: bucket,
        sources: apps.map((app) =>
          s3deploy.Source.data(`${app.prefix}example.txt`, `Example file of app "${app.name}"\n`),
        ),
        prune: false, // never delete files that were added by hand
      });
    }

    this.addVerification(bucket, accessPoints);
  }

  /** Runs the access matrix against real S3 during deployment; a mismatch fails the deployment. */
  private addVerification(
    bucket: s3.Bucket,
    accessPoints: { app: AppConfig; ap: PrefixAccessPoint }[],
  ): void {
    // The trigger re-runs when the function changes, so put a hash of the policies in it.
    const policies = [bucket.policy!.document, ...accessPoints.flatMap(({ ap }) => ap.policies)];
    const policyHash = createHash('sha256')
      .update(JSON.stringify(this.resolve(policies)))
      .digest('hex');

    const timeout = cdk.Duration.minutes(5);
    const verifier = new lambda.Function(this, 'Verifier', {
      description: 'Checks that each access point only reaches its own prefix',
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'verifier')),
      memorySize: 512,
      timeout,
      environment: {
        BUCKET: bucket.bucketName,
        APPS: this.toJsonString(
          accessPoints.map(({ app, ap }) => ({
            ...app,
            accessPoint: ap.arn,
            roleArn: ap.role.roleArn,
          })),
        ),
        POLICY_HASH: policyHash,
      },
    });

    // The verifier's own access is deliberately not limited to a prefix: when it is denied
    // through an access point, only the access point policy can be the reason. It can touch
    // nothing but probe objects under <prefix>/_verify/.
    const probes = accessPoints.map(({ app }) => `${app.prefix}_verify/*`);
    verifier.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [
          ...probes.map((p) => bucket.arnForObjects(p)),
          ...accessPoints.flatMap(({ ap }) => probes.map((p) => `${ap.arn}/object/${p}`)),
        ],
      }),
    );
    verifier.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [bucket.bucketArn, ...accessPoints.map(({ ap }) => ap.arn)],
      }),
    );
    verifier.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: accessPoints.map(({ ap }) => ap.role.roleArn),
      }),
    );

    new triggers.Trigger(this, 'VerifyOnDeploy', {
      handler: verifier,
      timeout,
      executeAfter: [bucket, ...accessPoints.map(({ ap }) => ap)],
    });
    new cdk.CfnOutput(this, 'VerifierFunctionName', { value: verifier.functionName });
  }
}
