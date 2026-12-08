#if DEBUG
import Foundation

enum SampleData {
    private static func id(_ n: Int) -> String { String(format: "00000000-0000-4000-8000-%012d", n) }

    private static func nutrients(_ kcal: Double?, p: Double?, c: Double?, f: Double?, fibre: Double? = nil, sugars: Double? = nil, sat: Double? = nil, salt: Double? = nil) -> Nutrients {
        Nutrients(
            energyKcal: kcal, energyKj: kcal.map { $0 * 4.184 }, fatG: f, saturatesG: sat, carbohydrateG: c,
            sugarsG: sugars, fibreG: fibre, proteinG: p, saltG: salt)
    }

    private static func food(
        _ n: Int, _ name: String, brand: String?, source: FoodSource, basis: Basis = .mass, per100: Nutrients,
        servings: [(String, Double?, Double?)], barcode: String? = nil, notes: [String] = [], loggedBefore: Bool = true
    ) -> Food {
        Food(
            foodId: id(n), name: name, brand: brand, barcode: barcode, basis: basis, per100: per100,
            servings: servings.enumerated().map { index, serving in
                Serving(servingId: id(n * 10 + index), label: serving.0, grams: serving.1, ml: serving.2)
            },
            source: source, sourceRevision: nil, foodRevision: "r\(n)", preparation: "as_sold", qualityNotes: notes,
            loggedBefore: loggedBefore)
    }

    static let foods: [Food] = [
        food(1, "Wholemeal bread, sliced pan", brand: "Brennans", source: .off,
             per100: nutrients(240, p: 11, c: 40, f: 3, fibre: 7, sugars: 3, sat: 0.5, salt: 1), servings: [("1 slice", 40, nil)], barcode: "5099341001234"),
        food(2, "Wholemeal bread, thick sliced", brand: "Brennans", source: .off,
             per100: nutrients(240, p: 11, c: 40, f: 3, fibre: 7), servings: [("1 slice", 50, nil)]),
        food(3, "Wholemeal bread, small pan", brand: "Brennans", source: .off,
             per100: nutrients(261, p: 11, c: 42, f: 3.5), servings: [("1 slice", 36, nil)], loggedBefore: false),
        food(4, "Porridge oats", brand: nil, source: .cofid,
             per100: nutrients(374, p: 11, c: 60, f: 8, fibre: 9), servings: [("1 bowl", 40, nil)]),
        food(5, "Semi-skimmed milk", brand: nil, source: .cofid, basis: .volume,
             per100: nutrients(47, p: 3.4, c: 4.8, f: 1.7, sugars: 4.8), servings: [("1 glass", 206, 200)]),
        food(6, "Banana", brand: nil, source: .cofid,
             per100: nutrients(89, p: 1.1, c: 23, f: 0.3, fibre: 2.6), servings: [("1 medium", 118, nil)]),
        food(7, "Real Mayonnaise", brand: "Hellmann's", source: .off,
             per100: nutrients(721, p: 1.1, c: 1.3, f: 79, sat: 6.2, salt: 1.5), servings: [("1 portion", 14, nil)], barcode: "8712100325953",
             notes: ["Fibre is unknown"]),
        food(8, "Greek style yogurt", brand: "Glenisk", source: .off,
             per100: nutrients(89, p: 5.6, c: 4.6, f: 5.3), servings: [("1 pot", 150, nil)]),
    ]

    private static func entry(_ n: Int, _ meal: Meal, _ label: String, _ quantity: Quantity?, serving: String? = nil, amount: Double? = nil, _ nutrients: Nutrients, client: String) -> Entry {
        Entry(
            entryId: id(100 + n), version: 1, meal: meal, foodId: quantity == nil ? nil : id(n), foodLabel: label,
            servingLabel: serving, quantity: quantity,
            conversion: amount.map { Conversion(basis: .mass, amount: $0, via: "serving", servingId: nil, gramsPerMl: nil) },
            nutrients: nutrients, client: client)
    }

    static let todayEntries: [Entry] = [
        entry(1, .breakfast, "Porridge oats", .grams(50), nutrients(187, p: 5.5, c: 30, f: 4), client: "Claude"),
        entry(2, .breakfast, "Semi-skimmed milk", .millilitres(200), nutrients(94, p: 6.8, c: 9.6, f: 3.4), client: "Claude"),
        entry(3, .breakfast, "Banana", .serving(id: id(60), count: 1), serving: "1 medium", amount: 118, nutrients(105, p: 1.3, c: 27, f: 0.4), client: "ios"),
        entry(4, .lunch, "Brennans wholemeal bread", .serving(id: id(10), count: 2), serving: "1 slice", amount: 80, nutrients(192, p: 8.8, c: 32, f: 2.4), client: "Claude"),
        entry(5, .lunch, "Coca-Cola Zero", .serving(id: id(90), count: 1), serving: "1 can (330 ml)", nutrients(1, p: 0, c: 0, f: 0), client: "Claude"),
        entry(6, .lunch, "Chicken and bacon soup", .serving(id: id(91), count: 1), serving: "1 pot", amount: 400, nutrients(417, p: nil, c: 41, f: 21), client: "ios"),
        entry(7, .dinner, "Greek style yogurt", .grams(150), nutrients(134, p: 8.4, c: 6.9, f: 8), client: "web"),
    ]

    static let yesterdayEntries: [Entry] = [
        entry(8, .breakfast, "Porridge oats", .grams(50), nutrients(187, p: 5.5, c: 30, f: 4), client: "web"),
        entry(9, .dinner, "Takeaway curry", nil, nutrients(850, p: nil, c: nil, f: nil), client: "ios"),
    ]

    static let savedMeals: [SavedMeal] = {
        let items = [todayEntries[0], todayEntries[1], todayEntries[2]].enumerated().map { index, entry in
            SavedMealItem(
                itemId: id(200 + index), position: index, foodId: entry.foodId ?? id(1), foodLabel: entry.foodLabel,
                servingLabel: entry.servingLabel, quantity: entry.quantity ?? .grams(100), foodRevision: "r",
                revisionChanged: false, unavailable: nil, conversion: entry.conversion, nutrients: entry.nutrients)
        }
        let totals = PreviewTotals(
            items: 3, unavailableItems: 0,
            nutrients: PreviewNutrients(energyKcal: .complete(386), proteinG: .complete(13.6), carbohydrateG: .complete(66.6), fatG: .complete(7.8)))
        return [
            SavedMeal(
                savedMealId: id(300), name: "Usual breakfast", version: 1, items: items, totals: totals, loggable: true,
                createdAt: "", updatedAt: ""),
            SavedMeal(
                savedMealId: id(301), name: "Toast and yogurt", version: 1, items: [items[0]],
                totals: PreviewTotals(items: 1, unavailableItems: 0, nutrients: PreviewNutrients(energyKcal: .complete(187), proteinG: .complete(5.5), carbohydrateG: .complete(30), fatG: .complete(4))),
                loggable: true, createdAt: "", updatedAt: ""),
        ]
    }()
}
#endif
