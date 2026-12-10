#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

wizard_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "${1:?usage: apply-patches.sh UPSTREAM_CHECKOUT}"

# Every change goes through the index (--index), so a later patch can fall back to a 3-way merge on files an
# earlier one already changed.

# These upstream changes overlap older wizard patches. If the exact upstream
# diff is present, undo its duplicate before applying the full wizard stack.
for patch in "$wizard_dir"/upstream-backports/*.patch; do
    if git apply --reverse --check "$patch" 2>/dev/null; then
        git apply --index --reverse "$patch"
        echo "using wizard backport: ${patch##*/}"
    fi
done

for patch in "$wizard_dir"/patches/*.patch; do
    if git apply --check "$patch" 2>/dev/null; then
        git apply --index "$patch"
        echo "applied: ${patch##*/}"
    elif git apply --reverse --check "$patch" 2>/dev/null; then
        echo "already upstream, skipped: ${patch##*/}"
    elif git apply --3way "$patch" >/dev/null 2>&1 && [ -z "$(git diff --name-only --diff-filter=U)" ]; then
        # Upstream moved the lines around this patch, but a 3-way merge (using the blobs the patch names, which needs
        # the upstream history) placed it without conflicts. The image is built; refresh the patch when convenient.
        echo "::warning::applied with a 3-way merge, refresh this patch: ${patch##*/}"
    else
        echo "::error::patch no longer applies: ${patch##*/}"
        git apply --check "$patch"
        exit 1
    fi
done
