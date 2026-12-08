import CryptoKit
import Foundation
import Security

// The app link sign-in (plan: "Sign-in, Q1"). The app opens /app/link with an S256 challenge and a
// random state; the web page redirects to macros-app://link?code=&state=; the app checks the state
// and sends the code with the verifier to POST /api/app/token.
struct LinkRequest: Sendable {
    let verifier: String
    let state: String

    init(verifier: String = randomToken(), state: String = randomToken(byteCount: 16)) {
        self.verifier = verifier
        self.state = state
    }

    var challenge: String { Self.challenge(for: verifier) }

    var url: URL {
        var components = URLComponents(url: AppConfig.webURL("/app/link"), resolvingAgainstBaseURL: false)!
        components.queryItems = [
            URLQueryItem(name: "challenge", value: challenge),
            URLQueryItem(name: "state", value: state),
        ]
        return components.url!
    }

    static func challenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    enum CallbackError: Error, Equatable {
        case wrongURL, stateMismatch, missingCode
    }

    // The one-time code from the callback, once the state matches the one this request sent.
    func code(from callback: URL) throws(CallbackError) -> String {
        guard callback.scheme == AppConfig.callbackScheme, callback.host() == "link",
            let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems
        else { throw .wrongURL }
        let value = { (name: String) in items.first { $0.name == name }?.value }
        guard value("state") == state else { throw .stateMismatch }
        guard let code = value("code"), !code.isEmpty else { throw .missingCode }
        return code
    }
}

func randomToken(byteCount: Int = 32) -> String {
    var bytes = [UInt8](repeating: 0, count: byteCount)
    let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
    precondition(status == errSecSuccess, "No secure random bytes")
    return base64URL(Data(bytes))
}

func base64URL(_ data: Data) -> String {
    data.base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}
