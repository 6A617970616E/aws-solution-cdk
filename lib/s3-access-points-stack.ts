import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import { AppAccessConfig, DEFAULT_APPS } from '../config/apps';
import { AppAccessPoint } from './constructs/app-access-point';

export interface S3AccessPointsStackProps extends cdk.StackProps {
  /**
   * Short environment name used in Access Point naming (e.g. "dev", "prod").
   * @default "dev"
   */
  readonly envName?: string;

  /**
   * Applications to provision dedicated S3 Access Points, IAM Roles, and sample objects for.
   * @default DEFAULT_APPS
   */
  readonly apps?: readonly AppAccessConfig[];

  /**
   * Retain S3 bucket and objects on stack destroy.
   * Defaults to false for quick sample teardown unless envName === "prod".
   */
  readonly retainData?: boolean;
}

/**
 * Complete, self-contained sample solution:
 * 1. Creates a hardened shared S3 Data Lake bucket with one-time Access Point delegation.
 * 2. Seeds sample S3 objects under each application's prefix automatically on deploy.
 * 3. Provisions a dedicated S3 Access Point + prefix-scoped policy + least-privilege IAM Role per app.
 */
export class S3AccessPointsStack extends cdk.Stack {
  public readonly bucket: s3.Bucket;
  public readonly sampleObjectsDeployment: s3deploy.BucketDeployment;
  public readonly appAccessPoints: Map<string, AppAccessPoint> = new Map();

  constructor(scope: Construct, id: string, props: S3AccessPointsStackProps = {}) {
    super(scope, id, props);

    const envName = (props.envName ?? 'dev').toLowerCase();
    const apps = props.apps ?? DEFAULT_APPS;
    const retainData = props.retainData ?? envName === 'prod';

    // 1. Shared S3 bucket (ACLs disabled, SSE-S3, Block Public Access, TLS enforced).
    this.bucket = new s3.Bucket(this, 'DataLakeBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: retainData,
      removalPolicy: retainData ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: !retainData,
      lifecycleRules: [
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });

    // One-time bucket policy delegating access control to S3 Access Points in this account.
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DelegateAccessControlToAccountAccessPoints',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:*'],
        resources: [this.bucket.bucketArn, this.bucket.arnForObjects('*')],
        conditions: {
          StringEquals: {
            's3:DataAccessPointAccount': this.account,
          },
        },
      }),
    );

    new cdk.CfnOutput(this, 'TargetBucketName', {
      value: this.bucket.bucketName,
      description: 'Shared S3 bucket name',
    });

    new cdk.CfnOutput(this, 'TargetBucketArn', {
      value: this.bucket.bucketArn,
      description: 'Shared S3 bucket ARN',
    });

    // 2. Provision one dedicated S3 Access Point + IAM Role per app and prepare sample S3 objects.
    const seenPrefixes = new Set<string>();
    const sampleSources: s3deploy.ISource[] = [];

    for (const app of apps) {
      const normalizedPrefix = app.prefix.replace(/^\/+|\/+$/g, '');
      if (seenPrefixes.has(normalizedPrefix)) {
        throw new Error(`Duplicate prefix "${normalizedPrefix}" found in apps configuration.`);
      }
      seenPrefixes.add(normalizedPrefix);

      const logicalSuffix = toPascalCase(app.name);
      const appAp = new AppAccessPoint(this, `App${logicalSuffix}`, {
        bucket: this.bucket,
        app,
        accessPointNamePrefix: `dl-${envName}`,
      });

      this.appAccessPoints.set(app.name, appAp);

      sampleSources.push(
        s3deploy.Source.jsonData(`${normalizedPrefix}/sample.json`, {
          app: app.name,
          prefix: `${normalizedPrefix}/`,
          allowedObjectActions: app.objectActions,
          message: `Sample object owned by ${app.name} under ${normalizedPrefix}/`,
        }),
        s3deploy.Source.data(
          `${normalizedPrefix}/README.txt`,
          `Prefix "${normalizedPrefix}/" is isolated to application "${app.name}" via S3 Access Point "${appAp.accessPointName}".\n`,
        ),
      );

      new cdk.CfnOutput(this, `${logicalSuffix}AccessPointArn`, {
        value: appAp.accessPointArn,
        description: `S3 Access Point ARN for "${app.name}" (prefix: ${appAp.normalizedPrefix}/)`,
      });

      new cdk.CfnOutput(this, `${logicalSuffix}AccessPointAlias`, {
        value: appAp.accessPointAlias,
        description: `S3 Access Point Alias (bucket-name compatible) for "${app.name}"`,
      });

      new cdk.CfnOutput(this, `${logicalSuffix}RoleArn`, {
        value: appAp.role.roleArn,
        description: `IAM Role ARN for "${app.name}"`,
      });

      new cdk.CfnOutput(this, `${logicalSuffix}SampleObjectKey`, {
        value: `${normalizedPrefix}/sample.json`,
        description: `Pre-seeded sample S3 object key for "${app.name}"`,
      });
    }

    // 3. Seed sample objects for every application prefix into the bucket on deploy.
    this.sampleObjectsDeployment = new s3deploy.BucketDeployment(this, 'SeedPrefixSampleObjects', {
      destinationBucket: this.bucket,
      sources: sampleSources,
      // Do not prune user-created objects on subsequent deploys.
      prune: false,
    });
  }
}

function toPascalCase(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join('');
}
