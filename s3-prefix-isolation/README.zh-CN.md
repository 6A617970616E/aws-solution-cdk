# S3 前缀隔离：一个 Bucket，三个 Access Point，部署时自动验证

[English](README.md) | 中文

```mermaid
flowchart LR
    O["orders role"] --> OA["AP prefix-isolation-orders"] --> OP["orders/*"]
    B["billing role"] --> BA["AP prefix-isolation-billing"] --> BP["billing/*"]
    R["reports role"] --> RA["AP prefix-isolation-reports"] --> RP["reports/*"]
    subgraph S3["同一个 S3 Bucket"]
        OP
        BP
        RP
    end
    V["Verifier Lambda<br/>部署时自动运行"] -.-> OA & BA & RA
```

| 应用 | 唯一可达前缀 | 读 | 写 | 删 | 列举 |
| --- | --- | --- | --- | --- | --- |
| orders | `orders/` | ✓ | ✓ | ✓ | ✓ |
| billing | `billing/` | ✓ | ✓ | ✗ | ✓ |
| reports | `reports/` | ✓ | ✗ | ✗ | ✓ |

## 权限如何分工

| 位置 | 负责什么 |
| --- | --- |
| Access Point Policy | **能到哪个前缀**。对所有主体显式 Deny 前缀之外的对象与列举，管理员从这个 AP 进来也一样受限 |
| 应用 IAM Role | **能走哪个 AP、能做哪些动作**。`s3:DataAccessPointArn` 条件使直连 Bucket 和使用别人的 AP 都失败 |
| Bucket Policy | 只写一次：把访问控制委派给本账号的 AP。新增应用时不需要改 |

委派语句的 Principal 用的是账号，不是 `"*"`。用 `"*"` 会让账号内任何主体经由 AP 直接获得 `s3:*`。

边界：账号内本来就有 S3 权限的管理员仍可绕过 AP 直连 Bucket；这里限制的是 AP 和应用角色。另外，AP 策略无法限制 `s3:ListBucketMultipartUploads`；应用角色没有这个权限，但有该权限的管理员可能看到其他前缀下未完成的分段上传。

## 部署

需要 Node.js 22+ 和 AWS 凭证。

```bash
npm install
```

```bash
npm test
```

```bash
npx cdk bootstrap   # 每个账号/区域只需一次
```

```bash
npm run deploy
```

## 示例文件

部署会在每个前缀下放一个 `example.txt`（如 `orders/example.txt`），可以直接用来试 AP。手动上传的文件不会被动到。
示例文件只在首次部署或内容有变化时写入；手动删掉后，配置没变的重新部署不会补回来。

## 自动验证

1. **部署前，`npm test`**：不需要 AWS。用一个小型策略模型对合成出的策略跑完整访问矩阵，并故意改坏策略，确认矩阵能发现问题。它是模型，不能代替真实 S3。
2. **部署时，自动运行**：Verifier Lambda 扮演三个应用角色，对真实 S3 跑同一份矩阵。任何一项不符，部署失败并回滚。应用配置或策略有变化时会自动重跑。
3. **随时，`npm run verify`**：重跑已部署的 Verifier，用于发现有人在 CDK 之外改了策略。需要 AWS CLI。

矩阵（[`verifier/matrix.mjs`](verifier/matrix.mjs)）覆盖：

- 自己的 AP + 自己的前缀：动作与上表完全一致，该允许的允许，该拒绝的拒绝
- 自己的 AP + 别人的前缀，或列举整个 Bucket：拒绝
- 别人的 AP：拒绝
- 绕过 AP 直连 Bucket：拒绝
- 用一个不受前缀限制的身份走每个 AP：仍只能到该 AP 的前缀，证明限制来自 AP 本身

只有 `AccessDenied` 才算拒绝；`NoSuchKey`、限流等其他错误都算验证失败。新策略生效有延迟，所以 Verifier 会重试，最多约 5 分钟。测试对象只写在 `<prefix>/_verify/` 下，结束后删除。

## 新增应用

在 [`lib/apps.ts`](lib/apps.ts) 加一行后重新部署，AP、角色和验证项都会自动生成：

```ts
{ name: 'marketing', prefix: 'marketing/', permissions: ['read', 'list'] },
```

## 清理

默认是演示配置，**删除 stack 时会先自动清空 Bucket（包括手动上传的文件），再删除它**，不需要另外运行清空脚本：

```bash
npm run destroy
```

要保留数据，请从首次部署起就使用下面的命令，此时也不会放示例文件：

```bash
npx cdk deploy -c retainData=true
```
