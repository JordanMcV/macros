import BackgroundTasks
import Foundation

// Best effort: iOS decides when the refresh runs. The scene's backgroundTask handler runs the sync.
enum BackgroundRefresh {
    static func schedule() {
        let request = BGAppRefreshTaskRequest(identifier: AppConfig.healthSyncTaskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 60 * 60)
        Task { try? await BGTaskScheduler.shared.submitTaskRequest(request) }
    }
}
