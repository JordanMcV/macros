# macros for iPhone

A SwiftUI app for the macros food diary. It uses the same server and API as the web app, writes
diary entries and water to Apple Health, and reads activity from it. It has widgets and Siri
shortcuts. It needs iOS 27 and Xcode 27.

The app is not in the App Store. You build it and install it on your own iPhone, and it talks to
your own macros server ([docs/setup.md](../docs/setup.md)).

## Set your team, bundle identifier and server

The project reads three build settings from `Config/Local.xcconfig`, which Git ignores:

```sh
cd ios
cp Config/Local.xcconfig.example Config/Local.xcconfig
```

| Setting | Value |
|---|---|
| `DEVELOPMENT_TEAM` | Your Apple team ID. Xcode shows it in Settings, Accounts. |
| `APP_BUNDLE_ID` | A bundle identifier that only you use, for example `dev.macros.app.yourname`. |
| `MACROS_SERVER_HOST` | The host name of your server, without `https://`. It is the `RP_ID` of the server. |

Without the file, the defaults in `Config/Shared.xcconfig` apply: no team, the bundle identifier
`dev.macros.app`, and the host `macros.example.ts.net`. That is enough for the simulator and the
tests, but not for an iPhone.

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

The simulator build needs no signing team and no `Local.xcconfig`.

```sh
cd ios
xcodebuild test -project Macros.xcodeproj -scheme Macros \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro,OS=27.0'
```

`xcrun simctl list devices available` shows the simulators you have. In Xcode, choose the Macros
scheme and an iOS 27 simulator, then press Command-U for the tests or Command-R to run.

### Sample mode

Debug builds can run without the server. Add the launch argument `-sample` (Xcode: Product, Scheme,
Edit Scheme, Run, Arguments). The app then signs in as a sample user and serves sample data.
Add `-screen <name>` to open one screen at launch, for screenshots. The names are in
`Macros/Sample/SampleScreen.swift`. Use your own bundle identifier in the command:

```sh
xcrun simctl launch booted dev.macros.app -sample -screen addFood
xcrun simctl io booted screenshot add-food.png
```

## Install on an iPhone

1. In Xcode, open Settings, Accounts, and add your Apple ID.
2. Set the three values in `Config/Local.xcconfig`, as above.
3. On the iPhone, open Settings, Privacy & Security, and turn on Developer Mode. The iPhone restarts.
4. Connect the iPhone by cable once, and trust the Mac.
5. Open `Macros.xcodeproj`, choose the iPhone as the run destination, and press Command-R. Xcode
   creates the signing certificate and the provisioning profiles.
6. The first time, the iPhone refuses to open the app. Open Settings, General, VPN & Device
   Management, choose your Apple ID, and trust it.

The app uses HealthKit, a shared Keychain group for the widgets, and Siri. A paid Apple Developer
Program membership supports all of them. A free Personal Team expires the app 7 days after each
install, and it does not support every capability, so the build can fail at signing. When the app
expires, nothing is lost: the server keeps the diary, and the next Health sync catches up.

## Sign in

Open the app and choose to sign in. The app opens your server's sign-in page, you sign in with your
passkey, and the page links the app. The iPhone reaches the server only while Tailscale is on,
unless you open the server with Funnel ([docs/runbook.md](../docs/runbook.md), "Exposure").

If you change `MACROS_SERVER_HOST` later, sign out in the app first. The app keeps its token in the
Keychain and would send it to the new host.
