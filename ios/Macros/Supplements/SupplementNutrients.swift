import Foundation

// The vitamins and minerals the server knows (server/src/supplements/nutrients.ts), in display order.
// Each one has an Apple Health type.
struct KnownNutrient: Hashable, Identifiable, Sendable {
    enum Group: String, CaseIterable, Sendable {
        case minerals = "Minerals"
        case vitamins = "Vitamins"
        case other = "Other"
    }

    var key: String
    var name: String
    var unit: SupplementUnit
    var group: Group

    var id: String { key }

    private init(_ key: String, _ name: String, _ unit: SupplementUnit, _ group: Group) {
        self.key = key
        self.name = name
        self.unit = unit
        self.group = group
    }

    static let all: [KnownNutrient] = [
        .init("calcium", "Calcium", .mg, .minerals), .init("chloride", "Chloride", .mg, .minerals),
        .init("chromium", "Chromium", .ug, .minerals), .init("copper", "Copper", .mg, .minerals),
        .init("iodine", "Iodine", .ug, .minerals), .init("iron", "Iron", .mg, .minerals),
        .init("magnesium", "Magnesium", .mg, .minerals), .init("manganese", "Manganese", .mg, .minerals),
        .init("molybdenum", "Molybdenum", .ug, .minerals), .init("phosphorus", "Phosphorus", .mg, .minerals),
        .init("potassium", "Potassium", .mg, .minerals), .init("selenium", "Selenium", .ug, .minerals),
        .init("sodium", "Sodium", .mg, .minerals), .init("zinc", "Zinc", .mg, .minerals),
        .init("vitamin_a", "Vitamin A", .ug, .vitamins), .init("thiamin", "Vitamin B1", .mg, .vitamins),
        .init("riboflavin", "Vitamin B2", .mg, .vitamins), .init("vitamin_b6", "Vitamin B6", .mg, .vitamins),
        .init("vitamin_b12", "Vitamin B12", .ug, .vitamins), .init("vitamin_c", "Vitamin C", .mg, .vitamins),
        .init("vitamin_d", "Vitamin D", .ug, .vitamins), .init("vitamin_e", "Vitamin E", .mg, .vitamins),
        .init("vitamin_k", "Vitamin K", .ug, .vitamins), .init("biotin", "Biotin", .ug, .vitamins),
        .init("folate", "Folic acid", .ug, .vitamins), .init("niacin", "Niacin", .mg, .vitamins),
        .init("pantothenic_acid", "Pantothenic acid", .mg, .vitamins),
        .init("caffeine", "Caffeine", .mg, .other),
    ]
}

// The day's nutrients from the doses taken, one row a nutrient.
struct SupplementTotals: Equatable {
    struct Row: Equatable, Identifiable {
        var id: String
        var name: String
        var amount: Double
        var unit: SupplementUnit
        // Nil when a dose with this nutrient has no percentage: the sum would be too low.
        var percent: Double?
    }

    struct Group: Equatable, Identifiable {
        var title: String
        var rows: [Row]
        var id: String { title }
        var hasPercent: Bool { rows.contains { $0.percent != nil } }
    }

    static let notInHealth = "Not sent to Apple Health"

    var groups: [Group]

    init(_ doses: [SupplementDose]) {
        var rows: [String: Row] = [:]
        for nutrient in doses.flatMap(\.nutrients) {
            let id = nutrient.key ?? "name:\(nutrient.name.lowercased())"
            guard var row = rows[id] else {
                rows[id] = Row(
                    id: id, name: nutrient.name, amount: nutrient.amount, unit: nutrient.unit, percent: nutrient.nrvPercent)
                continue
            }
            row.amount += row.unit == nutrient.unit ? nutrient.amount : nutrient.amount * nutrient.unit.grams / row.unit.grams
            row.percent = row.percent.flatMap { sum in nutrient.nrvPercent.map { sum + $0 } }
            rows[id] = row
        }
        groups = KnownNutrient.Group.allCases.map { group in
            Group(title: group.rawValue, rows: KnownNutrient.all.filter { $0.group == group }.compactMap { rows[$0.key] })
        }
        let unknown = rows.values.filter { $0.id.hasPrefix("name:") }.sorted { $0.name.localizedCompare($1.name) == .orderedAscending }
        groups.append(Group(title: Self.notInHealth, rows: unknown))
        groups.removeAll { $0.rows.isEmpty }
    }
}

extension Format {
    // "1,000", "7.5", "0.055"
    static func supplementAmount(_ value: Double) -> String {
        number(value, decimals: value >= 100 ? 0 : value >= 10 ? 1 : value >= 1 ? 2 : 3)
    }

    static func time(_ date: Date, timeZone: TimeZone) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.timeZone = timeZone
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }
}

extension SupplementDay {
    struct Item: Identifiable, Hashable {
        // Nil for a dose whose supplement was deleted.
        var supplement: Supplement?
        var dose: SupplementDose?
        var id: String { supplement?.id ?? dose?.id ?? "" }
        var name: String { supplement?.name ?? dose?.name ?? "" }
    }

    private var items: [Item] {
        supplements.map { supplement in
            Item(supplement: supplement, dose: doses.first { $0.supplementId == supplement.id })
        }
    }

    var everyDay: [Item] { items.filter { $0.supplement?.everyDay == true } }
    var whenNeeded: [Item] { items.filter { $0.supplement?.everyDay == false } }
    var deleted: [Item] {
        let saved = Set(supplements.map(\.id))
        return doses.filter { dose in dose.supplementId.map { !saved.contains($0) } ?? true }.map { Item(dose: $0) }
    }

    var left: [Supplement] { everyDay.filter { $0.dose == nil }.compactMap(\.supplement) }
    var allTaken: Bool { !everyDay.isEmpty && left.isEmpty }

    var takeTitle: String {
        let total = everyDay.count
        if left.count == total { return total == 1 ? "Take it" : "Take all \(total)" }
        return left.count == 1 ? "Take the last one" : "Take the other \(left.count)"
    }

    // "1 tablet", or "1 tablet · 08:12" once taken today.
    func details(_ item: Item) -> String {
        if let dose = item.dose {
            let time = dose.takenTime.map { Format.time($0, timeZone: TimeZone(identifier: timeZone) ?? .current) }
            return [dose.form.text(dose.doseCount), time].compactMap { $0 }.joined(separator: " · ")
        }
        return item.supplement.map { $0.form.text($0.doseCount) } ?? ""
    }
}
