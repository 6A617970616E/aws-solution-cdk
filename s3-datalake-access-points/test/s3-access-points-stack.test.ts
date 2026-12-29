import * as cdk from 'aws-cdk-lib';
import { Capture, Match, Template } from 'aws-cdk-lib/assertions';
import { S3AccessPointsStack } from '../lib/s3-access-points-stack';

describe('S3AccessPointsStack', () => {
  const synthTemplate = (envName = 'dev') => {
    const app = new cdk.App();
    const stack = new S3AccessPointsStack(app, 'TestS3AccessPointsStack', {
      envName,
      env: { account: '111122223333', region: 'us-east-1' },
    });
    return Template.fromStack(stack);
  };

  const expectedApArn = (apName: string, suffix = '') => ({
    'Fn::Join': [
      '',
      [
        'arn:',
        { Ref: 'AWS::Partition' },
        `:s3:us-east-1:111122223333:accesspoint/${apName}${suffix}`,
      ],
    ],
  });

  test('creates a hardened shared S3 bucket with ACLs disabled', () => {
    const template = synthTemplate();

    template.resourceCountIs('AWS::S3::Bucket', 1);
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          {
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'AES256',
            },
          },
        ],
      },
      OwnershipControls: {
        Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }],
      },
    });
  });

  test('delegates bucket access control to account S3 Access Points and enforces TLS', () => {
    const template = synthTemplate();

    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: {
              Bool: {
                'aws:SecureTransport': 'false',
              },
            },
          }),
        ]),
      },
    });

    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'DelegateAccessControlToAccountAccessPoints',
            Effect: 'Allow',
            Action: 's3:*',
            Condition: {
              StringEquals: {
                's3:DataAccessPointAccount': '111122223333',
              },
            },
          }),
        ]),
      },
    });
  });

  test('seeds sample S3 objects for each application prefix via BucketDeployment', () => {
    const template = synthTemplate();
    const sourceKeysCapture = new Capture();

    template.resourceCountIs('Custom::CDKBucketDeployment', 1);
    template.hasResourceProperties('Custom::CDKBucketDeployment', {
      Prune: false,
      SourceObjectKeys: sourceKeysCapture,
    });

    // 3 apps * 2 sample files each (sample.json + README.txt) = 6 source assets
    expect(sourceKeysCapture.asArray()).toHaveLength(6);

    template.hasOutput('AnalyticsSampleObjectKey', { Value: 'analytics/sample.json' });
    template.hasOutput('BillingSampleObjectKey', { Value: 'billing/sample.json' });
    template.hasOutput('ReportingSampleObjectKey', { Value: 'reporting/sample.json' });
  });

  test('provisions one dedicated S3 Access Point per application with prefix-scoped policies', () => {
    const template = synthTemplate();

    template.resourceCountIs('AWS::S3::AccessPoint', 3);

    // Analytics: Get, Put, Delete strictly under analytics/*
    template.hasResourceProperties('AWS::S3::AccessPoint', {
      Name: 'dl-dev-analytics-ap',
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      Policy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowPrefixObjectOperations',
            Effect: 'Allow',
            Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
            Resource: expectedApArn('dl-dev-analytics-ap', '/object/analytics/*'),
          }),
          Match.objectLike({
            Sid: 'AllowPrefixListBucket',
            Effect: 'Allow',
            Action: 's3:ListBucket',
            Resource: expectedApArn('dl-dev-analytics-ap'),
            Condition: {
              StringLike: {
                's3:prefix': ['analytics', 'analytics/*'],
              },
            },
          }),
        ]),
      },
    });

    // Billing: granular control — Get and Put only (no DeleteObject)
    template.hasResourceProperties('AWS::S3::AccessPoint', {
      Name: 'dl-dev-billing-ap',
      Policy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowPrefixObjectOperations',
            Effect: 'Allow',
            Action: ['s3:GetObject', 's3:PutObject'],
            Resource: expectedApArn('dl-dev-billing-ap', '/object/billing/*'),
          }),
        ]),
      },
    });

    // Reporting: granular control — read-only GetObject under reporting/*
    template.hasResourceProperties('AWS::S3::AccessPoint', {
      Name: 'dl-dev-reporting-ap',
      Policy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowPrefixObjectOperations',
            Effect: 'Allow',
            Action: 's3:GetObject',
            Resource: expectedApArn('dl-dev-reporting-ap', '/object/reporting/*'),
          }),
          Match.objectLike({
            Sid: 'DenyUnauthorizedPrincipals',
            Effect: 'Deny',
            Action: 's3:*',
          }),
          Match.objectLike({
            Sid: 'DenyOutsidePrefixObjects',
            Effect: 'Deny',
            Action: 's3:*',
            NotResource: [
              expectedApArn('dl-dev-reporting-ap'),
              expectedApArn('dl-dev-reporting-ap', '/object/reporting/*'),
            ],
          }),
          Match.objectLike({
            Sid: 'DenyDisallowedActions',
            Effect: 'Deny',
            NotAction: ['s3:GetObject', 's3:ListBucket'],
          }),
          Match.objectLike({
            Sid: 'DenyListOutsidePrefix',
            Effect: 'Deny',
            Action: 's3:ListBucket',
            Condition: {
              StringNotLikeIfExists: {
                's3:prefix': ['reporting', 'reporting/*'],
              },
            },
          }),
        ]),
      },
    });
  });

  test('restricts each application IAM role to its dedicated Access Point ARN', () => {
    const template = synthTemplate();

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowAccessOnlyViaDedicatedAccessPoint',
            Effect: 'Allow',
            Condition: {
              StringEquals: {
                's3:DataAccessPointArn': expectedApArn('dl-dev-analytics-ap'),
              },
            },
          }),
        ]),
      },
    });
  });

  test('retains bucket and enables versioning in prod environment', () => {
    const template = synthTemplate('prod');

    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        VersioningConfiguration: {
          Status: 'Enabled',
        },
      },
    });
  });

  test('rejects duplicate prefixes across applications', () => {
    const app = new cdk.App();
    expect(() => {
      new S3AccessPointsStack(app, 'DuplicatePrefixStack', {
        apps: [
          { name: 'app-one', prefix: 'shared', objectActions: ['s3:GetObject'] },
          { name: 'app-two', prefix: '/shared/', objectActions: ['s3:GetObject'] },
        ],
      });
    }).toThrow(/Duplicate prefix/);
  });
});
