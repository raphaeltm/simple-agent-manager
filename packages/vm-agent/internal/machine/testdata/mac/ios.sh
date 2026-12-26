#!/bin/bash
# An iOS app, built, tested with a UI test and shown in the Simulator, by a slot's user.
cd "$HOME/../work" || exit 1
OUT=$PWD/out; mkdir -p "$OUT" app/App app/UITests; cd app || exit 1
limit() { perl -e 'alarm shift; exec @ARGV or die' "$@"; }
FAILED=0
step() { local name=$1; shift; local s; s=$(perl -MTime::HiRes=time -e 'printf "%.2f",time'); "$@" >"$OUT/$name.txt" 2>&1; local code=$?
  echo "STEP $name | exit $code | $(perl -MTime::HiRes=time -e "printf '%.1f',time-$s")s"; [ $code = 0 ] || { FAILED=1; tail -n 25 "$OUT/$name.txt"; }; return $code; }
id; xcodebuild -version; sysctl -n hw.ncpu hw.memsize machdep.cpu.brand_string
cat > project.yml <<'Y'
name: Hello
options: {bundleIdPrefix: org.example.hello, deploymentTarget: {iOS: "17.0"}}
settings: {CODE_SIGN_IDENTITY: "-", GENERATE_INFOPLIST_FILE: true}
targets:
  Hello: {type: application, platform: iOS, sources: [App], settings: {INFOPLIST_KEY_UILaunchScreen_Generation: true}}
  HelloUITests: {type: bundle.ui-testing, platform: iOS, sources: [UITests], dependencies: [{target: Hello}]}
schemes:
  Hello: {build: {targets: {Hello: all, HelloUITests: [test]}}, test: {targets: [HelloUITests]}}
Y
cat > App/Hello.swift <<'S'
import Observation
import SwiftUI
@main struct Hello: App { var body: some Scene { WindowGroup { Counter() } } }
@Observable final class Taps { var count = 0 } // a macro, and a preview below: both need Xcode's own sandbox
struct Counter: View {
  @State private var taps = Taps()
  var body: some View {
    VStack(spacing: 28) {
      Image(systemName: "leaf.circle.fill").font(.system(size: 96)).foregroundStyle(.green)
      Text("Built by an agent on this Mac").font(.title2).bold()
      Text("No containers. Taps: \(taps.count)").accessibilityIdentifier("count")
      Button("Tap me") { taps.count += 1 }.buttonStyle(.borderedProminent).tint(.green).controlSize(.large)
    }.padding()
  }
}
#Preview { Counter() }
S
cat > UITests/HelloUITests.swift <<'S'
import XCTest
final class HelloUITests: XCTestCase {
  @MainActor func testTapping() {
    let app = XCUIApplication(); app.launch()
    app.buttons["Tap me"].tap(); app.buttons["Tap me"].tap()
    XCTAssertTrue(app.staticTexts["No containers. Taps: 2"].waitForExistence(timeout: 10))
    let shot = XCTAttachment(screenshot: app.screenshot()); shot.name = "after"; shot.lifetime = .keepAlways; add(shot)
  }
}
S
step generate xcodegen generate
step simulators limit 180 xcrun simctl list devicetypes runtimes
TYPE=$(xcrun simctl list devicetypes -j | python3 -c 'import json,sys; print([d["identifier"] for d in json.load(sys.stdin)["devicetypes"] if d["name"].startswith("iPhone 1")][-1])')
RUNTIME=$(xcrun simctl list runtimes -j | python3 -c 'import json,sys; print([r["identifier"] for r in json.load(sys.stdin)["runtimes"] if r["platform"]=="iOS" and r["isAvailable"]][-1])')
echo "device $TYPE on $RUNTIME"
DEVICE=$(xcrun simctl create sam "$TYPE" "$RUNTIME") || { echo "no device"; exit 1; }
B="xcodebuild -project Hello.xcodeproj -scheme Hello -destination id=$DEVICE -derivedDataPath $PWD/dd"
step boot limit 420 xcrun simctl bootstatus "$DEVICE" -b
step build limit 600 $B build
sed -i '' 's/on this Mac/on your own Mac/' App/Hello.swift
step rebuild limit 600 $B build
step uitest limit 900 $B test -resultBundlePath "$OUT/result.xcresult"
step install xcrun simctl install "$DEVICE" dd/Build/Products/Debug-iphonesimulator/Hello.app
step launch limit 60 xcrun simctl launch "$DEVICE" org.example.hello.Hello
sleep 25 # a virtual Mac with three cores draws slowly
step screenshot limit 60 xcrun simctl io "$DEVICE" screenshot "$OUT/simulator.png"
xcrun simctl shutdown "$DEVICE"
xcrun xcresulttool export attachments --path "$OUT/result.xcresult" --output-path "$OUT/attachments" >/dev/null 2>&1
rm -rf "$OUT/result.xcresult"
exit $FAILED
