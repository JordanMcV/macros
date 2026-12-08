import Foundation

enum AppConfig {
    static let serverURL = URL(string: "https://macros.example.ts.net")!
    static let callbackScheme = "macros-app"
    static let healthSyncTaskIdentifier = "dev.macros.app.health-sync"
    static let clientName = "iPhone"

    static func webURL(_ path: String) -> URL {
        URL(string: path, relativeTo: serverURL)!.absoluteURL
    }
}
