#!/usr/bin/env bash
# Re-runs the deployed verifier on demand, e.g. to catch policies edited outside CDK.
set -euo pipefail

stack="${1:-S3PrefixIsolation}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT

fn="$(aws cloudformation describe-stacks --stack-name "$stack" \
  --query "Stacks[0].Outputs[?OutputKey=='VerifierFunctionName'].OutputValue" --output text)"

# The verifier can take up to 5 minutes when something is wrong; never retry it client-side.
error="$(AWS_MAX_ATTEMPTS=1 aws lambda invoke --function-name "$fn" \
  --cli-read-timeout 310 --query FunctionError --output text "$out")"

cat "$out"; echo
[[ "$error" == "None" ]] || { echo "FAILED"; exit 1; }
echo "PASSED"
