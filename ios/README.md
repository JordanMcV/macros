# macros for iPhone

A SwiftUI app for the macros food diary. It uses the same server and API as the web app, writes
diary entries, water and supplements to Apple Health, and reads activity from it. It has widgets and Siri
shortcuts. It needs iOS 27 and Xcode 27.

The app is not in the App Store. You build it and install it on your own iPhone, and it talks to
your own macros server ([docs/setup.md](../docs/setup.md)).

Each command block below starts in the repository root.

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
3. Connect the iPhone by cable once, and trust the Mac. Open Xcode's Devices and Simulators window,
   so that Xcode prepares the iPhone.
4. On the iPhone, open Settings, Privacy & Security, and turn on Developer Mode. The setting appears
   only after the iPhone was connected to Xcode. The iPhone restarts.
5. Open `Macros.xcodeproj`, choose the iPhone as the run destination, and press Command-R. Xcode
   creates the signing certificate and the provisioning profiles.
6. The first time, the iPhone refuses to open the app. Open Settings, General, VPN & Device
   Management, choose your Apple ID, and trust it.

The app uses HealthKit, a shared Keychain group for the widgets, and Siri. A paid Apple Developer
Program membership supports all of them. A free Personal Team expires the app 7 days after each
install, and it does not support every capability, so the build can fail at signing. When the app
expires, the server still has the diary. After the next install, the Health sync catches up on
food and water, and on the last 7 days of activity.

## Sign in

Open the app and choose to sign in. The app opens your server's sign-in page, you sign in with your
passkey, and the page links the app. The iPhone reaches the server only while Tailscale is on,
unless you open the server with Funnel ([docs/runbook.md](../docs/runbook.md), "Exposure").

## Change the server

The app does not record which server its token and its Apple Health sync belong to. Do not point
an installed app at another server. A build with the same bundle identifier and a new
`MACROS_SERVER_HOST` would do the following:

- Send the old server's token to the new server.
- After sign-in, upload weight and up to 7 days of activity from Health to the new server, without
  asking again.
- Delete from Health the food and water samples that the app wrote and that the new server's diary
  does not have.

For another server, build a second app:

1. In the old app, sign out while it reaches the old server.
2. On the old server's Account page, check that the iPhone is not under "Connected apps". If it is,
   disconnect it there.
3. Set a new `APP_BUNDLE_ID` and the new `MACROS_SERVER_HOST` in `Config/Local.xcconfig`, and
   install the app. The new app has its own Keychain group and its own settings. It cannot read the
   old token, and it asks about Apple Health again. Choose "Not now" there if the new server must
   not get your Health data.
4. Delete the old app. The samples that it wrote stay in Health.
