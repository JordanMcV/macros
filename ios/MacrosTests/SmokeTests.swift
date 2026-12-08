import Testing
@testable import Macros

struct SmokeTests {
    @Test func serverURLIsTheTailnetHost() {
        #expect(AppConfig.serverURL.host() == "macros.example.ts.net")
    }
}
