import Foundation
import Observation

protocol IdempotentRequest: Hashable, Sendable {
    var idempotencyKey: String { get set }
}

extension LogFoodsRequest: IdempotentRequest {}
extension QuickAddRequest: IdempotentRequest {}
extension LogSavedMealRequest: IdempotentRequest {}

// A form's last write when its answer was lost: the server may have done it. The next tap with
// the same values sends the same request with the same key, so the server does not log it twice.
@MainActor
@Observable
final class WriteRetry<Body: IdempotentRequest> {
    private(set) var unresolved: Body?

    // The request to send for `fresh`: the unresolved one when only the key differs.
    func request(for fresh: Body) -> Body {
        guard let unresolved else { return fresh }
        var same = fresh
        same.idempotencyKey = unresolved.idempotencyKey
        return same == unresolved ? unresolved : fresh
    }

    func send<Result>(_ body: Body, _ write: (Body) async throws -> Result) async throws -> Result {
        do {
            let result = try await write(body)
            unresolved = nil
            return result
        } catch {
            unresolved = (error as? APIError)?.isAmbiguous == true ? body : nil
            throw error
        }
    }
}
