#if DEBUG
import UIKit

// Supplements in sample mode, kept in memory.
actor SampleSupplements {
    static let shared = SampleSupplements()

    private var supplements: [Supplement]
    private var doses: [SupplementDose] = []
    private var logged = false

    init() {
        supplements = SampleScreen.current == .supplementsEmpty ? [] : Self.saved
    }

    func day(_ date: IsoDate) -> SupplementDay {
        if !logged {
            logged = true
            let taken = SampleScreen.current == .supplementsNutrients ? supplements.count : 3
            take(supplements.prefix(taken).map(\.id), on: date)
        }
        return SupplementDay(
            date: date, timeZone: TimeZone.current.identifier, supplements: supplements, doses: doses.filter { $0.date == date })
    }

    func doses(_ dates: [IsoDate]) -> [SupplementDose] { doses.filter { dates.contains($0.date) } }

    func save(_ id: String, _ body: SupplementRequest) -> Supplement {
        let saved = Supplement(
            supplementId: id, name: body.name, brand: body.brand, form: body.form, doseCount: body.doseCount,
            everyDay: body.everyDay, labelCount: body.labelCount,
            nutrients: body.nutrients.map { nutrient in
                Self.nutrient(nutrient.name, nutrient.amount, nutrient.unit, nutrient.nrvPercent)
            })
        if let index = supplements.firstIndex(where: { $0.id == id }) {
            supplements[index] = saved
        } else {
            supplements.append(saved)
        }
        return saved
    }

    func delete(_ id: String) {
        supplements.removeAll { $0.id == id }
        for index in doses.indices where doses[index].supplementId == id { doses[index].supplementId = nil }
    }

    func take(_ ids: [String], on date: IsoDate) {
        for supplement in supplements where ids.contains(supplement.id) {
            if doses.contains(where: { $0.date == date && $0.supplementId == supplement.id }) { continue }
            let factor = Double(supplement.doseCount) / Double(supplement.labelCount)
            doses.append(
                SupplementDose(
                    doseId: UUID().uuidString.lowercased(), supplementId: supplement.id, date: date,
                    takenAt: Date.now.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)),
                    name: supplement.name, form: supplement.form, doseCount: supplement.doseCount,
                    nutrients: supplement.nutrients.map {
                        var scaled = $0
                        scaled.amount *= factor
                        scaled.nrvPercent = $0.nrvPercent.map { $0 * factor }
                        return scaled
                    }))
        }
    }

    func untake(_ ids: [String]) { doses.removeAll { ids.contains($0.id) } }

    private static func nutrient(
        _ name: String, _ amount: Double, _ unit: SupplementUnit, _ percent: Double?
    ) -> SupplementNutrient {
        SupplementNutrient(
            key: KnownNutrient.all.first { $0.name == name }?.key, name: name, amount: amount, unit: unit, nrvPercent: percent)
    }

    private static func supplement(
        _ id: String, _ name: String, _ brand: String?, _ form: SupplementForm = .tablet, count: Int = 1, everyDay: Bool = true,
        nutrients: [SupplementNutrient]
    ) -> Supplement {
        Supplement(
            supplementId: id, name: name, brand: brand, form: form, doseCount: count, everyDay: everyDay, labelCount: count,
            nutrients: nutrients)
    }

    private static let saved: [Supplement] = [
        supplement("multi", "Multivitamin", "Sample brand", nutrients: [
            nutrient("Vitamin A", 800, .ug, 100), nutrient("Vitamin B1", 1.8, .mg, 164), nutrient("Vitamin B12", 3, .ug, 120),
            nutrient("Vitamin C", 80, .mg, 100), nutrient("Vitamin D", 10, .ug, 200), nutrient("Folic acid", 200, .ug, 100),
            nutrient("Calcium", 200, .mg, 25), nutrient("Iron", 3.8, .mg, 27), nutrient("Copper", 0.5, .mg, 50),
        ]),
        supplement("c", "Vitamin C", "Sample brand", nutrients: [nutrient("Vitamin C", 500, .mg, 625)]),
        supplement("calcium", "Calcium, magnesium, D3", "Sample brand", count: 2, nutrients: [
            nutrient("Vitamin D", 10, .ug, 200), nutrient("Calcium", 800, .mg, 100), nutrient("Magnesium", 375, .mg, 100),
        ]),
        supplement("oil", "Cod liver oil", "Sample brand", .capsule, nutrients: [
            nutrient("Vitamin A", 400, .ug, 50), nutrient("Vitamin D", 5, .ug, 100), nutrient("EPA and DHA", 187, .mg, nil),
        ]),
        supplement("joint", "Glucosamine and chondroitin", "Sample brand", nutrients: [
            nutrient("Vitamin C", 12, .mg, 15), nutrient("Glucosamine sulphate", 500, .mg, nil),
            nutrient("Chondroitin sulphate", 400, .mg, nil),
        ]),
        supplement("hydration", "Hydration tablet", "Sample brand", everyDay: false, nutrients: [
            nutrient("Potassium", 115, .mg, nil), nutrient("Chloride", 229, .mg, 29), nutrient("Magnesium", 56, .mg, 15),
        ]),
    ]

    static let reading = SupplementReading(
        name: "Calcium, magnesium, D3", brand: "Sample brand", form: .tablet, labelCount: 2,
        nutrients: [nutrient("Vitamin D", 10, .ug, 200), nutrient("Calcium", 800, .mg, 100), nutrient("Magnesium", 375, .mg, 100)],
        notRead: [])

    static var photo: Data {
        let rows = [
            ("Ingredient", "Per 2 tablets", "%NRV"), ("Vitamin D3", "10 µg", "200"), ("Calcium", "800 mg", "100"),
            ("Magnesium", "375 mg", "100"),
        ]
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 480), format: format).jpegData(withCompressionQuality: 0.8) { context in
            UIColor(white: 0.96, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 1200, height: 480))
            for (index, row) in rows.enumerated() {
                let font = UIFont.systemFont(ofSize: 44, weight: index == 0 ? .bold : .regular)
                for (text, x) in [(row.0, 60.0), (row.1, 560.0), (row.2, 980.0)] {
                    text.draw(
                        at: CGPoint(x: x, y: 50 + Double(index) * 100), withAttributes: [.font: font, .foregroundColor: UIColor.black])
                }
            }
        }
    }
}

extension SampleAPI {
    func supplementDay(_ date: IsoDate) async throws -> SupplementDay { await SampleSupplements.shared.day(date) }
    func supplementDoses(_ dates: [IsoDate]) async throws -> [SupplementDose] { await SampleSupplements.shared.doses(dates) }
    func saveSupplement(_ id: String, _ body: SupplementRequest) async throws -> Supplement {
        await SampleSupplements.shared.save(id, body)
    }
    func deleteSupplement(_ id: String) async throws { await SampleSupplements.shared.delete(id) }
    func takeSupplements(_ ids: [String], on date: IsoDate) async throws -> SupplementDay {
        await SampleSupplements.shared.take(ids, on: date)
        return await SampleSupplements.shared.day(date)
    }
    func untakeSupplements(_ doseIds: [String], on date: IsoDate) async throws -> SupplementDay {
        await SampleSupplements.shared.untake(doseIds)
        return await SampleSupplements.shared.day(date)
    }
    func readSupplementLabel(_ photo: Data) async throws -> SupplementReading? {
        try await Task.sleep(for: .seconds(1.5))
        return SampleSupplements.reading
    }
}
#endif
