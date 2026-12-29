#!/usr/bin/env bash
# Runs the VM agent race suite with internal/server split into shards by test name.
#
# internal/server alone took 585-600 s under -race on CI (2026-12-29), against go test's default
# 10-minute timeout for one package run. Each shard is its own go test run with its own timeout.
#
#   others   race tests for every package except internal/server
#   check    fail unless every internal/server test is in exactly one shard
#   shards   race tests for internal/server, one go test run per shard, every shard in `shards`
#
# A test whose name matches no shard pattern would run nowhere, so `check` must pass. `shards`
# runs every pattern in the list, so adding a pattern needs no workflow change. When a shard
# nears the timeout, add a pattern (for example split ^Test[A-M] into ^Test[A-F] and ^Test[G-M]).
set -euo pipefail

readonly split_package='./internal/server'
readonly shards=('^Test[A-M]' '^Test[N-Z]')

cd "$(dirname "$0")/../../packages/vm-agent"

# Top-level test, example and fuzz names in the split package matching $1, using go test's own
# matcher; the -race build shares its cache with the shard runs. Benchmarks are left out: the race
# run never ran them. Names may hold any letters, so a non-ASCII name is checked like the rest.
list_tests() {
  local output
  output=$(go test -race -list "$1" "$split_package") || return 1
  grep -E '^(Test|Example|Fuzz)[^[:space:]]*$' <<<"$output" || true
}

case "${1:-}" in
  others)
    split=$(go list "$split_package")
    mapfile -t all < <(go list ./...)
    others=()
    for package in "${all[@]}"; do
      if [[ "$package" != "$split" ]]; then
        others+=("$package")
      fi
    done
    if (( ${#others[@]} != ${#all[@]} - 1 )); then
      echo "expected to leave out exactly one package ($split) from ${#all[@]}, left out $(( ${#all[@]} - ${#others[@]} ))" >&2
      exit 1
    fi
    go test -race "${others[@]}"
    ;;
  check)
    everything=$(list_tests '.*' | sort)
    total=$(grep -c . <<<"$everything" || true)
    if (( total == 0 )); then
      echo "no tests listed in $split_package" >&2
      exit 1
    fi
    assigned=''
    failed=0
    for index in "${!shards[@]}"; do
      names=$(list_tests "${shards[$index]}")
      count=$(grep -c . <<<"$names" || true)
      echo "shard $index '${shards[$index]}': $count tests"
      if (( count == 0 )); then
        echo "shard $index matches no test" >&2
        failed=1
      fi
      assigned+="$names"$'\n'
    done
    assigned=$(grep . <<<"$assigned" | sort || true)
    duplicated=$(uniq -d <<<"$assigned")
    missing=$(comm -23 <(echo "$everything") <(uniq <<<"$assigned"))
    if [[ -n "$duplicated" ]]; then
      echo "in more than one shard:" >&2
      echo "$duplicated" >&2
      failed=1
    fi
    if [[ -n "$missing" ]]; then
      echo "in no shard, so they would never run; rename them or change the shard patterns:" >&2
      echo "$missing" >&2
      failed=1
    fi
    echo "$split_package: $total tests listed"
    exit "$failed"
    ;;
  shards)
    failed=0
    for index in "${!shards[@]}"; do
      echo "== shard $((index + 1)) of ${#shards[@]}: ${shards[$index]}"
      if ! go test -race "$split_package" -run "${shards[$index]}"; then
        failed=1
      fi
    done
    exit "$failed"
    ;;
  *)
    echo "usage: $0 others | check | shards" >&2
    exit 2
    ;;
esac
