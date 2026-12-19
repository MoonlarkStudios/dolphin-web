#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# CI only. Finish fetching submodules before the upstream build inspects
# the checkout. A partial submodule can look like an unpinned revision.
set -euo pipefail
cd "${DOLPHIN_SOURCE:?}"
[[ ! -e vendor/dolphin && ! -L vendor/dolphin ]] || exit 1
log=$(mktemp "${RUNNER_TEMP:?}/dolphin-fetch.XXXXXX")
if node tools/fetch-dolphin.mjs 2>&1 | tee "$log"; then
  exit 0
fi

# Resume only a transport timeout in the pinned submodule command. Never
# retry a provenance failure, patch application, build or comparison.
grep -Eq "^fatal: unable to access 'https://github.com/[^']+': SSL connection timeout$" "$log"
[[ $(tail -n 1 "$log") == 'git submodule update --init --recursive --depth 1 failed' ]]
echo '::warning::Resuming the interrupted Dolphin submodule download once'
sleep 5
git -C vendor/dolphin submodule update --init --recursive --depth 1
node tools/fetch-dolphin.mjs
