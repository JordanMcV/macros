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
        let saved: Serving?
        var label: String
        var size: String
        let unit: String

        // A serving with both sizes shows the one in the food's own unit.
        init(saved: Serving, basis: Basis) {
            id = saved.servingId
            self.saved = saved
            label = saved.label
            unit = saved.ml == nil || (basis == .mass && saved.grams != nil) ? "g" : "ml"
            size = EditFoodForm.text((unit == "g" ? saved.grams : saved.ml) ?? 0)
        }

        init(newWith basis: Basis) {
            id = UUID().uuidString
            saved = nil
            label = ""
            size = ""
            unit = basis == .mass ? "g" : "ml"
        }

        private var savedAmount: Double? { unit == "g" ? saved?.grams : saved?.ml }

        // The size, exact while its text is unchanged, or nil when it cannot be saved.
        var amount: Double? {
            if let savedAmount, size == EditFoodForm.text(savedAmount) { return savedAmount }
            guard let value = EditFoodForm.number(size), value > 0, value <= CreateFoodForm.nutrientLimit else { return nil }
            return value
        }

        var input: EditServingInput? {
            let label = label.trimmingCharacters(in: .whitespaces)
            guard !label.isEmpty, let amount else { return nil }
            // The other size, if the serving has one, changes in step, so the food keeps its density.
            let ratio = savedAmount.map { amount / $0 } ?? 1
            let limit = CreateFoodForm.nutrientLimit
            // Scaling can pass the limit by binary noise alone.
            let scaled = { (size: Double) in abs(size * ratio - limit) < 1e-6 ? limit : size * ratio }
            let grams = unit == "g" ? amount : saved?.grams.map(scaled)
            let ml = unit == "ml" ? amount : saved?.ml.map(scaled)
            guard max(grams ?? 0, ml ?? 0) <= limit else { return nil }
            return EditServingInput(servingId: saved?.servingId, label: label, grams: grams, ml: ml)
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
    // The size the values were last typed or shown for. It stands in while the serving's size is not a
    // number, and when the serving is removed, so a half-typed size cannot scale the values.
    private var settledSize = 100.0

    init(_ detail: CustomFoodDetail) {
        base = detail
        name = detail.food.name
        brand = detail.food.brand ?? ""
        barcode = detail.food.barcode ?? ""
        servings = detail.food.servings.map { ServingDraft(saved: $0, basis: detail.food.basis) }
        show(detail.per100)
        if let id = detail.valuesPerServingId, perServings.contains(where: { $0.id == id }) { choose(.serving(id)) }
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
        let per100 = per100
        per = next
        settledSize = size(of: next) ?? 100
        show(per100.scaled(by: settledSize / 100))
    }

    private func size(of per: Per) -> Double? {
        guard case .serving(let id) = per else { return 100 }
        return servings.first { $0.id == id }?.amount
    }

    // A text that is not a number stays, so it still stops the save.
    private mutating func show(_ nutrients: Nutrients) {
        let bad = texts.filter { !Self.isBlank($0.value) && values[$0.key] == nil }
        values = nutrients
        texts = bad
        for field in CreateFoodForm.fields {
            if let value = nutrients[field.key] { texts[field.key] = Self.text(value) }
        }
    }

    mutating func type(_ text: String, for key: NutrientKey) {
        guard text != texts[key] ?? "" else { return }
        texts[key] = text
        values[key] = Self.number(text)
        if let size = size(of: per) { settledSize = size }
    }

    // MARK: Servings

    mutating func rename(_ id: String, to label: String) {
        guard let index = servings.firstIndex(where: { $0.id == id }) else { return }
        servings[index].label = label
    }

    mutating func resize(_ id: String, to text: String) {
        guard let index = servings.firstIndex(where: { $0.id == id }) else { return }
        servings[index].size = text
    }

    mutating func addServing() -> String {
        let serving = ServingDraft(newWith: base.food.basis)
        servings.append(serving)
        return serving.id
    }

    mutating func removeServing(_ id: String) {
        servings.removeAll { $0.id == id }
        if per == .serving(id) { choose(.hundred) }
    }

    // MARK: Saving

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var trimmedBrand: String { brand.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var per100: Nutrients { values.scaled(by: 100 / (size(of: per) ?? settledSize)) }

    private var badNumber: Bool {
        CreateFoodForm.fields.contains { field in
            guard !Self.isBlank(texts[field.key] ?? "") else { return false }
            guard let value = values[field.key], let stored = per100[field.key] else { return true }
            return value < 0 || stored > (field.key == .energyKcal ? CreateFoodForm.energyLimit : CreateFoodForm.nutrientLimit)
        }
    }

    // Changing what the values are per and back leaves binary noise, which is not a change.
    private static func same(_ a: Double?, _ b: Double?) -> Bool {
        guard let a, let b else { return a == nil && b == nil }
        return abs(a - b) <= 1e-9 * max(1, abs(b))
    }

    private var changedNutrients: [NutrientKey: Double?] {
        let per100 = per100
        var changed: [NutrientKey: Double?] = [:]
        for field in CreateFoodForm.fields {
            let now = per100[field.key]
            if !Self.same(now, base.per100[field.key]) { changed[field.key] = .some(now) }
        }
        return changed
    }

    var dirty: Bool {
        trimmedName != base.food.name || trimmedBrand != base.food.brand ?? "" || barcode != base.food.barcode ?? ""
            || servings != base.food.servings.map { ServingDraft(saved: $0, basis: base.food.basis) } || !changedNutrients.isEmpty || badNumber
    }

    // Why Save is off, or nil when the form can be sent.
    var problem: String? {
        if trimmedName.isEmpty || Self.isBlank(texts[.energyKcal] ?? "") {
            return "Name and energy are required."
        }
        if badNumber { return "Enter each value as a number, up to 2,000 per 100 \(basisUnit), or to 10,000 for energy." }
        if servings.contains(where: { $0.input == nil }) {
            return "Each serving needs a name, and a size above 0 and up to 2,000 g and 2,000 ml."
        }
        if !barcode.isEmpty && !(8...14).contains(barcode.count) { return "A barcode has 8 to 14 digits." }
        return nil
    }

    func request() -> EditFoodRequest {
        let nutrients = changedNutrients
        return EditFoodRequest(
            name: trimmedName, brand: trimmedBrand.isEmpty ? nil : trimmedBrand, barcode: barcode.isEmpty ? nil : barcode,
            servings: servings.compactMap(\.input), nutrients: nutrients.isEmpty ? nil : nutrients,
            valuesPerServing: nutrients.isEmpty ? nil : servings.firstIndex { per == .serving($0.id) })
    }

    // Whether the food is now what `request` asked for. A resized or new serving has an id the request
    // did not know, so servings compare by name and size.
    static func applied(_ request: EditFoodRequest, to detail: CustomFoodDetail) -> Bool {
        var left = detail.food.servings
        for serving in request.servings {
            guard let index = left.firstIndex(where: {
                $0.label == serving.label && same($0.grams, serving.grams) && same($0.ml, serving.ml)
            }) else { return false }
            left.remove(at: index)
        }
        return left.isEmpty && detail.food.name == request.name && detail.food.brand == request.brand
            && detail.food.barcode == request.barcode
            && (request.nutrients ?? [:]).allSatisfy { same($0.value, detail.per100[$0.key]) }
    }

    // MARK: Text

    private static func isBlank(_ text: String) -> Bool { text.allSatisfy(\.isWhitespace) }
    private static func number(_ text: String) -> Double? { CreateFoodForm.number(text) }
    private static func text(_ value: Double) -> String { CreateFoodForm.text(value) }
}
