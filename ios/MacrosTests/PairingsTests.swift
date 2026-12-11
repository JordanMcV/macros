import Foundation
import Testing
@testable import Macros

struct PairingsTests {
    static let bread = SampleData.foods[0]
    static let milk = SampleData.foods.first { $0.basis == .volume } ?? SampleData.foods[1]

    static var pairings: FoodPairings {
        FoodPairings(
            slots: 8,
            foods: [
                PairedFood(food: milk, lastQuantity: .millilitres(200), timesPaired: 6),
                PairedFood(
                    food: bread, lastQuantity: .serving(id: bread.servings[0].servingId, count: 2), timesPaired: 3),
            ])
    }

    @Test func ticksUseTheUsualAmountAndLogInListOrder() {
        var choice = PairingChoice(pairings: Self.pairings)
        #expect(choice.items.isEmpty)
        choice.toggle(Self.pairings.foods[1])
        choice.toggle(Self.pairings.foods[0])
        #expect(choice.items.map(\.foodId) == [Self.milk.foodId, Self.bread.foodId])
        #expect(choice.items.map(\.quantity) == [.millilitres(200), .serving(id: Self.bread.servings[0].servingId, count: 2)])
        choice.toggle(Self.pairings.foods[0])
        #expect(choice.items.map(\.foodId) == [Self.bread.foodId])
    }

    @Test func aChangedAmountReplacesTheUsualOne() throws {
        var choice = PairingChoice(pairings: Self.pairings)
        choice.ticked[Self.milk.foodId] = .millilitres(300)
        #expect(choice.items.first?.quantity == .millilitres(300))
        let expected = try FoodMath.preview(food: Self.milk, quantity: .millilitres(300)).get().energyKcal
        #expect(choice.tickedEnergy == expected)
    }

    @Test func describesTheAmount() {
        let serving = Self.bread.servings[0]
        #expect(PairingChoice.amountText(.serving(id: serving.servingId, count: 1), food: Self.bread) == Format.serving(serving))
        #expect(PairingChoice.amountText(.serving(id: serving.servingId, count: 2), food: Self.bread) == "2 × \(Format.serving(serving))")
        #expect(PairingChoice.amountText(.grams(80), food: Self.bread) == "80 g")
    }

    @Test func decodesTheServerFixture() throws {
        let pairings = try Fixture.decode(FoodPairings.self, "food-pairings")
        #expect(pairings.slots >= 2)
        #expect(pairings.foods.allSatisfy { $0.timesPaired >= 2 })
    }
}
