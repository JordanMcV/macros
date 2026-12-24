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

    private func quickAdd(version: Int = 1, kcal: Double = 690, protein: Double? = 28) -> Entry {
        var entry = makeEntry("q", version: version, kcal: kcal, protein: protein)
        entry.quantity = nil
        return entry
    }

    @Test func aPortionScalesTheKnownValuesOfAQuickAdd() {
        var draft = EntryDraft(quickAdd())
        #expect(draft.unchanged)

        draft.quick?.choosePortion(0.5)

        #expect(draft.quick?.text(.energyKcal) == "345")
        #expect(draft.quick?.text(.fatG) == "")
        #expect(draft.request.quickAdd == QuickAddChange(nutrients: [.energyKcal: 345, .proteinG: 14]))
        #expect(draft.request.quantity == nil)

        draft.quick?.choosePortion(1)
        #expect(draft.unchanged)
    }

    @Test func aTypedValueIsSavedAsTypedAndFollowsALaterPortion() {
        var draft = EntryDraft(quickAdd())
        draft.quick?.choosePortion(1.0 / 3)
        draft.quick?.type("20", for: .proteinG)
        #expect(draft.request.quickAdd?.nutrients[.proteinG] == 20)

        draft.quick?.choosePortion(1)
        #expect(draft.quick?.text(.proteinG) == "60")
    }

    @Test func aHalfTypedPortionKeepsTheValuesAndStopsTheSave() {
        var draft = EntryDraft(quickAdd())
        draft.quick?.typePortion("0.5")
        draft.quick?.typePortion("0.")
        #expect(draft.quick?.text(.energyKcal) == "345")
        #expect(draft.invalid)
        draft.quick?.typePortion("0,25")
        #expect(draft.quick?.text(.proteinG) == "7")
        #expect(!draft.invalid)
    }

    @Test func aQuickAddNeedsANameEnergyAndNumbers() {
        var draft = EntryDraft(quickAdd())
        draft.quick?.type("", for: .proteinG)
        #expect(draft.request.quickAdd == QuickAddChange(nutrients: [.proteinG: nil]))
        #expect(!draft.invalid)
        draft.quick?.type("x", for: .fatG)
        draft.quick?.choosePortion(0.5)
        #expect(draft.invalid)
        draft.quick?.type("5", for: .fatG)
        #expect(!draft.invalid)
        draft.quick?.type("", for: .energyKcal)
        #expect(draft.invalid)
        draft.quick?.type("10001", for: .energyKcal)
        #expect(draft.invalid)
        draft.quick?.type("100", for: .energyKcal)
        draft.quick?.label = "  "
        #expect(draft.invalid)
    }

    // The answer to a save can be lost after the server applied it.
    @Test func aConflictDoesNotApplyThePortionTwice() {
        var draft = EntryDraft(quickAdd())
        draft.quick?.choosePortion(0.5)

        draft.rebase(on: quickAdd(version: 2, kcal: 345, protein: 14))

        #expect(draft.quick?.text(.energyKcal) == "345")
        #expect(draft.unchanged)
    }

    @Test func aConflictKeepsTheChangedValuesOfAQuickAdd() {
        var draft = EntryDraft(quickAdd())
        draft.quick?.type("30", for: .proteinG)

        draft.rebase(on: quickAdd(version: 2, kcal: 500))

        #expect(draft.request.version == 2)
        #expect(draft.quick?.text(.energyKcal) == "500")
        #expect(draft.request.quickAdd == QuickAddChange(nutrients: [.proteinG: 30]))
    }
}
