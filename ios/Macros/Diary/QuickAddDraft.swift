import SwiftUI

// The edited name and values of a quick add. The portion multiplies the values once: a save stores
// the results, and the editor starts at 1 again.
struct QuickAddDraft: Equatable {
    static let keys: [NutrientKey] = [.energyKcal, .fatG, .carbohydrateG, .proteinG]

    private var base: Entry
    var label: String
    private(set) var portionText = "1"
    private(set) var portion = 1.0
    // The values at portion 1.
    private var whole: Nutrients
    // The texts typed since the portion last changed. Their values are saved exactly as typed.
    private var typed: [NutrientKey: String] = [:]

    init(_ entry: Entry) {
        base = entry
        label = entry.foodLabel
        whole = entry.nutrients
    }

    // MARK: Portion

    mutating func typePortion(_ text: String) {
        guard text != portionText else { return }
        portionText = text
        // A half-typed portion ("0.") keeps the last one.
        if let value = CreateFoodForm.number(text), value > 0 { scale(to: value) }
    }

    mutating func choosePortion(_ value: Double) {
        portionText = CreateFoodForm.text(value)
        scale(to: value)
    }

    // A text that is not a number stays, so it still stops the save.
    private mutating func scale(to value: Double) {
        portion = value
        typed = typed.filter { !Self.isBlank($0.value) && CreateFoodForm.number($0.value) == nil }
    }

    // MARK: Values

    func text(_ key: NutrientKey) -> String {
        if let text = typed[key] { return text }
        guard let value = value(key) else { return "" }
        return (key == .energyKcal ? Format.kcal(value) : Format.quantity(value)).replacingOccurrences(of: ",", with: "")
    }

    mutating func type(_ text: String, for key: NutrientKey) {
        guard text != self.text(key) else { return }
        typed[key] = text
        whole[key] = CreateFoodForm.number(text).map { $0 / portion }
    }

    private func value(_ key: NutrientKey) -> Double? {
        if let text = typed[key] { return CreateFoodForm.number(text) }
        return whole[key].map { $0 * portion }
    }

    private static func isBlank(_ text: String) -> Bool { text.allSatisfy(\.isWhitespace) }

    // MARK: Saving

    private var trimmedLabel: String { label.trimmingCharacters(in: .whitespacesAndNewlines) }

    var invalid: Bool {
        if trimmedLabel.isEmpty || value(.energyKcal) == nil || !((CreateFoodForm.number(portionText) ?? 0) > 0) { return true }
        return Self.keys.contains { key in
            guard let value = value(key) else { return !Self.isBlank(typed[key] ?? "") }
            return value < 0 || value > (key == .energyKcal ? CreateFoodForm.energyLimit : CreateFoodForm.nutrientLimit)
        }
    }

    private var changedNutrients: [NutrientKey: Double?] {
        var changed: [NutrientKey: Double?] = [:]
        for key in Self.keys {
            let now = value(key)
            if now != base.nutrients[key] { changed[key] = .some(now) }
        }
        return changed
    }

    // What to send, or nil when nothing changed.
    var change: QuickAddChange? {
        let nutrients = changedNutrients
        let label = trimmedLabel == base.foodLabel ? nil : trimmedLabel
        return label == nil && nutrients.isEmpty ? nil : QuickAddChange(label: label, nutrients: nutrients)
    }

    // The changed values stay as the user saw them, and the portion returns to 1. The latest entry may
    // hold this draft's own save, and its values must not be multiplied a second time.
    mutating func rebase(on latest: Entry) {
        let changed = changedNutrients
        let keptTexts = typed.filter { changed[$0.key] != nil }
        let keepLabel = trimmedLabel != base.foodLabel
        base = latest
        if !keepLabel { label = latest.foodLabel }
        whole = latest.nutrients
        for (key, value) in changed { whole[key] = value }
        typed = keptTexts
        portion = 1
        portionText = "1"
    }
}

struct QuickAddFields<MealPicker: View>: View {
    @Binding var draft: QuickAddDraft
    @ViewBuilder let mealPicker: MealPicker

    private static var fractions: [(text: String, name: String, value: Double)] {
        [
            ("¼", "A quarter", 0.25), ("⅓", "A third", 1.0 / 3), ("½", "Half", 0.5), ("¾", "Three quarters", 0.75),
            ("1", "All of it", 1),
        ]
    }

    var body: some View {
        Section {
            HStack(spacing: 12) {
                Text("Name")
                TextField("Required", text: $draft.label)
                    .multilineTextAlignment(.trailing)
                    .onChange(of: draft.label) { _, value in if value.count > 100 { draft.label = String(value.prefix(100)) } }
            }
            mealPicker
        }
        Section {
            VStack(spacing: 12) {
                HStack(spacing: 8) {
                    Text("Portion")
                    Spacer()
                    TextField("1", text: Binding(get: { draft.portionText }, set: { draft.typePortion($0) }))
                        .keyboardType(.decimalPad)
                        .multilineTextAlignment(.trailing)
                        .font(.figure(.body))
                        .frame(width: 56)
                        .padding(.vertical, 6)
                        .padding(.horizontal, 8)
                        .background(Color.track, in: .rect(cornerRadius: 8))
                        .accessibilityLabel("Portion")
                    Text("×").foregroundStyle(.secondary).accessibilityHidden(true)
                }
                HStack(spacing: 8) {
                    ForEach(Self.fractions, id: \.value) { fraction in
                        let on = draft.portion == fraction.value
                        Button { draft.choosePortion(fraction.value) } label: {
                            Text(fraction.text)
                                .fontWeight(on ? .semibold : .regular)
                                .foregroundStyle(on ? Color.white : Color.primary)
                                .frame(maxWidth: .infinity, minHeight: 44)
                                .background(on ? Color.tintFill : Color.track, in: .capsule)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(fraction.name)
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                }
            }
        }
        Section {
            ForEach(QuickAddDraft.keys, id: \.self) { key in
                HStack(spacing: 8) {
                    Text(Self.name(key))
                    Spacer()
                    NumberField(
                        label: Self.name(key), unit: Format.unit(key), prompt: "–",
                        text: Binding(get: { draft.text(key) }, set: { draft.type($0, for: key) }))
                }
            }
        }
    }

    private static func name(_ key: NutrientKey) -> String {
        switch key {
        case .fatG: "Fat"
        case .carbohydrateG: "Carbs"
        case .proteinG: "Protein"
        default: "Energy"
        }
    }
}
