import Foundation
import Synchronization
@testable import Macros

// Answers requests for one test host with a handler, and counts them.
final class StubURLProtocol: URLProtocol {
    typealias Handler = @Sendable (URLRequest) -> (status: Int, headers: [String: String], body: Data)

    private static let handlers = Mutex<[String: Handler]>([:])
    private static let counts = Mutex<[String: Int]>([:])

    // A LiveAPI whose requests go to `handler`, with its own gate.
    static func api(
        defaults: UserDefaults = UserDefaults(suiteName: "test-\(UUID().uuidString)")!,
        onUnauthenticated: @escaping @Sendable () -> Void = {},
        handler: @escaping Handler
    ) -> (api: LiveAPI, host: String, defaults: UserDefaults) {
        let host = "test-\(UUID().uuidString.lowercased()).invalid"
        handlers.withLock { $0[host] = handler }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        let api = LiveAPI(
            baseURL: URL(string: "https://\(host)")!, session: URLSession(configuration: configuration),
            gate: RequestGate(defaults: defaults), onUnauthenticated: onUnauthenticated, token: { "token" })
        return (api, host, defaults)
    }

    static func requests(to host: String) -> Int { counts.withLock { $0[host] ?? 0 } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let host = request.url?.host() ?? ""
        Self.counts.withLock { $0[host, default: 0] += 1 }
        guard let handler = Self.handlers.withLock({ $0[host] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        let answer = handler(request)
        if answer.status == 0 { return }  // Never answers.
        let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: nil, headerFields: answer.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
