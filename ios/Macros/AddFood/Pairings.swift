import SwiftUI

// The paired foods the food sheet offers, and which ones the user ticked. A long press can change a
// food's amount first; ticking uses the amount from the newest meal the two shared.
struct PairingChoice {
    var pairings: FoodPairings?
    var ticked: [String: Quantity] = [:]

    var foods: [PairedFood] { pairings?.foods ?? [] }

    func quantity(_ paired: PairedFood) -> Quantity { ticked[paired.food.foodId] ?? paired.lastQuantity }

    mutating func toggle(_ paired: PairedFood) {
        let id = paired.food.foodId
        if ticked[id] == nil { ticked[id] = paired.lastQuantity } else { ticked[id] = nil }
    }

    // The ticked foods as log items, in the order the section lists them.
    var items: [LogFoodItem] {
        foods.compactMap { paired in
            ticked[paired.food.foodId].map {
                LogFoodItem(foodId: paired.food.foodId, foodRevision: paired.food.foodRevision, quantity: $0)
            }
        }
    }

    // Unknown when a ticked food's energy is unknown at its amount.
    var tickedEnergy: Double? {
        foods.filter { ticked[$0.food.foodId] != nil }.reduce(0.0 as Double?) { total, paired in
            guard let total, case .success(let nutrients) = FoodMath.preview(food: paired.food, quantity: quantity(paired)),
                let energy = nutrients.energyKcal
            else { return nil }
            return total + energy
        }
    }

    // "1 slice (40 g)", "2 × 1 slice (40 g)", "80 g"
    static func amountText(_ quantity: Quantity, food: Food) -> String {
        switch quantity {
        case .grams(let value): return "\(Format.quantity(value)) g"
        case .millilitres(let value): return "\(Format.quantity(value)) ml"
        case .serving(let id, let count):
            let label = food.servings.first { $0.servingId == id }.map(Format.serving) ?? "serving"
            return count == 1 ? label : "\(Format.quantity(count)) × \(label)"
        }
    }
}

extension PairedFood: Identifiable {
    var id: String { food.foodId }
}

struct PairingsSection: View {
    @Binding var choice: PairingChoice
    var onChangeAmount: (PairedFood) -> Void

    var body: some View {
        if let pairings = choice.pairings, !pairings.foods.isEmpty {
            Section {
                ForEach(pairings.foods, id: \.food.foodId) { paired in
                    row(paired, slots: pairings.slots)
                }
            } header: {
                Text("Often eaten with this")
            } footer: {
                Text("Tick to add with the usual amount. Long press to change it first.")
            }
        }
    }

    private func row(_ paired: PairedFood, slots: Int) -> some View {
        let ticked = choice.ticked[paired.food.foodId] != nil
        let quantity = choice.quantity(paired)
        let energy: Double? =
            if case .success(let nutrients) = FoodMath.preview(food: paired.food, quantity: quantity) {
                nutrients.energyKcal
            } else { nil }
        return Button {
            choice.toggle(paired)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: ticked ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(ticked ? Color.accentColor : Color.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(paired.food.name).foregroundStyle(Color.primary).lineLimit(2)
                    Text("\(PairingChoice.amountText(quantity, food: paired.food)) · \(paired.timesPaired) of your last \(slots) times")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if let energy { ValueUnit(value: Format.kcal(energy), unit: "kcal") }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.selection, trigger: ticked)
        .accessibilityAddTraits(ticked ? .isSelected : [])
        .accessibilityHint("Adds it with the main food")
        .contextMenu {
            Button("Change amount", systemImage: "slider.horizontal.3") { onChangeAmount(paired) }
        }
    }
}
