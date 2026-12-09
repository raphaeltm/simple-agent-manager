#!/bin/bash
# Moves one Pulumi stack's deploy state from its current passphrase to a new one.
#
# Why this exists: a GitHub secret cannot be shown back, so an owner who kept no copy of
# PULUMI_CONFIG_PASSPHRASE cannot hand the deployment to the installer, which asks for it.
# Reading the value out of a runner is not allowed (policy 795e72a6,
# .claude/rules/83-no-secret-readback-in-ci.md). Instead the owner chooses a new passphrase, saves
# it, stores it as a second secret, and this script re-encrypts the stack with it. No secret, and
# nothing derived from one, leaves the runner.
#
# Secret handling: both passphrases arrive in the environment from `secrets.*` and reach Pulumi
# only through its environment or stdin. Pulumi's output is discarded, never printed. This script
# prints fixed sentences only.
#
# Run it from the Pulumi project directory (infra/), logged in to the state backend.
#   STACK_NAME                    stack to change
#   PULUMI_CONFIG_PASSPHRASE      the passphrase the stack uses today
#   PULUMI_CONFIG_PASSPHRASE_NEW  the passphrase the owner chose and saved
#   DRY_RUN                       anything but "false" checks and changes nothing (default)
#   PULUMI_PASSPHRASE_MIN_LENGTH  shortest new passphrase accepted (default 32)

set -euo pipefail

DEFAULT_PULUMI_PASSPHRASE_MIN_LENGTH=32

fail() {
  echo "::error::$1"
  exit 1
}

stack="${STACK_NAME:?STACK_NAME is required}"
current="${PULUMI_CONFIG_PASSPHRASE:-}"
replacement="${PULUMI_CONFIG_PASSPHRASE_NEW:-}"
# Every Pulumi call below names the passphrase it uses; none inherits one by accident.
unset PULUMI_CONFIG_PASSPHRASE PULUMI_CONFIG_PASSPHRASE_NEW PULUMI_CONFIG_PASSPHRASE_FILE
min_length="${PULUMI_PASSPHRASE_MIN_LENGTH:-$DEFAULT_PULUMI_PASSPHRASE_MIN_LENGTH}"
dry_run="${DRY_RUN:-true}"

