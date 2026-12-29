# AWS Solutions (AWS CDK)

English | [中文](README.zh-CN.md)

Sample AWS architectures in AWS CDK (TypeScript), one per directory, that you can deploy and verify yourself.

## Solutions

| Directory | What it shows | AWS services |
| --- | --- | --- |
| [`s3-prefix-isolation/`](s3-prefix-isolation/) | One bucket with three access points, each locked to one prefix. A Lambda function checks the isolation against real S3 during deployment and rolls back on any mismatch | Amazon S3, S3 Access Points, AWS IAM, AWS Lambda |
| [`s3-access-points/`](s3-access-points/) | An earlier take on the same scenario, verified by a shell script after deployment (README in Chinese) | Amazon S3, S3 Access Points, AWS IAM, AWS Lambda |

## Usage

Go to a solution's directory and follow its README. In short:

```bash
cd <solution-dir>
npm install
npx cdk deploy
```

## License

[MIT](LICENSE)
