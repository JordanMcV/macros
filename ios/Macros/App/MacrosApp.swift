import SwiftUI

@main
struct MacrosApp: App {
    @State private var app = AppModel.launchModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .task { await app.start() }
        }
    }
}

extension AppModel {
    static func launchModel() -> AppModel {
        AppModel()
    }
}
