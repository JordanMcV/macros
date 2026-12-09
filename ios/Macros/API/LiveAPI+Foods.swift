import Foundation

extension LiveAPI {
    func createFood(_ body: CreateFoodRequest) async throws -> CreateFoodResult {
        try await call("POST", "/api/foods", body: body)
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
