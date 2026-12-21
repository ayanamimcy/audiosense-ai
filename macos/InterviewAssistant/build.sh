#!/bin/bash
set -eu
cd "$(dirname "$0")"
app=".build/AudioSense Interview.app"
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/"
# CI sets these from the tag and the run number.
[ -z "${VERSION:-}" ] || /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$app/Contents/Info.plist"
[ -z "${BUILD_NUMBER:-}" ] || /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$app/Contents/Info.plist"
# Finder, Launchpad and permission dialogs use this icon. Resources/AppIcon.png is rendered from AppIcon.svg.
icons=".build/AppIcon.iconset"
rm -rf "$icons"
mkdir -p "$icons" "$app/Contents/Resources"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" Resources/AppIcon.png --out "$icons/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" Resources/AppIcon.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$app/Contents/Resources/AppIcon.icns"
swiftc -swift-version 5 -module-cache-path "$PWD/.build/cache" -target "$(uname -m)-apple-macosx15.0" -parse-as-library Sources/*.swift -o "$app/Contents/MacOS/Interview"
codesign --force --sign "${SIGN_IDENTITY:--}" "$app"
codesign --verify --strict "$app"
