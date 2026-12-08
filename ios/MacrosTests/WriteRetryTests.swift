import Testing
@testable import Macros

@MainActor
struct WriteRetryTests {
    private func form(_ energy: Double = 300) -> QuickAddRequest {
        QuickAddRequest(date: "2026-11-10", meal: .lunch, label: "Curry", energyKcal: energy)
    }

    private func send(_ retry: WriteRetry<QuickAddRequest>, _ body: QuickAddRequest, failing error: APIError) async {
        _ = try? await retry.send(body) { _ -> Int in throw error }
    }

    @Test func aLostAnswerReusesTheRequestForTheSameForm() async {
        let retry = WriteRetry<QuickAddRequest>()
        let first = retry.request(for: form())
        await send(retry, first, failing: .offline)

        #expect(retry.request(for: form()).idempotencyKey == first.idempotencyKey)
        #expect(retry.request(for: form(350)).idempotencyKey != first.idempotencyKey)
    }

    @Test func aClearAnswerStartsAFreshRequest() async {
        let retry = WriteRetry<QuickAddRequest>()
        let first = retry.request(for: form())
        await send(retry, first, failing: .server(status: 422, code: "invalid", currentVersion: nil))
        #expect(retry.request(for: form()).idempotencyKey != first.idempotencyKey)

        await send(retry, first, failing: .offline)
        _ = try? await retry.send(first) { _ in 1 }
        #expect(retry.request(for: form()).idempotencyKey != first.idempotencyKey)
    }
}
