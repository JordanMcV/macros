import Testing
@testable import Macros

struct SmokeTests {
    @Test func serverURLIsAnHTTPSOriginFromTheBuildSettings() {
        #expect(AppConfig.serverURL.scheme == "https")
        #expect(AppConfig.serverURL.host()?.isEmpty == false)
        #expect(AppConfig.serverURL.path().isEmpty)
    }
}
