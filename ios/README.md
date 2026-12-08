# macros for iPhone

A SwiftUI app for the macros food diary. It uses the same server and API as the web app, writes
diary entries and water to Apple Health, and reads activity from it. It needs iOS 27 and Xcode 27.

## Generate the project

`project.yml` is the source of the Xcode project. The generated `Macros.xcodeproj` is committed,
so you can open it directly. The source folders are synchronized folders: a new Swift file needs no
project change. After you change `project.yml`, generate the project again:

```sh
brew install xcodegen   # once
cd ios
xcodegen generate
```

## Build and test on the simulator

The simulator build needs no signing team.

```sh
cd ios
xcodebuild test -project Macros.xcodeproj -scheme Macros \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro,OS=27.0'
```

In Xcode, choose the Macros scheme and an iOS 27 simulator, then press Command-U for the tests or
Command-R to run.

### Sample mode

Debug builds can run without the server. Add the launch argument `-sample` (Xcode: Product, Scheme,
Edit Scheme, Run, Arguments). The app then signs in as a sample user and serves sample data.
Add `-screen <name>` to open one screen at launch, for screenshots. The names are in
`Macros/Sample/SampleScreen.swift`.

```sh
xcrun simctl launch booted dev.macros.app -sample -screen addFood
xcrun simctl io booted screenshot add-food.png
```

## Install on an iPhone with a Personal Team

You need no paid developer account, but the app then expires 7 days after each install.

1. In Xcode, open Settings, Accounts, and add your Apple ID. Xcode makes a Personal Team.
2. On the iPhone, open Settings, Privacy & Security, and turn on Developer Mode. The iPhone restarts.
3. Connect the iPhone by cable once, and trust the Mac.
4. In Xcode, select the Macros target, open Signing & Capabilities, and choose your Personal Team.
   If Xcode says the bundle identifier is taken, change `dev.macros.app` to an identifier of your
   own in `project.yml`, and generate the project again.
5. Choose the iPhone as the run destination and press Command-R.
6. The first time, the iPhone refuses to open the app. Open Settings, General, VPN & Device
   Management, choose your Apple ID, and trust it.

Build and run again from Xcode at least once every 7 days. When the app expires, nothing is lost:
the server keeps the diary, and the next Health sync catches up.

The iPhone reaches the server only while Tailscale is on.
