import SwiftUI

@main
struct MacrosApp: App {
    @State private var app = AppModel.launchModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .environment(app.diary)
                .task { await app.start() }
        }
    }
}

extension AppModel {
    static func launchModel() -> AppModel {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-sample") {
            return AppModel(api: SampleAPI(today: Dates.isoDate(of: .now, in: .current)), isSample: true)
        }
        #endif
        return AppModel()
    }
}
