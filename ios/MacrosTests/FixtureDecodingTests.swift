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
        "food-pairings": { try JSON.decoder.decode(FoodPairings.self, from: $0) },
        "food-detail": { try JSON.decoder.decode(CustomFoodDetail.self, from: $0) },
        "food-patch": { try JSON.decoder.decode(CustomFoodDetail.self, from: $0) },
        "food-delete": { try JSON.decoder.decode(DeleteFoodResult.self, from: $0) },
        "foods-mine": { try JSON.decoder.decode(FoodSearchResult.self, from: $0) },
        "saved-meals": { try JSON.decoder.decode(SavedMealList.self, from: $0) },
        "saved-meal": { try JSON.decoder.decode(SavedMeal.self, from: $0) },
        "app-token": { try JSON.decoder.decode(TokenResponse.self, from: $0) },
        "app-me": { try JSON.decoder.decode(AppMe.self, from: $0) },
        "changes": { try JSON.decoder.decode(DiaryChanges.self, from: $0) },
        "error-forbidden-for-app-token": { try JSON.decoder.decode(APIErrorBody.self, from: $0) },
        "error-invalid-code": { try JSON.decoder.decode(APIErrorBody.self, from: $0) },
        "error-unauthenticated": { try JSON.decoder.decode(APIErrorBody.self, from: $0) },
        "error-version-conflict": { try JSON.decoder.decode(APIErrorBody.self, from: $0) },
        "reports-7": { try JSON.decoder.decode(Report.self, from: $0) },
        "reports-30": { try JSON.decoder.decode(Report.self, from: $0) },
        "reports-90": { try JSON.decoder.decode(Report.self, from: $0) },
        "goals": { try JSON.decoder.decode(Goals.self, from: $0) },
        "goal-impact": { try JSON.decoder.decode(GoalImpact.self, from: $0) },
        "goal-set": { try JSON.decoder.decode(Goals.self, from: $0) },
        "food-create": { try JSON.decoder.decode(CreateFoodResult.self, from: $0) },
        "saved-meal-create": { try JSON.decoder.decode(CreateSavedMealResult.self, from: $0) },
        "saved-meal-patch": { try JSON.decoder.decode(SavedMeal.self, from: $0) },
        "saved-meal-delete": { try JSON.decoder.decode(DeleteSavedMealResult.self, from: $0) },
        "supplement-save": { try JSON.decoder.decode(SupplementResult.self, from: $0) },
        "supplement-day": { try JSON.decoder.decode(SupplementDay.self, from: $0) },
        "supplement-doses": { try JSON.decoder.decode(SupplementDoses.self, from: $0) },
        "error-saved-meal-version-conflict": { try JSON.decoder.decode(APIErrorBody.self, from: $0) },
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
        #expect(day.date == "2026-11-02")
        let firstServing = try #require(day.meals.breakfast.entries.first)
        guard case .serving(_, let count) = firstServing.quantity else { Issue.record("Expected a serving"); return }
        #expect(count == 2)
        #expect(day.meals.dinner.entries.first?.quantity == .grams(80))
        #expect(day.meals.dinner.entries.last?.quantity == .millilitres(250))
        #expect(day.meals.snacks.entries.first?.quantity == nil)
        #expect(day.totals.nutrients.energyKcal == .complete(686))
        #expect(day.totals.nutrients.fatG == .atLeast(10.4, unknownEntries: 1))
        #expect(day.meals.snacks.totals.nutrients.fatG == .unknown(unknownEntries: 1))
        #expect(day.remaining?.energyKcal?.remaining == 1664)
        #expect(day.remaining?.energyKcal?.exercise == 350)
        #expect(day.goal?.fatG == 70)
        #expect(day.activity?.steps == 8421)
        #expect(day.exerciseKcal == nil)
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
        #expect(foods[0].per100.energyKcal == 238)
        #expect(foods[0].servings[0].grams == 40)
        #expect(foods[0].source == .off)
        #expect(foods[1].source == .custom)
    }

    @Test func writeResultsCarryTheOperation() throws {
        let logged = try Fixture.decode(DiaryWriteResult.self, "log-foods")
        #expect(logged.items.first?.revisionChanged == false)
        #expect(logged.days.first?.date == "2026-11-02")
        let undo = try Fixture.decode(DiaryWriteResult.self, "undo")
        #expect(undo.undoneOperationId != nil)
        #expect(undo.items.first?.revisionChanged == nil)
    }

    @Test func versionConflictCarriesTheCurrentVersion() throws {
        let error = LiveAPI.mapError(status: 409, data: try Fixture.data("error-version-conflict"))
        #expect(error == .server(status: 409, code: "version_conflict", currentVersion: 2))
    }

    @Test func rateLimitCarriesRetryAfter() {
        let body = Data(#"{"error":"rate_limited"}"#.utf8)
        #expect(LiveAPI.mapError(status: 429, data: body, retryAfter: "12") == .rateLimited(retryAfter: 12))
        #expect(LiveAPI.mapError(status: 429, data: body) == .rateLimited(retryAfter: 60))
    }

    @Test func unauthenticatedFixtureMapsToSignOut() throws {
        #expect(LiveAPI.mapError(status: 401, data: try Fixture.data("error-unauthenticated")) == .unauthenticated)
    }
}
