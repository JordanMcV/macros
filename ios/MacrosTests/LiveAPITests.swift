import Foundation
import Synchronization
import Testing
@testable import Macros

struct LiveAPITests {
    private static let meBody = Data(#"{"user":{"id":"u","name":"Sam"},"token_id":"t","time_zone":"Europe/Dublin"}"#.utf8)
    private static let limited = Data(#"{"error":"rate_limited"}"#.utf8)

    @Test func a401FromAnyRequestSignsOut() async {
        let signals = Mutex(0)
        let body = Data(#"{"error":"unauthenticated"}"#.utf8)
        let stub = StubURLProtocol.api(onUnauthenticated: { signals.withLock { $0 += 1 } }) { _ in (401, [:], body) }

        _ = try? await stub.api.searchFoods("oats")
        _ = try? await stub.api.savedMeals()

        #expect(signals.withLock { $0 } == 2)
    }

    @Test func savedMealsReadsEveryPage() async throws {
        let mealData = try Fixture.data("saved-meal")
        let stub = StubURLProtocol.api { request in
            let meal = try! JSONSerialization.jsonObject(with: mealData)
            let offset = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?
                .queryItems?.first { $0.name == "offset" }?.value.flatMap(Int.init) ?? 0
            let count = max(0, min(20, 45 - offset))
            let body = ["saved_meals": Array(repeating: meal, count: count), "total": 45] as [String: Any]
            return (200, [:], try! JSONSerialization.data(withJSONObject: body))
        }

        let meals = try await stub.api.savedMeals()

        #expect(meals.count == 45)
        #expect(StubURLProtocol.requests(to: stub.host) == 3)
    }

    @Test func aCancelledRequestStopsWithoutARetry() async {
        let stub = StubURLProtocol.api { _ in (0, [:], Data()) }
        let task = Task { try await stub.api.me() }
        while StubURLProtocol.requests(to: stub.host) == 0 { await Task.yield() }
        task.cancel()

        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(StubURLProtocol.requests(to: stub.host) == 1)
    }

    @Test func aRateLimitHoldsEveryLaterRequestUntilRetryAfter() async throws {
        let stub = StubURLProtocol.api { _ in (429, ["Retry-After": "30"], Self.limited) }

        await #expect(throws: APIError.rateLimited(retryAfter: 30)) { try await stub.api.me() }
        await #expect(throws: APIError.rateLimited(retryAfter: 30)) { try await stub.api.savedMeals() }
        #expect(StubURLProtocol.requests(to: stub.host) == 1)

        // A new launch keeps the wait.
        let relaunched = RequestGate(defaults: stub.defaults)
        #expect(throws: APIError.self) { try relaunched.check() }
        #expect(throws: Never.self) { try relaunched.check(now: .now.addingTimeInterval(31)) }
    }
}
