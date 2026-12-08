import Testing
@testable import Macros

struct EntryDraftTests {
    private func entry(version: Int, grams: Double, meal: Meal = .lunch) -> Entry {
        var entry = makeEntry("a", version: version, meal: meal)
        entry.quantity = .grams(grams)
        return entry
    }

    @Test func aConflictMovesTheDraftOntoTheLatestVersionAndKeepsTheUsersChanges() {
        var draft = EntryDraft(entry(version: 1, grams: 100))
        draft.amount = "200"

        draft.rebase(on: entry(version: 2, grams: 150, meal: .dinner))

        #expect(draft.request.version == 2)
        #expect(draft.request.quantity == .grams(200))
        #expect(draft.meal == .dinner)
        #expect(draft.request.meal == nil)
    }

    @Test func anUntouchedAmountFollowsTheLatestVersion() {
        var draft = EntryDraft(entry(version: 1, grams: 100))
        draft.meal = .snacks

        draft.rebase(on: entry(version: 2, grams: 150))

        #expect(draft.amount == "150")
        #expect(draft.request.quantity == nil)
        #expect(draft.request.meal == .snacks)
    }
}
