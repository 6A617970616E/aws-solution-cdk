# AWS Solutions (AWS CDK)

本仓库按场景目录收录可直接快速部署与验证的 AWS CDK (TypeScript) 架构示例方案。

## 方案列表

| 目录 | 方案说明 | 核心 AWS 服务 |
| --- | --- | --- |
| [`s3-datalake-access-points/`](s3-datalake-access-points/) | 共享 S3 Data Lake 多应用前缀隔离与细粒度权限控制（含预置示例对象、每应用专属 S3 Access Point + IAM Role 与端到端验收脚本） | Amazon S3、S3 Access Points、AWS IAM、AWS Lambda (CDK Custom Resource) |

## 使用方式

进入对应方案目录后安装依赖并部署：

```bash
cd <solution-dir>
npm install
npx cdk deploy
```
