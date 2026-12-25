#!/bin/sh
# `pnpm build` in server/ and junctions-cache/ — compile src/ into a fresh dist/
# and swap it in whole. Runs in the package's directory; $1 is its tsconfig.
#
# tsc never deletes the output of a source that was renamed or removed, so
# compiling into the existing dist/ keeps every module it ever had. Emptying dist/
# first would leave the running services and the 15-minute storage check
# (deploy/wander-storage-check.service) without files for the whole compile, and
# for good if it fails. Two renames keep that gap to an instant.
set -eu

rm -rf dist.next dist.old
tsc -p "$1" --outDir dist.next
if [ -d dist ]; then mv dist dist.old; fi
mv dist.next dist
rm -rf dist.old
