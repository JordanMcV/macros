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
