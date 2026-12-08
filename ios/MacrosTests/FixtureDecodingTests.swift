import Foundation
import Testing
@testable import Macros

struct FixtureDecodingTests {
    private static let decoders: [String: @Sendable (Data) throws -> Any] = [
        "day": { try JSON.decoder.decode(Day.self, from: $0) },
        "day-empty": { try JSON.decoder.decode(Day.self, from: $0) },
        "log-foods": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "quick-add": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "update-entry": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "delete-entries": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "copy-meal": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "undo": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "log-saved-meal": { try JSON.decoder.decode(DiaryWriteResult.self, from: $0) },
        "set-day": { try JSON.decoder.decode(SetDayResult.self, from: $0) },
        "foods-search": { try JSON.decoder.decode(FoodSearchResult.self, from: $0) },
        "foods-recent": { try JSON.decoder.decode(RecentFoods.self, from: $0) },
        "foods-frequent": { try JSON.decoder.decode(RecentFoods.self, from: $0) },
        "foods-mine": { try JSON.decoder.decode(FoodSearchResult.self, from: $0) },
        "saved-meals": { try JSON.decoder.decode(SavedMealList.self, from: $0) },
        "app-token": { try JSON.decoder.decode(TokenResponse.self, from: $0) },
        "app-me": { try JSON.decoder.decode(AppMe.self, from: $0) },
        "diary-changes": { try JSON.decoder.decode(DiaryChanges.self, from: $0) },
        "error-version-conflict": { try JSON.decoder.decode(APIErrorBody.self, from: $0) },
    ]

    @Test func everyFixtureHasADecoder() {
        #expect(!Fixture.names.isEmpty)
        for name in Fixture.names {
            #expect(Self.decoders[name] != nil, "No decoder for fixture \(name).json")
        }
    }

    @Test(arguments: decoders.keys.sorted())
    func decodes(name: String) throws {
        _ = try Self.decoders[name]!(Fixture.data(name))
    }

    @Test func dayHasMealsTotalsAndActivity() throws {
        let day = try Fixture.decode(Day.self, "day")
        #expect(day.date == "2026-11-11")
        #expect(day.meals.breakfast.entries.first?.foodLabel == "Porridge oats")
        #expect(day.meals.breakfast.entries.first?.quantity == .grams(50))
        #expect(day.meals.lunch.entries.first?.quantity == .serving(id: "7c2b3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", count: 2))
        #expect(day.meals.dinner.entries.first?.quantity == nil)
        #expect(day.totals.nutrients.energyKcal == .complete(1229))
        #expect(day.totals.nutrients.proteinG == .atLeast(14.3, unknownEntries: 1))
        #expect(day.meals.dinner.totals.nutrients.fatG == .unknown(unknownEntries: 1))
        #expect(day.remaining?.energyKcal?.remaining == 1291)
        #expect(day.remaining?.fatG == nil)
        #expect(day.goal?.fatG == nil)
        #expect(day.activity?.steps == 8412)
        #expect(day.exerciseSource == .health)
    }

    @Test func dayWithoutActivityFieldsDecodes() throws {
        var object = try JSONSerialization.jsonObject(with: Fixture.data("day")) as! [String: Any]
        object.removeValue(forKey: "activity")
        object.removeValue(forKey: "exercise_source")
        let day = try JSON.decoder.decode(Day.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(day.activity == nil)
        #expect(day.exerciseSource == nil)
    }

    @Test func foodHasServingsAndPer100() throws {
        let foods = try Fixture.decode(FoodSearchResult.self, "foods-search").foods
        #expect(foods[0].per100.energyKcal == 240)
        #expect(foods[0].servings[0].grams == 40)
        #expect(foods[1].basis == .volume)
        #expect(foods[1].source == .cofid)
    }

    @Test func writeResultsCarryTheOperation() throws {
        let undo = try Fixture.decode(DiaryWriteResult.self, "undo")
        #expect(undo.undoneOperationId == "4fa0b0b6-0a5c-4fce-9e87-5b6c7d8e9fa5")
        let logged = try Fixture.decode(DiaryWriteResult.self, "log-foods")
        #expect(logged.items.first?.revisionChanged == false)
    }

    @Test func versionConflictCarriesTheCurrentVersion() throws {
        let error = LiveAPI.mapError(status: 409, data: try Fixture.data("error-version-conflict"))
        #expect(error == .server(status: 409, code: "version_conflict", currentVersion: 4))
    }
}
