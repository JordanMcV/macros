import AppIntents

// Opens Chat with the keyboard up. The app and the widget extension both build it: the Control
// Center control and the Siri result use it.
struct OpenChatIntent: AppIntent {
    static let title: LocalizedStringResource = "Open chat"
    static let description = IntentDescription("Opens the chat in macros, ready to type.")
    static let openAppWhenRun = true

    func perform() async throws -> some IntentResult & OpensIntent {
        .result(opensIntent: OpenURLIntent(AppConfig.widgetChatURL))
    }
}
