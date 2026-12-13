import Foundation

enum AppConfig {
    static let serverURL = URL(string: "https://macros.example.ts.net")!
    static let callbackScheme = "macros-app"
    static let healthSyncTaskIdentifier = "dev.macros.app.health-sync"
    static let clientName = "iPhone"
    // The Keychain group the app and the widgets share, from Info.plist (MacrosKeychainGroup).
    static let keychainGroup = Bundle.main.object(forInfoDictionaryKey: "MacrosKeychainGroup") as? String
    static let widgetDiaryURL = URL(string: "\(callbackScheme)://diary")!
    static let widgetChatURL = URL(string: "\(callbackScheme)://chat")!

    static func webURL(_ path: String) -> URL {
        URL(string: path, relativeTo: serverURL)!.absoluteURL
    }
}
