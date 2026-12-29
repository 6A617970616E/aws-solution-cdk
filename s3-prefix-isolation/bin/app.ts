import * as cdk from 'aws-cdk-lib';
import { PrefixIsolationStack } from '../lib/stack';

const app = new cdk.App();
new PrefixIsolationStack(app, 'S3PrefixIsolation', {
  retainData: app.node.tryGetContext('retainData') === 'true',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
