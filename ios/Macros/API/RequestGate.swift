import Foundation
import Synchronization

// The server allows an app token 300 requests a minute, then answers 429 with Retry-After. The
// gate keeps the time before which no request may go, for every caller of the token, and keeps
// it across launches, so a background launch does not hit the limit again.
final class RequestGate: Sendable {
    private let notBefore: Mutex<Date?>
    nonisolated(unsafe) private let defaults: UserDefaults
    private static let key = "api.notBefore"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        notBefore = Mutex(defaults.object(forKey: Self.key) as? Date)
    }

    // Throws `rateLimited` with the seconds still to wait.
    func check(now: Date = .now) throws {
        let wait = notBefore.withLock { $0.map { $0.timeIntervalSince(now) } ?? 0 }
        if wait > 0 { throw APIError.rateLimited(retryAfter: Int(wait.rounded(.up))) }
    }

    func hold(seconds: Int, now: Date = .now) {
        let until = now.addingTimeInterval(TimeInterval(seconds))
        notBefore.withLock { current in
            if let current, current >= until { return }
            current = until
        }
        defaults.set(until, forKey: Self.key)
    }
}
