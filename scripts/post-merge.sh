#!/bin/bash
set -e
# Merge setup has no terminal for pnpm's dependency directory prompt.
CI=true pnpm install --frozen-lockfile
pnpm --filter db push
