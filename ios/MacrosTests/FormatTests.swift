import Foundation
import Testing
@testable import Macros

struct FormatTests {
    @Test func roundsLikeTheSharedRules() {
        #expect(Format.nutrient(.energyKcal, 2199.6) == "2,200")
        #expect(Format.nutrient(.proteinG, 43.56) == "43.6")
        #expect(Format.nutrient(.saltG, 1.005) == "1.01")
        #expect(Format.nutrient(.carbohydrateG, 32, fixed: true) == "32.0")
        #expect(Format.kcal(-0.2) == "0")
    }

    @Test func describesQuantitiesAsTheWebDoes() {
        let conversion = Conversion(basis: .mass, amount: 80, via: "serving", servingId: "s", gramsPerMl: nil)
        #expect(Format.quantity(of: .grams(50), servingLabel: nil, conversion: nil) == "50 g")
        #expect(Format.quantity(of: .millilitres(200), servingLabel: nil, conversion: nil) == "200 ml")
        #expect(Format.quantity(of: .serving(id: "s", count: 2), servingLabel: "1 slice", conversion: conversion) == "2 × 1 slice (40 g)")
        #expect(Format.quantity(of: .serving(id: "s", count: 1), servingLabel: "1 can (330 ml)", conversion: conversion) == "1 can (330 ml)")
        #expect(Format.quantity(of: nil, servingLabel: nil, conversion: nil) == "Quick add")
    }

    @Test func namesTheClient() {
        #expect(Format.client("web") == "web")
        #expect(Format.client("ios") == "iPhone")
        #expect(Format.client("Claude") == "via Claude")
    }

    @Test func unknownNoteNamesEachMinimum() {
        let note = Format.unknownNote([
            (.energyKcal, .complete(100)), (.proteinG, .atLeast(10, unknownEntries: 2)), (.fatG, .unknown(unknownEntries: 1)),
        ])
        #expect(note == "Protein is unknown for 2 entries and fat for every entry, so those totals are minimums.")
        #expect(Format.unknownNote([(.energyKcal, .complete(1))]) == nil)
        #expect(Format.unknowns(Nutrients(energyKcal: 1, carbohydrateG: 1)) == "protein and fat unknown")
    }

    @Test func lastSyncReadsAsPast() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let zone = TimeZone(identifier: "Europe/London")!
        #expect(Format.lastSync(now.addingTimeInterval(-20), now: now) == "Just now")
        #expect(Format.lastSync(now.addingTimeInterval(5), now: now) == "Just now")
        #expect(Format.lastSync(now.addingTimeInterval(-300), now: now) == "5 min ago")
        #expect(Format.lastSync(now.addingTimeInterval(-3 * 86_400), now: now, timeZone: zone) == "12 Jan, 08:00")
    }
}

struct FoodMathTests {
    private let bread = Food(
        foodId: "f", name: "Bread", brand: nil, barcode: nil, basis: .mass,
        per100: Nutrients(energyKcal: 240, proteinG: 11), servings: [Serving(servingId: "slice", label: "1 slice", grams: 40, ml: nil)],
        source: .off, sourceRevision: nil, foodRevision: "r", preparation: "as_sold", qualityNotes: [], loggedBefore: false)

    @Test func servingsAndGramsScaleThePer100Values() throws {
        #expect(try FoodMath.preview(food: bread, quantity: .serving(id: "slice", count: 2)).get().energyKcal == 192)
        #expect(try FoodMath.preview(food: bread, quantity: .grams(50)).get().proteinG == 5.5)
    }

    @Test func millilitresNeedADensity() {
        #expect(FoodMath.preview(food: bread, quantity: .millilitres(100)) == .failure(.noConversion))
        var milk = bread
        milk.basis = .volume
        milk.servings = [Serving(servingId: "glass", label: "1 glass", grams: 206, ml: 200)]
        #expect(try! FoodMath.resolve(basis: .volume, servings: milk.servings, quantity: .grams(103)).get() == 100)
    }

    @Test func conflictingDensitiesAreRefused() {
        let servings = [
            Serving(servingId: "a", label: "a", grams: 100, ml: 100), Serving(servingId: "b", label: "b", grams: 110, ml: 100),
        ]
        #expect(FoodMath.resolve(basis: .mass, servings: servings, quantity: .millilitres(10)) == .failure(.conflictingDensity))
    }

    @Test func boundsMatchTheServer() {
        #expect(FoodMath.preview(food: bread, quantity: .grams(0)) == .failure(.notPositive))
        #expect(FoodMath.preview(food: bread, quantity: .grams(5001)) == .failure(.aboveLimit))
        #expect(FoodMath.preview(food: bread, quantity: .serving(id: "slice", count: 51)) == .failure(.aboveLimit))
        #expect(FoodMath.preview(food: bread, quantity: .serving(id: "gone", count: 1)) == .failure(.unknownServing))
    }

    @Test func anEditRescalesTheEntry() {
        let scaled = FoodMath.rescale(Nutrients(energyKcal: 187), from: .grams(50), to: .grams(100))
        #expect(scaled?.energyKcal == 374)
    }
}
