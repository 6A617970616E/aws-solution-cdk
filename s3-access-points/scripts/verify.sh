#!/usr/bin/env bash
set -euo pipefail

STACK_NAME="${1:-S3AccessPoints-dev}"

CALLER_ARN="$(aws sts get-caller-identity --query Arn --output text)"
echo "==> Caller identity: ${CALLER_ARN}"
if [[ "${CALLER_ARN}" == *":root" ]]; then
  echo "Error: AWS does not allow the root account (${CALLER_ARN}) to call sts:AssumeRole."
  echo "Please configure an IAM user or SSO profile with sts:AssumeRole permission and re-run this script."
  exit 1
fi

echo "==> Reading CloudFormation outputs from stack: ${STACK_NAME}"
get_output() {
  aws cloudformation describe-stacks \
    --stack-name "${STACK_NAME}" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" \
    --output text
}

BUCKET_NAME="$(get_output TargetBucketName)"
ANALYTICS_AP="$(get_output AnalyticsAccessPointArn)"
ANALYTICS_ROLE="$(get_output AnalyticsRoleArn)"
BILLING_AP="$(get_output BillingAccessPointArn)"
BILLING_ROLE="$(get_output BillingRoleArn)"
REPORTING_AP="$(get_output ReportingAccessPointArn)"
REPORTING_ROLE="$(get_output ReportingRoleArn)"

if [[ -z "${BUCKET_NAME}" || "${BUCKET_NAME}" == "None" ]]; then
  echo "Error: Could not read stack outputs for ${STACK_NAME}. Did you deploy the stack first?"
  exit 1
fi

TMP_FILE="$(mktemp)"
trap 'rm -f "${TMP_FILE}"' EXIT
echo "hello from data lake access point test" > "${TMP_FILE}"

# Pre-assume all three application roles once so any sts:AssumeRole error fails immediately
# instead of silently falling back to caller credentials.
assume_role_creds() {
  local role_arn="$1"
  local session_name="$2"
  aws sts assume-role \
    --role-arn "${role_arn}" \
    --role-session-name "${session_name}" \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' \
    --output text
}

read -r ANALYTICS_AK ANALYTICS_SK ANALYTICS_ST <<< "$(assume_role_creds "${ANALYTICS_ROLE}" "verify-analytics")"
read -r BILLING_AK BILLING_SK BILLING_ST <<< "$(assume_role_creds "${BILLING_ROLE}" "verify-billing")"
read -r REPORTING_AK REPORTING_SK REPORTING_ST <<< "$(assume_role_creds "${REPORTING_ROLE}" "verify-reporting")"

run_as() {
  local ak="$1"
  local sk="$2"
  local st="$3"
  shift 3

  AWS_ACCESS_KEY_ID="${ak}" \
  AWS_SECRET_ACCESS_KEY="${sk}" \
  AWS_SESSION_TOKEN="${st}" \
  "$@"
}

expect_allow() {
  local desc="$1"
  shift
  local err_output
  if err_output="$("$@" 2>&1 >/dev/null)"; then
    echo "  [PASS] Allowed as expected: ${desc}"
  else
    echo "  [FAIL] Expected ALLOW but got error: ${desc}"
    echo "         ${err_output}"
    exit 1
  fi
}

expect_deny() {
  local desc="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "  [FAIL] Expected DENY but succeeded: ${desc}"
    exit 1
  else
    echo "  [PASS] Denied as expected: ${desc}"
  fi
}

echo "==> Running pre-seeded object, isolation, and granular permission checks..."

# 1. Analytics role: read pre-seeded object + full CRUD under analytics/ via Analytics AP
expect_allow "analytics GetObject pre-seeded analytics/sample.json via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api get-object --bucket "${ANALYTICS_AP}" --key "analytics/sample.json" /dev/null

expect_allow "analytics PutObject analytics/test.txt via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api put-object --bucket "${ANALYTICS_AP}" --key "analytics/test.txt" --body "${TMP_FILE}"

expect_allow "analytics ListObjectsV2 prefix analytics/ via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api list-objects-v2 --bucket "${ANALYTICS_AP}" --prefix "analytics/"

expect_allow "analytics DeleteObject analytics/test.txt via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api delete-object --bucket "${ANALYTICS_AP}" --key "analytics/test.txt"

# 2. Cross-prefix & bypass negative checks
expect_deny "analytics GetObject pre-seeded billing/sample.json via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api get-object --bucket "${ANALYTICS_AP}" --key "billing/sample.json" /dev/null

expect_deny "analytics PutObject into billing/ via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api put-object --bucket "${ANALYTICS_AP}" --key "billing/escape.txt" --body "${TMP_FILE}"

expect_deny "analytics ListObjectsV2 prefix billing/ via Analytics AP" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api list-objects-v2 --bucket "${ANALYTICS_AP}" --prefix "billing/"

expect_deny "analytics using Billing AP directly" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api list-objects-v2 --bucket "${BILLING_AP}" --prefix "billing/"

expect_deny "analytics bypassing Access Point to raw S3 bucket" \
  run_as "${ANALYTICS_AK}" "${ANALYTICS_SK}" "${ANALYTICS_ST}" \
  aws s3api get-object --bucket "${BUCKET_NAME}" --key "analytics/sample.json" /dev/null

# 3. Billing role: read pre-seeded object + Put allowed, Delete denied
expect_allow "billing GetObject pre-seeded billing/sample.json via Billing AP" \
  run_as "${BILLING_AK}" "${BILLING_SK}" "${BILLING_ST}" \
  aws s3api get-object --bucket "${BILLING_AP}" --key "billing/sample.json" /dev/null

expect_allow "billing PutObject billing/invoice.txt via Billing AP" \
  run_as "${BILLING_AK}" "${BILLING_SK}" "${BILLING_ST}" \
  aws s3api put-object --bucket "${BILLING_AP}" --key "billing/invoice.txt" --body "${TMP_FILE}"

expect_deny "billing DeleteObject billing/invoice.txt via Billing AP (no delete permission)" \
  run_as "${BILLING_AK}" "${BILLING_SK}" "${BILLING_ST}" \
  aws s3api delete-object --bucket "${BILLING_AP}" --key "billing/invoice.txt"

# 4. Reporting role: Read-only on pre-seeded reporting/sample.json, Put denied
expect_allow "reporting GetObject pre-seeded reporting/sample.json via Reporting AP" \
  run_as "${REPORTING_AK}" "${REPORTING_SK}" "${REPORTING_ST}" \
  aws s3api get-object --bucket "${REPORTING_AP}" --key "reporting/sample.json" /dev/null

expect_deny "reporting PutObject reporting/unauth.txt via Reporting AP (read-only)" \
  run_as "${REPORTING_AK}" "${REPORTING_SK}" "${REPORTING_ST}" \
  aws s3api put-object --bucket "${REPORTING_AP}" --key "reporting/unauth.txt" --body "${TMP_FILE}"

echo "==> All S3 Access Point isolation & granular permission checks passed!"
