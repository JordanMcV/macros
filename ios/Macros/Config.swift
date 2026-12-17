import Foundation

enum AppConfig {
    // The host comes from MACROS_SERVER_HOST in Config/Local.xcconfig, through Info.plist.
    static let serverURL: URL = {
        let host = Bundle.main.object(forInfoDictionaryKey: "MacrosServerHost") as? String ?? ""
        let isHost = !host.isEmpty && host.allSatisfy { $0.isLetter || $0.isNumber || ".-:".contains($0) }
        guard isHost, let url = URL(string: "https://\(host)") else {
            fatalError("Set MACROS_SERVER_HOST in ios/Config/Local.xcconfig")
        }
        return url
    }()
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
