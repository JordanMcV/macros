import Foundation
import Testing
@testable import Macros

@MainActor
struct DiaryStoreTests {
    private let date = "2026-11-10"

    private func makeStore(_ api: StubAPI) -> DiaryStore {
        DiaryStore(api: api, toasts: ToastCenter()) { "2026-11-10" }
    }

    @Test func theFirstSelectedDateFollowsTheProfileZoneUnlessTheUserPickedOne() {
        var today = "2026-11-10"
        let store = DiaryStore(api: StubAPI(), toasts: ToastCenter()) { today }
        today = "2026-11-11"
        store.profileLoaded()
        #expect(store.selectedDate == "2026-11-11")

        store.selectedDate = "2026-11-01"
        today = "2026-11-12"
        store.profileLoaded()
        #expect(store.selectedDate == "2026-11-01")
    }

    @Test func theDefaultMealFollowsTheHourInTheProfileZone() throws {
        var zone = try #require(TimeZone(identifier: "Europe/Dublin"))
        let store = DiaryStore(api: StubAPI(), toasts: ToastCenter(), timeZone: { zone }) { "2026-11-10" }
        let instant = try #require(ISO8601DateFormatter().date(from: "2026-11-10T08:00:00Z"))
        #expect(store.defaultMeal(at: instant) == .breakfast)
        zone = try #require(TimeZone(identifier: "Pacific/Auckland"))
        #expect(store.defaultMeal(at: instant) == .snacks)
        zone = try #require(TimeZone(identifier: "Asia/Tokyo"))
        #expect(store.defaultMeal(at: instant) == .dinner)
    }

    @Test func aFailedNotesSaveKeepsTheTextAndTheNextSaveSendsIt() async {
        let api = StubAPI()
        await api.failSetDay(times: 2)
        let store = makeStore(api)
        await store.load(date)

        await store.saveNotes("Long run", date: date)
        #expect(store.unsavedNotes[date] == "Long run")
        #expect(store.failedNotes.contains(date))

        await store.saveNotes("Long run", date: date)
        #expect(store.failedNotes.contains(date))

        await store.saveNotes("Long run", date: date)
        #expect(store.unsavedNotes[date] == nil)
        #expect(store.days[date]?.notes == "Long run")
    }

    @Test func notesSavesForOneDateGoOneAtATimeAndTheLastTextWins() async {
        let api = StubAPI()
        let store = makeStore(api)
        await store.load(date)

        let first = Task { await store.saveNotes("A", date: date) }
        while await api.setDayBodies.isEmpty { await Task.yield() }
        await store.saveNotes("AB", date: date)
        await first.value

        let sent = await api.setDayBodies.map(\.notes)
        #expect(sent == [.set("A"), .set("AB")])
        #expect(store.days[date]?.notes == "AB")
    }
}
