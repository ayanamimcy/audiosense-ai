#!/bin/bash
set -eu
cd "$(dirname "$0")"
app=".build/AudioSense Interview.app"
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/"
swiftc -swift-version 5 -module-cache-path "$PWD/.build/cache" -target "$(uname -m)-apple-macosx15.0" -parse-as-library Sources/*.swift -o "$app/Contents/MacOS/Interview"
codesign --force --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict "$app"
