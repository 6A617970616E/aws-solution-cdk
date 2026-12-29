import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { AppConfig, OBJECT_ACTIONS } from './apps';

export interface PrefixAccessPointProps {
  readonly bucket: s3.IBucket;
  readonly app: AppConfig;
  readonly accessPointName: string;
}

/** An access point that only reaches one prefix, plus an app role that can only use this access point. */
export class PrefixAccessPoint extends Construct {
  readonly arn: string;
  readonly role: iam.Role;
  readonly accessPoint: s3.CfnAccessPoint;
  /** The policy documents that enforce isolation; the stack hashes these to decide when to re-verify. */
  readonly policies: iam.PolicyDocument[];

  constructor(scope: Construct, id: string, props: PrefixAccessPointProps) {
    super(scope, id);
    const { bucket, app, accessPointName } = props;

    this.arn = cdk.Stack.of(this).formatArn({
      service: 's3',
      resource: 'accesspoint',
      resourceName: accessPointName,
    });
    const objectsInPrefix = `${this.arn}/object/${app.prefix}*`;
    const objectActions = app.permissions.flatMap((p) => (p === 'list' ? [] : [OBJECT_ACTIONS[p]]));
    const canList = app.permissions.includes('list');

    // Role side: WHICH access point, and which actions. S3 authorizes a request made through an
    // access point against both the access point and the bucket, so both ARNs are listed; the
    // condition is what makes direct bucket calls and other access points fail.
    const identityPolicy = new iam.PolicyDocument({
      statements: [
        new iam.PolicyStatement({
          sid: 'ObjectsViaOwnAccessPointOnly',
          actions: objectActions,
          resources: [`${this.arn}/object/*`, bucket.arnForObjects('*')],
          conditions: { StringEquals: { 's3:DataAccessPointArn': this.arn } },
        }),
        ...(canList
          ? [
              new iam.PolicyStatement({
                sid: 'ListViaOwnAccessPointOnly',
                actions: ['s3:ListBucket'],
                resources: [this.arn, bucket.bucketArn],
                conditions: { StringEquals: { 's3:DataAccessPointArn': this.arn } },
              }),
            ]
          : []),
      ],
    });

    this.role = new iam.Role(this, 'Role', {
      description: `App "${app.name}": ${app.prefix} through its own access point`,
      // Any principal in this account that is itself allowed sts:AssumeRole on this role.
      // For a real workload, replace with its service principal (ecs-tasks, lambda, ...).
      assumedBy: new iam.AccountRootPrincipal(),
      inlinePolicies: { access: identityPolicy },
    });

    // Access point side: WHICH prefix. The Denies apply to every principal, so the limit holds
    // even for an administrator who comes in through this access point.
    const accessPointPolicy = new iam.PolicyDocument({
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowAppObjects',
          principals: [this.role],
          actions: objectActions,
          resources: [objectsInPrefix],
        }),
        ...(canList
          ? [
              new iam.PolicyStatement({
                sid: 'AllowAppList',
                principals: [this.role],
                actions: ['s3:ListBucket'],
                resources: [this.arn],
                conditions: { StringLike: { 's3:prefix': `${app.prefix}*` } },
              }),
            ]
          : []),
        new iam.PolicyStatement({
          sid: 'DenyObjectsOutsidePrefix',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:*'],
          notResources: [this.arn, objectsInPrefix],
        }),
        new iam.PolicyStatement({
          // Only actions that support both an access point resource and s3:prefix belong here;
          // S3 rejects the whole policy otherwise (s3:ListBucketMultipartUploads has neither).
          sid: 'DenyListOutsidePrefix',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['s3:ListBucket', 's3:ListBucketVersions'],
          resources: [this.arn],
          // Also matches when no prefix is given, so listing the whole bucket is denied too.
          conditions: { StringNotLike: { 's3:prefix': `${app.prefix}*` } },
        }),
      ],
    });

    this.accessPoint = new s3.CfnAccessPoint(this, 'AccessPoint', {
      name: accessPointName,
      bucket: bucket.bucketName,
      policy: accessPointPolicy,
      publicAccessBlockConfiguration: {
        blockPublicAcls: true,
        blockPublicPolicy: true,
        ignorePublicAcls: true,
        restrictPublicBuckets: true,
      },
    });
    this.policies = [identityPolicy, accessPointPolicy];
  }
}
