import SwiftUI

// "Protein porridge · Homemade · 100 g   142 kcal": a food of the user's own, by its values per 100.
struct MyFoodRow: View {
    let food: Food
    var chevron = true

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(food.name).lineLimit(2)
                Text([food.brand, food.basis == .mass ? "100 g" : "100 ml"].compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if let energy = food.per100.energyKcal {
                ValueUnit(value: Format.kcal(energy), unit: "kcal")
            }
            if chevron {
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
        }
        .contentShape(.rect)
    }
}

// A saved meal in the Foods tab: its item count and energy, or the items that cannot be logged.
struct ManagedSavedMealRow: View {
    let savedMeal: SavedMeal

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(savedMeal.name).lineLimit(2)
                let unavailable = savedMeal.totals.unavailableItems
                Text(
                    "\(SavedMealText.items(savedMeal.items.count))\(unavailable > 0 ? " · " : "")\(Text(unavailable > 0 ? "\(SavedMealText.items(unavailable)) unavailable" : "").foregroundStyle(Color.destructive))"
                )
                .font(.footnote)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            SavedMealText.energy(savedMeal.totals)
        }
    }
}