[[ "$stack" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "STACK_NAME is not a stack name."
[[ "$min_length" =~ ^[1-9][0-9]*$ ]] || fail "PULUMI_PASSPHRASE_MIN_LENGTH must be a positive integer."
[[ -n "$current" ]] || fail "The current passphrase secret (PULUMI_CONFIG_PASSPHRASE) is empty or missing."
[[ -n "$replacement" ]] ||
  fail "The new passphrase secret (PULUMI_CONFIG_PASSPHRASE_NEW) is empty or missing. Add it to the GitHub Environment first."
# Pulumi reads the new passphrase as one line, and an empty line silently becomes an empty
# passphrase, so a value that could be cut short is refused here.
[[ "$replacement" != *$'\n'* && "$replacement" != *$'\r'* ]] ||
  fail "The new passphrase contains a line break. Store it as a single line."
# Pulumi may trim the line it reads while deploys pass the secret untrimmed, which would leave the
# state and the secret disagreeing.
[[ ! "$replacement" =~ ^[[:space:]] && ! "$replacement" =~ [[:space:]]$ ]] ||
  fail "The new passphrase starts or ends with a space. Store it without surrounding spaces."
((${#replacement} >= min_length)) ||
  fail "The new passphrase is shorter than $min_length characters."

stack_file="Pulumi.$stack.yaml"
probe_key='passphrase-change-probe'

# Rewrites this checkout's stack file from the stored deployment, which brings in the salt the
# stored state was encrypted with. Local file only; the stored state is not touched.
load_stored_settings() {
  PULUMI_CONFIG_PASSPHRASE="$1" pulumi config refresh --force --stack "$stack" --non-interactive \
    >/dev/null 2>&1 || return 1
  grep -q '^encryptionsalt:' "$stack_file"
}

# Exit 0 when the passphrase is the one the stored state uses, 1 when it is not, 2 when that could
# not be determined. `pulumi stack` alone is not enough: it accepts any passphrase when the state
# holds no secret values. Encrypting a throwaway setting makes Pulumi check the passphrase against
# the stored salt. The setting is written to this checkout's stack file only.
opens_stack() {
  load_stored_settings "$1" || return 2
  PULUMI_CONFIG_PASSPHRASE="$1" pulumi config set --secret "$probe_key" probe --stack "$stack" \
    --non-interactive >/dev/null 2>&1
}

# Runs opens_stack and reports its exit status without tripping `set -e`.
check() {
  local status=0
  opens_stack "$1" || status=$?
  echo "$status"
}

describe() {
  case "$1" in
    0) echo "opens it" ;;
    1) echo "does not open it" ;;
    *) echo "could not be checked" ;;
  esac
}

# After the change the owner replaces the old secret with the new value. From then on both secrets
# are the same string, and a run only confirms that this string opens the stack.
if [[ "$replacement" == "$current" ]]; then
  [[ "$(check "$(openssl rand -base64 32)")" == 1 ]] ||
    fail "The passphrase check accepted a random value for stack $stack, so it cannot be trusted. Nothing was changed."
  [[ "$(check "$current")" == 0 ]] ||
    fail "Both passphrase secrets hold the same value, and it does not open stack $stack. Nothing was changed."
  echo "Both passphrase secrets hold the same value, and it opens stack $stack. Nothing was changed."
  exit 0
fi

new_before="$(check "$replacement")"
if [[ "$new_before" == 0 ]]; then
  [[ "$(check "$current")" == 1 ]] ||
    fail "Stack $stack opens with the new passphrase, but the old one was not refused. Stopping; nothing was changed."
  echo "Stack $stack already uses the new passphrase. Nothing to do."
  exit 0
fi
[[ "$new_before" == 1 ]] || fail "Stack $stack could not be checked. Nothing was changed."

[[ "$(check "$current")" == 0 ]] ||
  fail "Stack $stack does not open with the current passphrase secret. Nothing was changed."

# Control: a passphrase nobody chose must be refused, or the checks above prove nothing.
[[ "$(check "$(openssl rand -base64 32)")" == 1 ]] ||
  fail "The passphrase check accepted a random value for stack $stack, so it cannot be trusted. Nothing was changed."

if [[ "$dry_run" != "false" ]]; then
  echo "Dry run: stack $stack opens with the current passphrase and not yet with the new one. It would be changed. Nothing was changed."
  exit 0
fi

# Start from the stored settings, without the probe.
load_stored_settings "$current" || fail "Stack $stack could not be read. Nothing was changed."

change_status=0
printf '%s\n' "$replacement" |
  PULUMI_CONFIG_PASSPHRASE="$current" pulumi stack change-secrets-provider passphrase \
    --stack "$stack" --non-interactive >/dev/null 2>&1 || change_status=$?

# The old passphrase and a random one are checked first and the new one last: a check that was
# failing for some other reason would then fail for the new passphrase too, and this is not
# reported as a success.
old_after="$(check "$current")"
control_after="$(check "$(openssl rand -base64 32)")"
new_after="$(check "$replacement")"
if [[ "$change_status" == 0 && "$old_after" == 1 && "$control_after" == 1 && "$new_after" == 0 ]]; then
  echo "Stack $stack now uses the new passphrase. The old one no longer opens it."
  exit 0
fi

empty_after="$(check '')"
echo "::error::Changing the passphrase of stack $stack did not finish cleanly (pulumi exit $change_status)."
echo "  New passphrase: $(describe "$new_after")."
echo "  Old passphrase: $(describe "$old_after")."
echo "  Empty passphrase: $(describe "$empty_after")."
echo "Do not change the PULUMI_CONFIG_PASSPHRASE secret. The state from before the change is in the backup the workflow took."
exit 1
