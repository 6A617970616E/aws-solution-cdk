import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { AppAccessConfig } from '../../config/apps';

export interface AppAccessPointProps {
  /** Shared Data Lake S3 bucket. */
  readonly bucket: s3.IBucket;
  /** Application access configuration. */
  readonly app: AppAccessConfig;
  /** Prefix for the Access Point name (e.g. "datalake-dev"). */
  readonly accessPointNamePrefix: string;
}

/**
 * Provisions an isolated, least-privilege S3 Access Point and application IAM Role
 * scoped strictly to a single prefix inside the shared Data Lake bucket.
 */
export class AppAccessPoint extends Construct {
  public readonly role: iam.Role;
  public readonly accessPoint: s3.CfnAccessPoint;
  public readonly accessPointName: string;
  public readonly accessPointArn: string;
  public readonly accessPointAlias: string;
  public readonly normalizedPrefix: string;

  constructor(scope: Construct, id: string, props: AppAccessPointProps) {
    super(scope, id);

    const { bucket, app, accessPointNamePrefix } = props;
    const stack = cdk.Stack.of(this);

    const normalizedName = app.name.toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(normalizedName)) {
      throw new Error(
        `Invalid app name "${app.name}". Use lowercase letters, numbers, and hyphens (at least 2 chars, starting/ending with alphanumeric).`,
      );
    }

    const normalizedPrefix = app.prefix.replace(/^\/+|\/+$/g, '');
    if (!normalizedPrefix) {
      throw new Error(`App "${app.name}" must define a non-empty prefix.`);
    }
    this.normalizedPrefix = normalizedPrefix;

    // S3 Access Point names must be 3-50 chars, lowercase alphanumeric and hyphens.
    const candidateApName = `${accessPointNamePrefix.toLowerCase()}-${normalizedName}-ap`;
    if (candidateApName.length < 3 || candidateApName.length > 50) {
      throw new Error(
        `Generated Access Point name "${candidateApName}" must be between 3 and 50 characters.`,
      );
    }
    this.accessPointName = candidateApName;

    this.accessPointArn = stack.formatArn({
      service: 's3',
      resource: 'accesspoint',
      resourceName: this.accessPointName,
    });

    const allowList = app.allowList ?? true;

    // Dedicated IAM Role representing this application.
    // Trusts the current AWS account so developers can quickly verify isolation via `sts:AssumeRole`
    // or attach it to compute workloads (ECS/EKS/Lambda/EC2).
    this.role = new iam.Role(this, 'AppRole', {
      assumedBy: new iam.AccountRootPrincipal(),
      description: `Data Lake role for application "${app.name}" scoped to prefix "${normalizedPrefix}/" via S3 Access Point`,
    });

    const identityActions = [...app.objectActions];
    if (allowList && !identityActions.includes('s3:ListBucket')) {
      identityActions.push('s3:ListBucket');
    }

    // Identity-based policy strictly requires requests to flow through THIS app's Access Point ARN.
    // Direct calls against the underlying S3 bucket (bypassing Access Points) are not permitted.
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowAccessOnlyViaDedicatedAccessPoint',
        effect: iam.Effect.ALLOW,
        actions: identityActions,
        resources: [
          this.accessPointArn,
          `${this.accessPointArn}/object/${normalizedPrefix}/*`,
          bucket.bucketArn,
          bucket.arnForObjects(`${normalizedPrefix}/*`),
        ],
        conditions: {
          StringEquals: {
            's3:DataAccessPointArn': this.accessPointArn,
          },
        },
      }),
    );

    const objectConditions: Record<string, Record<string, string>> = {};
    if (app.requiredObjectTag) {
      objectConditions.StringEquals = {
        [`s3:ExistingObjectTag/${app.requiredObjectTag.key}`]: app.requiredObjectTag.value,
      };
    }

    const apPolicy = new iam.PolicyDocument({
      statements: [
        // 1. Granular object-level permissions strictly scoped to the app's prefix.
        new iam.PolicyStatement({
          sid: 'AllowPrefixObjectOperations',
          effect: iam.Effect.ALLOW,
          principals: [new iam.ArnPrincipal(this.role.roleArn)],
          actions: [...app.objectActions],
          resources: [`${this.accessPointArn}/object/${normalizedPrefix}/*`],
          conditions: Object.keys(objectConditions).length > 0 ? objectConditions : undefined,
        }),
        // 2. Optional ListBucket strictly scoped to the app's own prefix.
        ...(allowList
          ? [
              new iam.PolicyStatement({
                sid: 'AllowPrefixListBucket',
                effect: iam.Effect.ALLOW,
                principals: [new iam.ArnPrincipal(this.role.roleArn)],
                actions: ['s3:ListBucket'],
                resources: [this.accessPointArn],
                conditions: {
                  StringLike: {
                    's3:prefix': [normalizedPrefix, `${normalizedPrefix}/*`],
                  },
                },
              }),
            ]
          : []),
        // 3. Explicit Deny guardrails (required in same-account delegation where the bucket policy
        // allows s3:* via s3:DataAccessPointAccount, and provides defence-in-depth).
        new iam.PolicyStatement({
          sid: 'DenyUnauthorizedPrincipals',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:*'],
          resources: [this.accessPointArn, `${this.accessPointArn}/object/*`],
          conditions: {
            ArnNotEquals: {
              'aws:PrincipalArn': this.role.roleArn,
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'DenyOutsidePrefixObjects',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:*'],
          notResources: [this.accessPointArn, `${this.accessPointArn}/object/${normalizedPrefix}/*`],
        }),
        new iam.PolicyStatement({
          sid: 'DenyDisallowedActions',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          notActions: identityActions,
          resources: [this.accessPointArn, `${this.accessPointArn}/object/*`],
        }),
        ...(allowList
          ? [
              new iam.PolicyStatement({
                sid: 'DenyListOutsidePrefix',
                effect: iam.Effect.DENY,
                principals: [new iam.AnyPrincipal()],
                actions: ['s3:ListBucket'],
                resources: [this.accessPointArn],
                conditions: {
                  StringNotLikeIfExists: {
                    's3:prefix': [normalizedPrefix, `${normalizedPrefix}/*`],
                  },
                },
              }),
            ]
          : []),
        // 4. Enforce TLS for all requests through this Access Point.
        new iam.PolicyStatement({
          sid: 'DenyInsecureTransport',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:*'],
          resources: [this.accessPointArn, `${this.accessPointArn}/object/*`],
          conditions: {
            Bool: {
              'aws:SecureTransport': 'false',
            },
          },
        }),
      ],
    });

    this.accessPoint = new s3.CfnAccessPoint(this, 'AccessPoint', {
      name: this.accessPointName,
      bucket: bucket.bucketName,
      publicAccessBlockConfiguration: {
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
      },
      vpcConfiguration: app.vpcId ? { vpcId: app.vpcId } : undefined,
      policy: apPolicy.toJSON(),
    });

    this.accessPointAlias = this.accessPoint.attrAlias;
  }
}
