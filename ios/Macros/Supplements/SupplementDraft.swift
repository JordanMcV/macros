import Foundation

// The supplement form's values, kept as typed until the save.
struct SupplementDraft: Equatable {
    struct Row: Identifiable, Equatable {
        let id = UUID()
        var name: String
        var amount = ""
        var unit: SupplementUnit
        var percent = ""

        static func == (a: Row, b: Row) -> Bool {
            a.name == b.name && a.amount == b.amount && a.unit == b.unit && a.percent == b.percent
        }
    }

    static let countRange = 1...100
    static let nutrientLimit = 60
    static let amountLimit = 100_000.0

    var name = ""
    var brand = ""
    var form = SupplementForm.tablet
    var doseCount = 1
    var everyDay = true
    var labelCount = 1
    var rows: [Row] = []

    init() {}

    init(_ supplement: Supplement) {
        name = supplement.name
        brand = supplement.brand ?? ""
        form = supplement.form
        doseCount = supplement.doseCount
        everyDay = supplement.everyDay
        labelCount = supplement.labelCount
        rows = supplement.nutrients.map(Self.row)
    }

    // The label's values replace the ones in the form; a name or brand already typed stays.
    mutating func fill(from reading: SupplementReading) {
        if name.isEmpty { name = reading.name ?? "" }
        if brand.isEmpty { brand = reading.brand ?? "" }
        if let read = reading.form { form = read }
        labelCount = reading.labelCount
        doseCount = reading.labelCount
        rows = reading.nutrients.map(Self.row)
    }

    private static func row(_ nutrient: SupplementNutrient) -> Row {
        Row(
            name: nutrient.name, amount: text(nutrient.amount), unit: nutrient.unit,
            percent: nutrient.nrvPercent.map(text) ?? "")
    }

    static func text(_ value: Double) -> String {
        value.formatted(.number.grouping(.never).precision(.fractionLength(0...6)).locale(Locale(identifier: "en_GB")))
    }

    // Why Save is off, or nil when the form can be sent.
    var problem: String? {
        if name.trimmingCharacters(in: .whitespaces).isEmpty { return "The name is required." }
        for row in rows {
            guard let amount = CreateFoodForm.number(row.amount), amount > 0, amount <= Self.amountLimit else {
                return "Enter an amount above 0 for \(row.name)."
            }
            if row.percent.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            guard let percent = CreateFoodForm.number(row.percent), (0...Self.amountLimit).contains(percent) else {
                return "Enter the percentage for \(row.name) as a number, or leave it empty."
            }
        }
        return nil
    }

    var request: SupplementRequest {
        let brand = brand.trimmingCharacters(in: .whitespaces)
        return SupplementRequest(
            name: name.trimmingCharacters(in: .whitespaces), brand: brand.isEmpty ? nil : brand, form: form,
            doseCount: doseCount, everyDay: everyDay, labelCount: labelCount,
            nutrients: rows.map { row in
                .init(
                    name: row.name, amount: CreateFoodForm.number(row.amount) ?? 0, unit: row.unit,
                    nrvPercent: CreateFoodForm.number(row.percent))
            })
    }
}
