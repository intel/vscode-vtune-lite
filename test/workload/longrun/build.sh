#!/usr/bin/env bash
# Copyright (C) 2026 Intel Corporation
#
# SPDX-License-Identifier: MIT
#
# Build the longrun workload. Needs icpx (oneAPI DPC++); source the oneAPI setup
# first, or point SETVARS at it:
#
#   SETVARS=/opt/intel/oneapi/setvars.sh ./build.sh
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v icpx >/dev/null 2>&1; then
  # Only when icpx is missing: sourcing setvars again in a shell that already has it
  # is slow and prints a banner for nothing.
  source "${SETVARS:-/opt/intel/oneapi/setvars.sh}" >/dev/null
fi

icpx -fsycl -O2 -o longrun longrun.cpp
echo "built $(pwd)/longrun, try: ./longrun 120"
