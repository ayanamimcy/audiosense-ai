#!/bin/bash
set -eu
cd "$(dirname "$0")"
app=".build/AudioSense Interview.app"
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/"
# CI sets these from the tag and the run number.
[ -z "${VERSION:-}" ] || /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$app/Contents/Info.plist"
[ -z "${BUILD_NUMBER:-}" ] || /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$app/Contents/Info.plist"
swiftc -swift-version 5 -module-cache-path "$PWD/.build/cache" -target "$(uname -m)-apple-macosx15.0" -parse-as-library Sources/*.swift -o "$app/Contents/MacOS/Interview"
codesign --force --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict "$app"
