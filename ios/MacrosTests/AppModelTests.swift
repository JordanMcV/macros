import Foundation
import Testing
@testable import Macros

@MainActor
struct AppModelTests {
    private func makeDefaults() -> UserDefaults {
        UserDefaults(suiteName: "test-\(UUID().uuidString)")!
    }

    @Test func aStoredProfileZoneWinsOverThePhoneZone() {
        let defaults = makeDefaults()
        defaults.set("Pacific/Kiritimati", forKey: "profile.timeZone")
        let app = AppModel(api: StubAPI(), defaults: defaults)
        #expect(app.timeZone.identifier == "Pacific/Kiritimati")
    }

    @Test func aColdBackgroundLaunchReadsTheProfileZoneFirst() async {
        let defaults = makeDefaults()
        let app = AppModel(api: StubAPI(), defaults: defaults)
        #expect(app.storedTimeZone == nil)

        #expect(await app.ensureTimeZone())

        #expect(app.timeZone.identifier == "Pacific/Auckland")
        #expect(defaults.string(forKey: "profile.timeZone") == "Pacific/Auckland")
    }

    @Test func aSignOutThatCannotReachTheServerKeepsTheTokenToRevokeLater() async {
        let tokens = TokenStore(service: "test-\(UUID().uuidString)")
        tokens.save("old-token")
        let revoked = Revocations(failing: true)
        let app = AppModel(api: StubAPI(), tokenStore: tokens, defaults: makeDefaults(), revoke: { try await revoked.revoke($0) })

        await app.signOut()

        #expect(tokens.load() == nil)
        #expect(app.pendingRevocation.load() == "old-token")
        #expect(app.signOutNotice != nil)

        await revoked.setFailing(false)
        await app.start()

        #expect(await revoked.tokens == ["old-token", "old-token"])
        #expect(app.pendingRevocation.load() == nil)
        #expect(app.signOutNotice == nil)
        app.pendingRevocation.delete()
    }

    @Test func aDayReadRefreshesTheStoredZone() async {
        let defaults = makeDefaults()
        defaults.set("Europe/London", forKey: "profile.timeZone")
        let api = StubAPI()
        await api.setDay("2026-11-10", entries: [], timeZone: "Asia/Tokyo")
        let app = AppModel(api: api, defaults: defaults)

        await app.diary.load("2026-11-10")

        #expect(app.timeZone.identifier == "Asia/Tokyo")
    }
}

actor Revocations {
    private(set) var tokens: [String] = []
    private var failing: Bool

    init(failing: Bool) { self.failing = failing }

    func setFailing(_ value: Bool) { failing = value }

    func revoke(_ token: String) throws {
        tokens.append(token)
        if failing { throw APIError.offline }
    }
}
