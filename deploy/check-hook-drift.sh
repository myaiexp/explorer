#!/usr/bin/env bash
# Compare the git hook committed under deploy/ against the copy its host runs.
#
# WHY: shelly's post-receive hook rebuilds junctions-cache on every deploy, and a
# push updates everything on that host except the hook. An edit committed here
# changes nothing until it is copied over, and an edit made there is invisible here.
#
# Each file named post-receive declares where it runs, in the headers
# check-nginx-drift.sh reads:
#
#   # deploy-host: shelly                             `local` = this box, else an ssh destination
#   # deploy-as:   /home/…/wander.git/hooks/post-receive
#
# A hook missing either FAILS rather than being skipped. The comparison is byte for
# byte, comments included: the hook is installed by copying the whole file, so any
# difference means it was not. git ignores a hook without the executable bit, so an
# installed copy that lacks it is DRIFT as well.
#
# Exit 1 on DRIFT, MISSING, a read ERROR or an undeclared header. An UNREACHABLE
# host only warns, as in check-unit-drift.sh. Reports only; installing is by hand
# (deploy/README.md § Junctions-cache on shelly).

set -uo pipefail

# Seams, both defaulting to production: the tree to scan, and a prefix in front of
# every declared install path. Overridden by the tests to drive a fixture root.
HOOK_SRC_DIR="${HOOK_SRC_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
HOOK_ROOT_PREFIX="${HOOK_ROOT_PREFIX:-}"

# read_installed + mark_unreachable: the bounded ssh read and its exit codes.
# shellcheck source=lib/read-installed.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/read-installed.sh"

failed=0
checked=0

# First line: whether git would run the installed copy. Then the copy itself.
# POSIX sh, because read_installed runs it on the host.
EMIT_WITH_MODE='if [ -x "$1" ]; then echo runs; else echo ignored; fi; cat "$1"'

header() {
    sed -n "s/^#[[:space:]]*$1:[[:space:]]*\([^[:space:]]\{1,\}\)[[:space:]]*$/\1/p" "$2" | head -1
}

report() {
    printf '  %-40s %s\n' "$1" "$2"
}

echo "Hook drift check (repo → installed)"

while IFS= read -r src; do
    checked=$((checked + 1))
    name="${src#"$HOOK_SRC_DIR"/}"

    host="$(header deploy-host "$src")"
    as="$(header deploy-as "$src")"
    if [[ -z "$host" || -z "$as" ]]; then
        [[ -z "$host" ]] && missing=deploy-host || missing=deploy-as
        report "$name" "UNDECLARED — no $missing: header"
        failed=1
        continue
    fi

    if installed=$(read_installed "$host" "$HOOK_ROOT_PREFIX$as" "$EMIT_WITH_MODE"); then
        if [[ "${installed#*$'\n'}" != "$(cat "$src")" ]]; then
            report "$name" "DRIFT — $host:$as differs from the committed hook"
            failed=1
        elif [[ "${installed%%$'\n'*}" != runs ]]; then
            report "$name" "DRIFT — $host:$as is not executable, so git ignores it"
            failed=1
        else
            report "$name" "ok ($host)"
        fi
    else
        case $? in
            10) report "$name" "MISSING — not installed at $host:$as"; failed=1 ;;
            11) report "$name" "unreachable — could not ssh to $host (not checked)"; mark_unreachable "$host" ;;
            12) report "$name" "ERROR — reading $host:$as failed ($installed)"; failed=1 ;;
        esac
    fi
done < <(find "$HOOK_SRC_DIR" -type f -name post-receive | sort)

if [[ $checked -eq 0 ]]; then
    echo "  no hooks found under $HOOK_SRC_DIR — the scan is broken, not the deployment"
    exit 1
fi

if [[ $failed -ne 0 ]]; then
    echo "Hook drift: the host does NOT run the committed hook. Copy it over (deploy/README.md)."
    exit 1
fi

echo "Hook drift: none ($checked checked)"
