export interface ObjectTagFilter {
  readonly key: string;
  readonly value: string;
}

export interface AppAccessConfig {
  /**
   * Short lowercase identifier for the application (letters, numbers, hyphens).
   * Used to name the dedicated S3 Access Point and IAM Role.
   */
  readonly name: string;

  /**
   * Unique prefix inside the shared Data Lake S3 bucket (without leading/trailing slashes).
   * Example: "analytics" restricts the app to "analytics/*".
   */
  readonly prefix: string;

  /**
   * Granular S3 object-level actions granted under the application's prefix.
   */
  readonly objectActions: readonly string[];

  /**
   * Whether the application can list objects strictly under its own prefix.
   * @default true
   */
  readonly allowList?: boolean;

  /**
   * Optional VPC ID to restrict the S3 Access Point to private VPC-only traffic.
   */
  readonly vpcId?: string;

  /**
   * Optional object tag requirement (ABAC) applied to object-level reads/writes.
   */
  readonly requiredObjectTag?: ObjectTagFilter;
}

/**
 * Declarative application list.
 * Onboarding a new application only requires adding an entry here and running `cdk deploy`—
 * the shared S3 bucket policy never needs to be edited.
 */
export const DEFAULT_APPS: readonly AppAccessConfig[] = [
  {
    name: 'analytics',
    prefix: 'analytics',
    objectActions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
    allowList: true,
  },
  {
    name: 'billing',
    prefix: 'billing',
    // Granular control: billing can read and write, but cannot delete objects.
    objectActions: ['s3:GetObject', 's3:PutObject'],
    allowList: true,
  },
  {
    name: 'reporting',
    prefix: 'reporting',
    // Granular control: reporting is strictly read-only under its prefix.
    objectActions: ['s3:GetObject'],
    allowList: true,
  },
];
