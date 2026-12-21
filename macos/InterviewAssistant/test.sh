#!/bin/bash
set -eu
cd "$(dirname "$0")"
mkdir -p .build
swiftc -swift-version 5 -module-cache-path "$PWD/.build/cache" -target "$(uname -m)-apple-macosx15.0" -parse-as-library Sources/{Audio,API,Assistant}.swift Tests/Smoke.swift -o .build/check
.build/check
