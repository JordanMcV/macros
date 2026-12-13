import Foundation
import OSLog

// Fetches today from the server with the app's token. Keeps the last answer, so the widgets can
// show it, with its time, when the server cannot be reached.
enum TodayLoader {
    private static let log = Logger(subsystem: "dev.macros.app.widgets", category: "today")
    private static let cacheKey = "widgets.today"

    private struct Unauthenticated: Error {}

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    static func load(now: Date = .now) async -> TodayState {
        guard let token = TokenStore().load() else { return .signedOut }
        let today = Dates.isoDate(of: now, in: .current)
        do {
            let snapshot = TodaySnapshot(day: try await fetchDay(today, token: token), fetchedAt: now)
            save(snapshot)
            return .day(snapshot, asOf: nil)
        } catch is Unauthenticated {
            return .signedOut
        } catch {
            log.error("[Widgets] Could not load today: \(String(describing: error), privacy: .public)")
            guard let cached = cached() else { return .unavailable }
            return .day(cached.date == today ? cached : cached.newDay(today), asOf: cached.fetchedAt)
        }
    }

    private static func fetchDay(_ date: IsoDate, token: String) async throws -> Day {
        var request = URLRequest(url: AppConfig.webURL("/api/diary/days/\(date)"), timeoutInterval: 15)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpShouldHandleCookies = false
        let (data, response) = try await URLSession(configuration: .ephemeral).data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw Unauthenticated() }
        guard status == 200 else { throw URLError(.badServerResponse) }
        return try decoder.decode(Day.self, from: data)
    }

    private static func save(_ snapshot: TodaySnapshot) {
        if let data = try? JSONEncoder().encode(snapshot) { UserDefaults.standard.set(data, forKey: cacheKey) }
    }

    private static func cached() -> TodaySnapshot? {
        UserDefaults.standard.data(forKey: cacheKey).flatMap { try? JSONDecoder().decode(TodaySnapshot.self, from: $0) }
    }
}
