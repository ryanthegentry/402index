#!/usr/bin/env bash
#
# check-assertion-flips.sh — Detect assertion modifications in test files
#
# Parses git diff output for hunks where an existing assertion was removed
# and a new assertion was added (a "flip"). Requires a structured justification
# keyword in commit message bodies to proceed.
#
# Usage:
#   ./scripts/check-assertion-flips.sh [--base <ref>] [--head <ref>] [--help]
#
# Options:
#   --base <ref>   Base ref for diff (default: origin/master)
#   --head <ref>   Head ref for diff (default: HEAD)
#   --help         Show this help message
#
# Exit codes:
#   0  No unjustified assertion flips detected
#   1  Assertion flip detected without valid justification
#   2  Invalid CLI usage or invalid/unfetched git ref
#
# Justification keywords (must appear in commit message body, not subject):
#   BEHAVIOR-CHANGE: <summary>     — intentional behavioral contract change
#   ASSERTION-REFACTOR: <summary>  — cosmetic change (rename, method swap, formatting)

set -euo pipefail

BASE="origin/master"
HEAD="HEAD"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --base)
            if [[ $# -lt 2 || -z "$2" ]]; then
                echo "Error: --base requires a non-empty ref argument" >&2
                exit 2
            fi
            BASE="$2"
            shift 2
            ;;
        --head)
            if [[ $# -lt 2 || -z "$2" ]]; then
                echo "Error: --head requires a non-empty ref argument" >&2
                exit 2
            fi
            HEAD="$2"
            shift 2
            ;;
        --help)
            sed -n '2,/^[^#]/{ /^#/{ s/^# //; s/^#$//; p; }; }' "$0"
            exit 0
            ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
done

# Validate base and head refs before diffing (never fail open)
if ! git rev-parse --verify "${BASE}^{commit}" >/dev/null 2>&1; then
    echo "Error: invalid or unfetched --base ref: ${BASE}" >&2
    exit 2
fi

if ! git rev-parse --verify "${HEAD}^{commit}" >/dev/null 2>&1; then
    echo "Error: invalid or unfetched --head ref: ${HEAD}" >&2
    exit 2
fi

# Assertion regex — covers all 14 assert.* methods used across the repo
ASSERT_RE='assert\.(equal|ok|deepEqual|strictEqual|deepStrictEqual|notEqual|notDeepEqual|throws|doesNotThrow|rejects|doesNotReject|match|doesNotMatch|fail)'

# Step 1: Get three-dot diff across all test suites using explicit :(glob) pathspecs
diff_output=$(git diff "${BASE}...${HEAD}" -- \
    ':(glob)test/**/*.test.js' \
    ':(glob)test/**/*.test.mjs' \
    ':(glob)router/test/**/*.test.js' \
    ':(glob)router/test/**/*.test.mjs' \
    ':(glob)router/test/**/*.test.ts' \
    ':(glob)mcp-server/test/**/*.test.js' \
    ':(glob)mcp-server/test/**/*.test.mjs' \
    ':(glob)packages/cli/test/**/*.test.js' \
    ':(glob)packages/cli/test/**/*.test.mjs')

if [[ -z "$diff_output" ]]; then
    exit 0
fi

# Step 2: Use awk to detect hunks with both - and + assertion lines
flips=$(printf '%s\n' "$diff_output" | awk -v re="$ASSERT_RE" '
    /^diff --git/ {
        # Emit previous hunk if it was a flip
        if (is_test && has_minus && has_plus) {
            print file "|" hunk_line "|" minus_line "|" plus_line
        }
        has_minus = 0; has_plus = 0; minus_line = ""; plus_line = ""; hunk_line = ""
        file = $NF
        sub(/^b\//, "", file)
        is_test = (file ~ /^(test|mcp-server\/test|packages\/cli\/test)\/.*\.test\.(js|mjs)$/ || file ~ /^router\/test\/.*\.test\.(js|mjs|ts)$/)
    }
    /^@@/ && is_test {
        if (has_minus && has_plus) {
            print file "|" hunk_line "|" minus_line "|" plus_line
        }
        has_minus = 0; has_plus = 0; minus_line = ""; plus_line = ""
        hunk_line = $0
    }
    is_test && /^-/ && !/^---/ {
        line = $0
        sub(/^-/, "", line)
        gsub(/^[ \t]+/, "", line)
        if (match(line, re)) {
            has_minus = 1
            if (minus_line == "") minus_line = $0
        }
    }
    is_test && /^\+/ && !/^\+\+\+/ {
        line = $0
        sub(/^\+/, "", line)
        gsub(/^[ \t]+/, "", line)
        if (match(line, re)) {
            has_plus = 1
            if (plus_line == "") plus_line = $0
        }
    }
    END {
        if (is_test && has_minus && has_plus) {
            print file "|" hunk_line "|" minus_line "|" plus_line
        }
    }
')

if [[ -z "$flips" ]]; then
    exit 0
fi

# Step 3: Check commit message bodies only (delimited by ASCII RS \036) for single-line or multiline justification trailers
log_output=$(git log "${BASE}..${HEAD}" --format='%b%x1e')

if printf '%s\n' "$log_output" | awk '
    BEGIN { found = 0; awaiting = 0 }
    {
        end_commit = (index($0, "\036") > 0)
        line = $0
        gsub(/\036/, "", line)
        gsub(/\r$/, "", line)

        if (line ~ /^(BEHAVIOR-CHANGE|ASSERTION-REFACTOR):[[:space:]]+[^[:space:]]/) {
            found = 1
            exit 0
        } else if (line ~ /^(BEHAVIOR-CHANGE|ASSERTION-REFACTOR):[[:space:]]*$/) {
            awaiting = 1
        } else if (awaiting && line ~ /[^[:space:]]/ && line !~ /^[A-Za-z][A-Za-z0-9-]*:[[:space:]]*$/) {
            found = 1
            exit 0
        }

        if (end_commit) {
            awaiting = 0
        }
    }
    END { exit (found ? 0 : 1) }
'; then
    exit 0
fi

# Step 4: Emit actionable error
echo "ASSERTION-FLIP DETECTED — justification required" >&2
echo "" >&2

printf '%s\n' "$flips" | while IFS='|' read -r file hunk minus plus; do
    echo "File: ${file}" >&2
    echo "Hunk starting at: ${hunk}" >&2
    echo "" >&2
    echo "  ${minus}" >&2
    echo "  ${plus}" >&2
    echo "" >&2
done

cat >&2 << 'MSG'
To proceed, add one of the following to your commit message body (not subject):
  BEHAVIOR-CHANGE: <explain what user-facing behavior is intentionally changing>
  ASSERTION-REFACTOR: <explain why this is cosmetic, not behavioral>
MSG

exit 1
