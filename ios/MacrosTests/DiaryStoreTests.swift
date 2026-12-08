import Testing
@testable import Macros

@MainActor
struct DiaryStoreTests {
    private let date = "2026-11-10"

    private func makeStore(_ api: StubAPI) -> DiaryStore {
        DiaryStore(api: api, toasts: ToastCenter()) { "2026-11-10" }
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

        async let first: Void = store.saveNotes("A", date: date)
        async let second: Void = store.saveNotes("AB", date: date)
        _ = await (first, second)
        while store.unsavedNotes[date] != nil { await Task.yield() }

        let sent = await api.setDayBodies.map(\.notes)
        #expect(sent.last == .set("AB"))
        #expect(store.days[date]?.notes == "AB")
    }
}
