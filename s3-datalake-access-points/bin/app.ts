#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { S3AccessPointsStack } from '../lib/s3-access-points-stack';
import { DEFAULT_APPS } from '../config/apps';

const app = new cdk.App();

const envName = (app.node.tryGetContext('envName') as string | undefined) ?? 'dev';
const stackName = `S3AccessPoints-${envName}`;

new S3AccessPointsStack(app, stackName, {
  envName,
  apps: DEFAULT_APPS,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description:
    'Complete sample solution: shared S3 bucket, pre-seeded per-prefix sample objects, and dedicated per-application S3 Access Points + IAM Roles',
});
