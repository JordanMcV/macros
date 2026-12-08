import Foundation
import Testing
@testable import Macros

struct SignInTests {
    // RFC 7636, appendix B.
    @Test func challengeIsTheS256OfTheVerifier() {
        #expect(
            LinkRequest.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
                == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
    }

    @Test func verifierIsLongEnoughAndURLSafe() {
        let link = LinkRequest()
        #expect(link.verifier.count >= 43)
        #expect(link.verifier.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" })
    }

    @Test func linkURLCarriesTheChallengeAndState() throws {
        let link = LinkRequest(verifier: "v", state: "s1")
        let items = try #require(URLComponents(url: link.url, resolvingAgainstBaseURL: false)?.queryItems)
        #expect(link.url.path() == "/app/link")
        #expect(items.first { $0.name == "challenge" }?.value == link.challenge)
        #expect(items.first { $0.name == "state" }?.value == "s1")
    }

    @Test func callbackGivesTheCodeWhenTheStateMatches() throws {
        let link = LinkRequest(verifier: "v", state: "s1")
        #expect(try link.code(from: URL(string: "macros-app://link?code=abc&state=s1")!) == "abc")
    }

    @Test func callbackWithAnotherStateFails() {
        let link = LinkRequest(verifier: "v", state: "s1")
        #expect(throws: LinkRequest.CallbackError.stateMismatch) {
            try link.code(from: URL(string: "macros-app://link?code=abc&state=other")!)
        }
        #expect(throws: LinkRequest.CallbackError.wrongURL) {
            try link.code(from: URL(string: "https://evil.example/link?code=abc&state=s1")!)
        }
        #expect(throws: LinkRequest.CallbackError.missingCode) {
            try link.code(from: URL(string: "macros-app://link?state=s1")!)
        }
    }

    @Test func dateHelpersKeepTheCalendarDay() {
        #expect(Dates.addDays("2026-12-31", 1) == "2027-01-01")
        #expect(Dates.addDays("2026-03-01", -1) == "2026-02-28")
        #expect(Dates.weekdayName("2026-11-11") == "Wednesday")
        #expect(Dates.dayMonthText("2026-11-11") == "11 November")
        #expect(Dates.days(from: "2026-11-29", to: "2026-12-02").count == 4)
        let lateEvening = ISO8601DateFormatter().date(from: "2026-11-11T23:30:00Z")!
        #expect(Dates.isoDate(of: lateEvening, in: TimeZone(identifier: "Europe/Dublin")!) == "2026-11-11")
        #expect(Dates.isoDate(of: lateEvening, in: TimeZone(identifier: "Europe/Berlin")!) == "2026-11-12")
    }
}
