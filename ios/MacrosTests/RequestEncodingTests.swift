import Foundation
import Testing
@testable import Macros

struct RequestEncodingTests {
    private func object(_ value: some Encodable) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: JSON.encoder.encode(value)) as! [String: Any]
    }

    @Test func logFoodsPutsTheQuantityBesideTheFood() throws {
        let body = LogFoodsRequest(
            idempotencyKey: "key-12345", date: "2026-11-11", meal: .lunch,
            items: [LogFoodItem(foodId: "f", foodRevision: "r", quantity: .serving(id: "s", count: 2))])
        let json = try object(body)
        #expect(json["idempotency_key"] as? String == "key-12345")
        let item = (json["items"] as! [[String: Any]])[0]
        #expect(item["food_id"] as? String == "f")
        #expect(item["food_revision"] as? String == "r")
        #expect(item["serving_id"] as? String == "s")
        #expect(item["count"] as? Double == 2)
        #expect(item["grams"] == nil)
    }

    @Test func quickAddLeavesOutEmptyMacros() throws {
        let json = try object(QuickAddRequest(date: "2026-11-11", meal: .dinner, label: "Curry", energyKcal: 850))
        #expect(json["energy_kcal"] as? Double == 850)
        #expect(json.keys.contains("protein_g") == false)
    }

    @Test func aQuickAddEditSendsOnlyTheChangesAndNullForAClearedMacro() throws {
        let change = QuickAddChange(nutrients: [.energyKcal: 345, .proteinG: nil])
        let json = try object(UpdateEntryRequest(entryId: "e", version: 1, quickAdd: change))
        let sent = json["quick_add"] as! [String: Any]
        #expect(Set(sent.keys) == ["energy_kcal", "protein_g"])
        #expect(sent["energy_kcal"] as? Double == 345)
        #expect(sent["protein_g"] is NSNull)
        #expect(json.keys.contains("quantity") == false)
    }

    @Test func setDaySendsNullToClearNotes() throws {
        let cleared = try object(SetDayRequest(date: "2026-11-11", notes: .clear))
        #expect(cleared["notes"] is NSNull)
        #expect(cleared.keys.contains("water_ml") == false)
        let water = try object(SetDayRequest(date: "2026-11-11", waterMl: 1000))
        #expect(water["water_ml"] as? Double == 1000)
        #expect(water.keys.contains("notes") == false)
        #expect(water.keys.contains("exercise_kcal") == false)
    }

    @Test func setDaySendsNullToClearExercise() throws {
        let cleared = try object(SetDayRequest(date: "2026-11-11", exerciseKcal: .clear))
        #expect(cleared["exercise_kcal"] is NSNull)
        let zero = try object(SetDayRequest(date: "2026-11-11", exerciseKcal: .set(0)))
        #expect(zero["exercise_kcal"] as? Double == 0)
    }

    @Test func revokeSendsAnEmptyJSONObject() throws {
        let request = try LiveAPI.makeRequest(
            baseURL: AppConfig.serverURL, method: "POST", path: "/api/app/token/revoke",
            body: [String: String](), token: "t")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(request.httpBody == Data("{}".utf8))
        #expect(request.httpShouldHandleCookies == false)
        #expect(LiveAPI.cookielessSession.configuration.httpCookieStorage == nil)
    }

    @Test func healthDaySendsEveryValueOrNull() throws {
        let json = try object(HealthDayRequest(activeKcal: 320, basalKcal: nil, steps: 8412, weightKg: nil))
        #expect(json["active_kcal"] as? Double == 320)
        #expect(json["basal_kcal"] is NSNull)
        #expect(json["weight_kg"] is NSNull)
    }

    @Test func newKeysAreUniqueAndLongEnough() {
        let first = newIdempotencyKey()
        #expect(first.count >= 8)
        #expect(first != newIdempotencyKey())
    }

    @Test func requestsCarryTheBearerTokenAndNoCookies() throws {
        let request = try LiveAPI.makeRequest(
            baseURL: AppConfig.serverURL, method: "GET", path: "/api/diary/days/2026-11-11",
            body: Optional<UndoRequest>.none, token: "abc")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer abc")
        #expect(request.httpShouldHandleCookies == false)
        #expect(request.url?.absoluteString == "\(AppConfig.serverURL.absoluteString)/api/diary/days/2026-11-11")
    }
}
