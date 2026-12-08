import Foundation
@testable import Macros

private final class BundleToken {}

enum Fixture {
    static func data(_ name: String) throws -> Data {
        let bundle = Bundle(for: BundleToken.self)
        guard let url = bundle.url(forResource: name, withExtension: "json", subdirectory: "Fixtures") else {
            throw CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: name])
        }
        return try Data(contentsOf: url)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSON.decoder.decode(type, from: data(name))
    }

    static var names: [String] {
        let bundle = Bundle(for: BundleToken.self)
        return (bundle.urls(forResourcesWithExtension: "json", subdirectory: "Fixtures") ?? [])
            .map { $0.deletingPathExtension().lastPathComponent }
            .sorted()
    }
}
