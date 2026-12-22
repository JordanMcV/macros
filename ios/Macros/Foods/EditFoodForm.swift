import Foundation

// The food editor's form. The values shown are what the user typed them per: 100 g (or ml), or one of
// the servings. They stay as they are when that serving's size changes; the values per 100 follow.
struct EditFoodForm {
    enum Per: Hashable {
        case hundred
        case serving(String)
    }

    struct ServingDraft: Equatable, Identifiable {
        let id: String
        // The serving as loaded, or nil for one added here.
        var saved: Serving?
        var label: String
        var size: String
        var unit: String

        init(saved: Serving) {
            id = saved.servingId
            self.saved = saved
            label = saved.label
            size = EditFoodForm.text(saved.grams ?? saved.ml ?? 0)
            unit = saved.grams == nil ? "ml" : "g"
        }

        init(newWith basis: Basis) {
            id = UUID().uuidString
            label = ""
            size = ""
            unit = basis == .mass ? "g" : "ml"
        }

        // The size, exact while its text is unchanged, or nil when it cannot be saved.
        var amount: Double? {
            if let saved, size == ServingDraft(saved: saved).size { return saved.grams ?? saved.ml }
            guard let value = EditFoodForm.number(size), value > 0, value <= CreateFoodForm.nutrientLimit else { return nil }
            return value
        }

        var input: EditServingInput? {
            let label = label.trimmingCharacters(in: .whitespaces)
            guard !label.isEmpty, let amount else { return nil }
            if let saved, amount == saved.grams ?? saved.ml {
                return EditServingInput(servingId: saved.servingId, label: label, grams: saved.grams, ml: saved.ml)
            }
            return EditServingInput(
                servingId: saved?.servingId, label: label, grams: unit == "g" ? amount : nil, ml: unit == "ml" ? amount : nil)
        }
    }

    static let servingLimit = 20

    let base: CustomFoodDetail
    var name: String
    var brand: String
    var barcode: String
    var servings: [ServingDraft]
    private(set) var per = Per.hundred
    private(set) var texts: [NutrientKey: String] = [:]
    // The values behind the texts, exact until the user types over them. A text that is not a number
    // has no value.
    private var values = Nutrients()
    // The last valid size of the serving in `per`.
    private var perSize = 100.0

    init(_ detail: CustomFoodDetail) {
        base = detail
        name = detail.food.name
        brand = detail.food.brand ?? ""
        barcode = detail.food.barcode ?? ""
        servings = detail.food.servings.map(ServingDraft.init(saved:))
        show(detail.per100)
        if detail.valuesPer == .serving, let first = perServings.first { choose(.serving(first.id)) }
    }

    // MARK: Values per

    private var basisUnit: String { base.food.basis == .mass ? "g" : "ml" }

    // The servings that values can be per: named, with a size in the food's own unit.
    var perServings: [ServingDraft] { servings.filter { $0.unit == basisUnit && $0.input != nil } }

    func label(_ per: Per) -> String {
        guard case .serving(let id) = per else { return "100 \(basisUnit)" }
        let label = servings.first { $0.id == id }?.label.trimmingCharacters(in: .whitespaces) ?? ""
        return label.isEmpty ? "Serving" : label
    }

    // Shows the same food per another amount.
    mutating func choose(_ next: Per) {
        guard next != per else { return }
        let per100 = values.scaled(by: 100 / perSize)
        if case .serving(let id) = next {
            guard let size = servings.first(where: { $0.id == id })?.amount else { return }
            perSize = size
        } else {
            perSize = 100
        }
        per = next
        show(per100.scaled(by: perSize / 100))
    }

    private mutating func show(_ nutrients: Nutrients) {
        values = nutrients
        texts = [:]
        for field in CreateFoodForm.fields { texts[field.key] = nutrients[field.key].map(Self.text) }
    }

    mutating func type(_ text: String, for key: NutrientKey) {
        guard text != texts[key] ?? "" else { return }
        texts[key] = text
        values[key] = Self.number(text)
    }

    // MARK: Servings

    mutating func resize(_ id: String, to text: String) {
        guard let index = servings.firstIndex(where: { $0.id == id }) else { return }
        servings[index].size = text
        if per == .serving(id), let amount = servings[index].amount { perSize = amount }
    }

    mutating func addServing() -> String {
        let serving = ServingDraft(newWith: base.food.basis)
        servings.append(serving)
        return serving.id
    }

    mutating func removeServing(_ id: String) {
        if per == .serving(id) { choose(.hundred) }
        servings.removeAll { $0.id == id }
    }

    // MARK: Saving

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var trimmedBrand: String { brand.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var per100: Nutrients { values.scaled(by: 100 / perSize) }

    private var badNumber: Bool {
        CreateFoodForm.fields.contains { field in
            let text = (texts[field.key] ?? "").trimmingCharacters(in: .whitespaces)
            guard !text.isEmpty else { return false }
            guard let value = values[field.key], let stored = per100[field.key] else { return true }
            return value < 0 || stored > (field.key == .energyKcal ? CreateFoodForm.energyLimit : CreateFoodForm.nutrientLimit)
        }
    }

    // Changing what the values are per and back leaves binary noise, which is not a change.
    private var nutrientsChanged: Bool {
        CreateFoodForm.fields.contains { field in
            switch (per100[field.key], base.per100[field.key]) {
            case (nil, nil): false
            case (let now?, let then?): abs(now - then) > 1e-9 * max(1, abs(then))
            default: true
            }
        }
    }

    var dirty: Bool {
        trimmedName != base.food.name || trimmedBrand != base.food.brand ?? "" || barcode != base.food.barcode ?? ""
            || servings != base.food.servings.map(ServingDraft.init(saved:)) || nutrientsChanged || badNumber
    }

    // Why Save is off, or nil when the form can be sent.
    var problem: String? {
        if trimmedName.isEmpty || (texts[.energyKcal] ?? "").trimmingCharacters(in: .whitespaces).isEmpty {
            return "Name and energy are required."
        }
        if badNumber { return "Enter each value as a number, up to 2,000 per 100 \(basisUnit), or to 10,000 for energy." }
        if servings.contains(where: { $0.input == nil }) {
            return "Each serving needs a name, and a size above 0 and up to 2,000."
        }
        if !barcode.isEmpty && !(8...14).contains(barcode.count) { return "A barcode has 8 to 14 digits." }
        return nil
    }

    func request() -> EditFoodRequest {
        var nutrients: Nutrients?
        if nutrientsChanged {
            nutrients = Nutrients()
            for field in CreateFoodForm.fields { nutrients?[field.key] = per100[field.key] }
        }
        return EditFoodRequest(
            name: trimmedName, brand: trimmedBrand.isEmpty ? nil : trimmedBrand, barcode: barcode.isEmpty ? nil : barcode,
            servings: servings.compactMap(\.input), nutrients: nutrients,
            valuesPer: nutrients == nil ? nil : per == .hundred ? .hundred : .serving)
    }

    // MARK: Text

    private static func number(_ text: String) -> Double? { CreateFoodForm.number(text) }
    private static func text(_ value: Double) -> String { CreateFoodForm.text(value) }
}
