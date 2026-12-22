import Foundation

extension LiveAPI {
    func createFood(_ body: CreateFoodRequest) async throws -> CreateFoodResult {
        try await call("POST", "/api/foods", body: body)
    }

    func customFood(_ id: String) async throws -> CustomFoodDetail {
        try await call("GET", "/api/foods/\(id)", body: Optional<EditFoodRequest>.none)
    }

    // Neither is sent again after a lost answer: a resized serving has a new id by then, and a
    // deleted food is gone, so a repeat would report a failure for a change that was saved.
    func editFood(_ id: String, _ body: EditFoodRequest) async throws -> CustomFoodDetail {
        try await call("PATCH", "/api/foods/\(id)", body: body, retries: false)
    }

    func deleteFood(_ id: String) async throws -> DeleteFoodResult {
        try await call("DELETE", "/api/foods/\(id)", body: [String: String](), retries: false)
    }

    func savedMeal(_ id: String) async throws -> SavedMealDetail {
        try await call("GET", "/api/saved-meals/\(id)", body: Optional<DeleteSavedMealRequest>.none)
    }

    func createSavedMeal(items body: CreateSavedMealFromItemsRequest) async throws -> CreateSavedMealResult {
        try await call("POST", "/api/saved-meals", body: body)
    }

    // PATCH and DELETE carry the version, not an idempotency key, so a retry after a lost answer
    // gets version_conflict instead of applying twice.
    func editSavedMeal(_ id: String, _ body: EditSavedMealRequest) async throws -> SavedMeal {
        try await call("PATCH", "/api/saved-meals/\(id)", body: body, retries: false)
    }

    func deleteSavedMeal(_ id: String, _ body: DeleteSavedMealRequest) async throws -> DeleteSavedMealResult {
        try await call("DELETE", "/api/saved-meals/\(id)", body: body, retries: false)
    }
}
