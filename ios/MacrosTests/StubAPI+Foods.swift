import Foundation
@testable import Macros

extension StubAPI {
    func createFood(_ body: CreateFoodRequest) async throws -> CreateFoodResult { fatalError() }
    func customFood(_ id: String) async throws -> CustomFoodDetail { fatalError() }
    func editFood(_ id: String, _ body: EditFoodRequest) async throws -> CustomFoodDetail { fatalError() }
    func deleteFood(_ id: String) async throws -> DeleteFoodResult { fatalError() }
    func savedMeal(_ id: String) async throws -> SavedMealDetail { fatalError() }
    func createSavedMeal(items body: CreateSavedMealFromItemsRequest) async throws -> CreateSavedMealResult { fatalError() }
    func editSavedMeal(_ id: String, _ body: EditSavedMealRequest) async throws -> SavedMeal { fatalError() }
    func deleteSavedMeal(_ id: String, _ body: DeleteSavedMealRequest) async throws -> DeleteSavedMealResult { fatalError() }
}

extension StubAPI {
    func assistantTurn(_ body: AssistantTurnRequest) async throws -> AssistantTurn { fatalError() }
    func confirmProposal(_ id: String, _ body: ProposalConfirmRequest) async throws -> ProposalConfirmResult {
        fatalError()
    }
    func readLabel(_ photo: Data) async throws -> LabelReading? { fatalError() }
}
