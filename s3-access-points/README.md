# AWS S3 Data Lake + Dedicated S3 Access Points Sample Solution (AWS CDK)

一套完整、开箱即用的 **AWS CDK (TypeScript)** 示例方案：一键部署共享 S3 Bucket、自动在每个应用的 Prefix 下预置示例对象，并为每个应用创建专属的 **S3 Access Point + Access Point Policy + 最小权限 IAM Role**，实现最低运维成本的多应用前缀隔离与细粒度权限控制。

## 架构概览

```mermaid
flowchart LR
    subgraph Apps["Applications (Per-App IAM Roles)"]
        A["Role: analytics\n(Get / Put / Delete / List)"]
        B["Role: billing\n(Get / Put / List, No Delete)"]
        C["Role: reporting\n(Read-Only: Get / List)"]
    end

    subgraph APs["Dedicated S3 Access Points"]
        APA["dl-dev-analytics-ap\nPrefix: analytics/*"]
        APB["dl-dev-billing-ap\nPrefix: billing/*"]
        APC["dl-dev-reporting-ap\nPrefix: reporting/*"]
    end

    subgraph Lake["Shared S3 Bucket + Pre-Seeded Sample Objects"]
        BP["One-Time Bucket Policy\nDelegate via s3:DataAccessPointAccount"]
        P1["analytics/sample.json\nanalytics/README.txt"]
        P2["billing/sample.json\nbilling/README.txt"]
        P3["reporting/sample.json\nreporting/README.txt"]
    end

    Seed["CDK BucketDeployment\n(Deploy-Time Seed Lambda)"] -->|"Auto-seed per prefix"| Lake

    A -->|"s3:DataAccessPointArn pinned"| APA
    B -->|"s3:DataAccessPointArn pinned"| APB
    C -->|"s3:DataAccessPointArn pinned"| APC

    APA --> BP
    APB --> BP
    APC --> BP

    BP --> P1
    BP --> P2
    BP --> P3
```

## 使用的 AWS 服务清单

| AWS 服务 | 用途 |
| --- | --- |
| **Amazon S3 (Bucket & Bucket Policy)** | 共享 Data Lake Bucket（开启 Block Public Access、SSE-S3 加密、强制 TLS、`BucketOwnerEnforced` 禁用 ACL），通过一次性 `s3:DataAccessPointAccount` Bucket Policy 将访问控制委派给本账号 Access Points |
| **Amazon S3 (S3 Access Points)** | 每个应用 1 个专属 Access Point + Prefix 级细粒度 Access Point Policy（对象路径 `.../object/<prefix>/*` + `s3:ListBucket` 的 `s3:prefix` 限制 + 强制 TLS） |
| **AWS IAM (Roles & Inline Policies)** | 每个应用 1 个专属 IAM Role，身份策略通过 `s3:DataAccessPointArn` 强绑定到自身 Access Point，防止绕过 Access Point 直连 Bucket 或跨应用访问 |
| **AWS Lambda (CDK Custom Resource)** | 仅在部署/销毁阶段触发：`BucketDeployment` 自动为每个 Prefix 写入预置示例对象（`sample.json`、`README.txt`）；`dev` 环境下 `autoDeleteObjects` 在 `cdk destroy` 时自动清空 Bucket |
| **AWS CloudFormation** | CDK 底层编排引擎，一键部署与销毁所有资源并输出各应用 ARN / Alias / 示例对象 Key |
| **AWS STS**（验收脚本使用） | 配合 [`scripts/verify.sh`](scripts/verify.sh) 切换不同应用 Role 验证 14 项正反权限用例 |

## 目录结构

```text
.
├── bin/
│   └── app.ts                          # CDK 应用入口
├── config/
│   └── apps.ts                         # 声明式应用清单（Prefix 与细粒度权限）
├── lib/
│   ├── s3-access-points-stack.ts       # 主 Stack：S3 Bucket + 委派策略 + 预置示例对象 + 每应用 Access Point/Role
│   └── constructs/
│       └── app-access-point.ts         # 单应用 S3 Access Point + IAM Role Construct
├── scripts/
│   └── verify.sh                       # 部署后端到端权限隔离验证脚本
└── test/
    └── s3-access-points-stack.test.ts  # Jest + CDK Assertions 单元测试
```

## 快速部署到 AWS

### 1. 安装依赖并运行本地校验

```bash
npm install
npm test
npm run synth
```

### 2. Bootstrap（该账号/Region 首次使用 CDK 时执行一次）

```bash
npx cdk bootstrap
```

### 3. 一键部署完整示例

```bash
# 默认 dev 环境（一键创建 Bucket、预置各前缀示例对象、Access Points 与 IAM Roles）
npx cdk deploy

# 生产模式（开启 Bucket 版本控制并设置 RemovalPolicy.RETAIN）
npx cdk deploy -c envName=prod
```

部署完成后，Bucket 中会自动包含：
- `analytics/sample.json`、`analytics/README.txt`
- `billing/sample.json`、`billing/README.txt`
- `reporting/sample.json`、`reporting/README.txt`

### 4. 部署后一键验证权限隔离

```bash
./scripts/verify.sh S3AccessPoints-dev
```

自动验证：
- 每个应用可通过专属 Access Point 读取各自预置的 `<prefix>/sample.json`
- `analytics` 可完整读写删 `analytics/*`，但跨前缀访问 `billing/*`、使用 Billing AP 或直连原始 Bucket 均被拒绝
- `billing` 可读可写 `billing/*`，但 `DeleteObject` 被拒绝
- `reporting` 可读 `reporting/sample.json`，但 `PutObject` 被拒绝

### 5. 一键清理全部资源

```bash
npx cdk destroy
```

## 新增一个应用

在 [`config/apps.ts`](config/apps.ts) 的 `DEFAULT_APPS` 中新增配置：

```ts
{
  name: 'marketing',
  prefix: 'marketing',
  objectActions: ['s3:GetObject', 's3:PutObject'],
  allowList: true,
}
```

执行 `npx cdk deploy` 后会自动生成 `marketing/sample.json`、`marketing/README.txt`、专属 S3 Access Point 及 IAM Role，无需修改共享 Bucket Policy。
