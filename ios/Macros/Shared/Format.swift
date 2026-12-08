import Foundation

// The display rules of shared/src/rounding.ts and web/src/lib/diary.ts.
enum Format {
    static func decimals(_ key: NutrientKey) -> Int {
        switch key {
        case .energyKcal, .energyKj: 0
        case .saltG: 2
        default: 1
        }
    }

    // Half away from zero, after dropping binary noise, so 1.005 rounds to 1.01.
    static func round(_ value: Double, decimals: Int) -> Double {
        guard value.isFinite else { return value }
        let factor = pow(10, Double(decimals))
        let shifted = Double(String(format: "%.15g", abs(value) * factor)) ?? abs(value) * factor
        let rounded = (value < 0 ? -1 : 1) * shifted.rounded(.toNearestOrAwayFromZero) / factor
        return rounded == 0 ? 0 : rounded
    }

    static func number(_ value: Double, decimals: Int, fixed: Bool = false) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = fixed ? decimals : 0
        formatter.maximumFractionDigits = decimals
        return formatter.string(from: NSNumber(value: round(value, decimals: decimals))) ?? "\(value)"
    }

    // "2,200", "43.6", "0.25"
    static func nutrient(_ key: NutrientKey, _ value: Double, fixed: Bool = false) -> String {
        number(value, decimals: decimals(key), fixed: fixed)
    }

    static func kcal(_ value: Double) -> String { nutrient(.energyKcal, value) }

    // Amounts round to one decimal: "50", "118", "1.5".
    static func quantity(_ value: Double) -> String { number(value, decimals: 1) }

    static func unit(_ key: NutrientKey) -> String {
        switch key {
        case .energyKcal: "kcal"
        case .energyKj: "kJ"
        default: "g"
        }
    }

    static func label(_ key: NutrientKey) -> String {
        switch key {
        case .energyKcal: "Energy"
        case .energyKj: "Energy (kJ)"
        case .fatG: "Fat"
        case .saturatesG: "Saturates"
        case .carbohydrateG: "Carbs"
        case .sugarsG: "Sugars"
        case .fibreG: "Fibre"
        case .proteinG: "Protein"
        case .saltG: "Salt"
        }
    }

    static let macros: [NutrientKey] = [.proteinG, .carbohydrateG, .fatG]

    static func entries(_ count: Int) -> String { "\(count) \(count == 1 ? "entry" : "entries")" }

    static func list(_ items: [String]) -> String {
        let formatter = ListFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        return formatter.string(from: items) ?? items.joined(separator: ", ")
    }

    // "50 g", "200 ml", "1 slice (40 g)", "2 × 1 slice (40 g)", or "Quick add".
    static func quantity(of quantity: Quantity?, servingLabel: String?, conversion: Conversion?) -> String {
        guard let quantity else { return "Quick add" }
        switch quantity {
        case .grams(let value): return "\(self.quantity(value)) g"
        case .millilitres(let value): return "\(self.quantity(value)) ml"
        case .serving(_, let count):
            let base = servingLabel ?? "serving"
            var size = ""
            if let conversion, count > 0, base.range(of: #"\(.*\)"#, options: .regularExpression) == nil {
                size = " (\(self.quantity(conversion.amount / count)) \(conversion.basis == .mass ? "g" : "ml"))"
            }
            let label = base + size
            return count == 1 ? label : "\(self.quantity(count)) × \(label)"
        }
    }

    // The web shows "via Claude" for a connected app; entries from this app say "iPhone".
    static func client(_ client: String) -> String {
        switch client {
        case "web": "web"
        case "ios": "iPhone"
        default: "via \(client)"
        }
    }

    // "protein unknown", for the entry line.
    static func unknowns(_ nutrients: Nutrients) -> String? {
        let names: [(NutrientKey, String)] = [
            (.energyKcal, "energy"), (.proteinG, "protein"), (.carbohydrateG, "carbs"), (.fatG, "fat"),
        ]
        let missing = names.filter { nutrients[$0.0] == nil }.map(\.1)
        return missing.isEmpty ? nil : "\(list(missing)) unknown"
    }

    static func entryDetails(_ entry: Entry) -> String {
        [
            quantity(of: entry.quantity, servingLabel: entry.servingLabel, conversion: entry.conversion),
            client(entry.client),
            unknowns(entry.nutrients),
        ].compactMap { $0 }.joined(separator: " · ")
    }

    // "Protein is unknown for 2 entries and fat for 1 entry, so those totals are minimums."
    static func unknownNote(_ totals: [(NutrientKey, TotalSummary)]) -> String? {
        var parts: [String] = []
        for (key, total) in totals {
            let count: String
            switch total {
            case .complete: continue
            case .unknown: count = "every entry"
            case .atLeast(_, let unknown): count = entries(unknown)
            }
            parts.append(
                parts.isEmpty ? "\(label(key)) is unknown for \(count)" : "\(label(key).lowercased()) for \(count)")
        }
        guard !parts.isEmpty else { return nil }
        return "\(list(parts)), so \(parts.count == 1 ? "that total is a minimum" : "those totals are minimums")."
    }

    // "1 slice (40 g)", from a serving label and its size.
    static func serving(_ serving: Serving) -> String {
        let size =
            serving.grams.map { "\(quantity($0)) g" } ?? serving.ml.map { "\(quantity($0)) ml" }
        guard let size, !serving.label.contains(size) else { return serving.label }
        return "\(serving.label) (\(size))"
    }

    // "Brennans · Open Food Facts"
    static func foodMeta(_ food: Food) -> String {
        [food.brand, food.source.label].compactMap { $0 }.joined(separator: " · ")
    }

    static func ml(_ value: Double) -> String { "\(number(value, decimals: 0)) ml" }

    // "Just now" under a minute, "5 min ago" within a day, else the date and time.
    static func lastSync(_ date: Date, now: Date = .now, timeZone: TimeZone = .current) -> String {
        let age = now.timeIntervalSince(date)
        if age < 60 { return "Just now" }
        if age < 24 * 60 * 60 {
            let relative = RelativeDateTimeFormatter()
            relative.locale = Locale(identifier: "en_GB")
            relative.unitsStyle = .abbreviated
            return relative.localizedString(for: date, relativeTo: now)
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.timeZone = timeZone
        formatter.dateFormat = "d MMM, HH:mm"
        return formatter.string(from: date)
    }
}
