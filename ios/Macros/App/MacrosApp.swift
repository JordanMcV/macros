import AppIntents
import SwiftUI

@main
struct MacrosApp: App {
    @State private var app: AppModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let app = AppModel.launchModel()
        _app = State(initialValue: app)
        AppDependencyManager.shared.add(dependency: app)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .environment(app.diary)
                .environment(app.health)
                .environment(app.chat)
                .task { await app.start() }
        }
        .onChange(of: scenePhase) { old, new in
            switch new {
            case .active where old == .background: Task { await app.becameActive() }
            case .background: BackgroundRefresh.schedule()
            default: break
            }
        }
        .backgroundTask(.appRefresh(AppConfig.healthSyncTaskIdentifier)) {
            await app.backgroundRefresh()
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
