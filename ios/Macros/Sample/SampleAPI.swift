#if DEBUG
import Foundation

// An in-memory server for sample mode (-sample): previews, screenshots and UI work without the
// tailnet. Writes change the sample diary, and undo restores it.
actor SampleAPI: MacrosAPI {
    private var entries: [IsoDate: [Entry]] = [:]
    private var details: [IsoDate: (water: Double?, exercise: Double?, notes: String?)] = [:]
    private var history: [String: [IsoDate: [Entry]]] = [:]
    private var sampleProposals: [String: AssistantProposal] = [:]
    let today: IsoDate
    private let goal = GoalValues(energyKcal: 2200, proteinG: 160, carbohydrateG: 220, fatG: 70)
    // Goal rows, newest first; SampleReports.swift serves them.
    var goalRows: [GoalRow]

    init(today: IsoDate) {
        self.today = today
        goalRows = SampleReports.goalRows(today: today)
        entries[today] = SampleData.todayEntries
        if SampleScreen.current == .editQuickAdd {
            entries[today]?.append(Entry(
                entryId: UUID().uuidString.lowercased(), version: 1, meal: .dinner, foodId: nil,
                foodLabel: "Chicken curry and rice", servingLabel: nil, quantity: nil, conversion: nil,
                nutrients: Nutrients(energyKcal: 690, fatG: 31, carbohydrateG: 74, proteinG: 28), client: "ios"))
        }
        entries[Dates.addDays(today, -1)] = SampleData.yesterdayEntries
        details[today] = (750, nil, nil)
    }

    func me() async throws -> AppMe {
        AppMe(user: AppUser(id: "sample", name: "Sample User"), tokenId: "sample", timeZone: TimeZone.current.identifier,
            assistantEnabled: SampleScreen.current != .chatOff && SampleScreen.current != .addFoodChatOff)
    }

    func revokeToken() async throws {}

    func day(_ date: IsoDate) async throws -> Day {
        try await Task.sleep(for: .milliseconds(80))
        return makeDay(date)
    }

    func changes(since: String?) async throws -> DiaryChanges {
        DiaryChanges(dates: entries.keys.sorted(), now: ISO8601DateFormatter().string(from: .now))
    }

    func putHealthDay(_ date: IsoDate, _ body: HealthDayRequest) async throws {}

    func logFoods(_ body: LogFoodsRequest) async throws -> DiaryWriteResult {
        let foods = SampleData.foods
        let items = body.items.compactMap { item -> Entry? in
            guard let food = foods.first(where: { $0.foodId == item.foodId }),
                case .success(let nutrients) = FoodMath.preview(food: food, quantity: item.quantity)
            else { return nil }
            let servingLabel: String? =
                if case .serving(let id, _) = item.quantity { food.servings.first { $0.servingId == id }?.label } else { nil }
            let amount = (try? FoodMath.resolve(basis: food.basis, servings: food.servings, quantity: item.quantity).get()) ?? 0
            return Entry(
                entryId: UUID().uuidString.lowercased(), version: 1, meal: body.meal, foodId: food.foodId,
                foodLabel: food.name, servingLabel: servingLabel, quantity: item.quantity,
                conversion: Conversion(basis: food.basis, amount: amount, via: "serving", servingId: nil, gramsPerMl: nil),
                nutrients: nutrients, client: "ios", revisionChanged: false)
        }
        return record(body.date) { $0.append(contentsOf: items) }
    }

    func quickAdd(_ body: QuickAddRequest) async throws -> DiaryWriteResult {
        let entry = Entry(
            entryId: UUID().uuidString.lowercased(), version: 1, meal: body.meal, foodId: nil, foodLabel: body.label,
            servingLabel: nil, quantity: nil, conversion: nil,
            nutrients: Nutrients(
                energyKcal: body.energyKcal, fatG: body.fatG, carbohydrateG: body.carbohydrateG, proteinG: body.proteinG),
            client: "ios")
        return record(body.date) { $0.append(entry) }
    }

    func updateEntry(_ body: UpdateEntryRequest) async throws -> DiaryWriteResult {
        guard let date = entries.first(where: { $0.value.contains { $0.entryId == body.entryId } })?.key else {
            throw APIError.server(status: 404, code: "not_found", currentVersion: nil)
        }
        return record(date) { list in
            guard let index = list.firstIndex(where: { $0.entryId == body.entryId }) else { return }
            var entry = list[index]
            if let quantity = body.quantity, let old = entry.quantity,
                let nutrients = FoodMath.rescale(entry.nutrients, from: old, to: quantity)
            {
                if let conversion = entry.conversion {
                    entry.conversion?.amount = conversion.amount * quantity.amount / old.amount
                }
                entry.quantity = quantity
                entry.nutrients = nutrients
            }
            if let change = body.quickAdd {
                if let label = change.label { entry.foodLabel = label }
                for (key, value) in change.nutrients { entry.nutrients[key] = value }
            }
            if let meal = body.meal { entry.meal = meal }
            entry.version += 1
            list[index] = entry
        }
    }

    func deleteEntries(_ body: DeleteEntriesRequest) async throws -> DiaryWriteResult {
        let date = entries.first { $0.value.contains { body.entryIds.contains($0.entryId) } }?.key ?? today
        return record(date) { $0.removeAll { body.entryIds.contains($0.entryId) } }
    }

    func copyMeal(_ body: CopyMealRequest) async throws -> DiaryWriteResult {
        let copied = (entries[body.fromDate] ?? []).filter { body.meal == nil || $0.meal == body.meal }.map { entry in
            var copy = entry
            copy.entryId = UUID().uuidString.lowercased()
            copy.version = 1
            copy.meal = body.toMeal ?? entry.meal
            copy.client = "ios"
            return copy
        }
        return record(body.toDate) { $0.append(contentsOf: copied) }
    }

    func setDay(_ body: SetDayRequest) async throws -> SetDayResult {
        var detail = details[body.date] ?? (nil, nil, nil)
        if let water = body.waterMl { detail.water = water }
        switch body.exerciseKcal {
        case .set(let value): detail.exercise = value
        case .clear: detail.exercise = nil
        case nil: break
        }
        switch body.notes {
        case .set(let text): detail.notes = text
        case .clear: detail.notes = nil
        case nil: break
        }
        details[body.date] = detail
        let day = makeDay(body.date)
        return SetDayResult(
            operationId: UUID().uuidString.lowercased(), date: body.date, timeZone: day.timeZone, waterMl: detail.water,
            exerciseKcal: detail.exercise,
            day: DaySummary(date: body.date, totals: day.totals, remaining: day.remaining))
    }

    func undo(_ body: UndoRequest) async throws -> DiaryWriteResult {
        guard let snapshot = history.removeValue(forKey: body.operationId) else {
            throw APIError.server(status: 409, code: "already_undone", currentVersion: nil)
        }
        let date = snapshot.keys.first ?? today
        return record(date) { $0 = snapshot[date] ?? [] }
    }

    func logSavedMeal(_ body: LogSavedMealRequest) async throws -> DiaryWriteResult {
        guard let meal = await SampleFoods.shared.savedMeals().first(where: { $0.savedMealId == body.savedMealId }) else {
            throw APIError.server(status: 404, code: "not_found", currentVersion: nil)
        }
        let items = meal.items.map { item in
            Entry(
                entryId: UUID().uuidString.lowercased(), version: 1, meal: body.diaryMeal, foodId: item.foodId,
                foodLabel: item.foodLabel, servingLabel: item.servingLabel, quantity: item.quantity,
                conversion: item.conversion, nutrients: item.nutrients ?? Nutrients(), client: "ios")
        }
        return record(body.date) { $0.append(contentsOf: items) }
    }

    func createSavedMeal(_ body: CreateSavedMealRequest) async throws -> CreateSavedMealResult {
        var meal = SampleData.savedMeals[0]
        meal.name = body.name
        return CreateSavedMealResult(operationId: UUID().uuidString.lowercased(), savedMeal: meal, quickAddEntryIds: [])
    }

    // A scripted assistant: it logs the sample foods the message names. "pizza" fails as offline,
    // "soup" waits a minute, for the chat states screenshot, and "yoghurt" asks which one.
    func assistantTurn(_ body: AssistantTurnRequest) async throws -> AssistantTurn {
        let text = body.message.lowercased()
        try await Task.sleep(for: .seconds(text.contains("soup") ? 60 : 1.5))
        if text.contains("pizza") { throw APIError.offline }
        if body.image != nil {
            let reading = text.contains("three") ? SampleLabel.unclear : SampleLabel.reading
            let count = text.contains("three") ? 3.0 : 2
            let factor = count * 0.45
            let proposal = AssistantProposal(
                id: UUID().uuidString.lowercased(), name: "Brown soda bread", brand: nil,
                servingName: text.contains("three") ? "3 slices" : "2 slices", servingGrams: count * 45,
                kcal: reading.nutrients.energyKcal.map { $0 * factor }, proteinG: reading.nutrients.proteinG.map { $0 * factor },
                carbsG: reading.nutrients.carbohydrateG.map { $0 * factor }, fatG: reading.nutrients.fatG.map { $0 * factor },
                sourceUrl: nil, sourceKind: .label, meal: text.contains("lunch") ? .lunch : nil,
                label: .init(reading: reading, amount: count * 45, unit: "g", servingCount: count))
            sampleProposals[proposal.id] = proposal
            return AssistantTurn(
                reply: reading.toCheck > 0 ? "I could not read the fat clearly." : "Here is the food from the label.", writes: [],
                proposals: [proposal], label: reading, model: "sample", stoppedAtStepLimit: false)
        }
        if text.contains("popcorn") {
            let cineworld = text.contains("cineworld")
            let proposal = cineworld
                ? AssistantProposal(
                    id: UUID().uuidString.lowercased(), name: "Sweet popcorn, regular", brand: "Cineworld",
                    servingName: "Regular", servingGrams: 146, kcal: 674.9, proteinG: nil, carbsG: nil, fatG: nil,
                    sourceUrl: "https://www.cineworld.co.uk/static/en/uk/allergens-and-nutrition", sourceKind: .official)
                : AssistantProposal(
                    id: UUID().uuidString.lowercased(), name: "Sweet popcorn, medium", brand: "ODEON",
                    servingName: "Medium", servingGrams: 191, kcal: 876.74, proteinG: 13.66, carbsG: 117.29,
                    fatG: 35.45, sourceUrl: "https://www.odeon.co.uk/media/nutrition.pdf", sourceKind: .official,
                    meal: text.contains("lunch") ? .lunch : nil,
                    date: text.contains("tomorrow") ? Dates.addDays(today, 1) : nil)
            sampleProposals[proposal.id] = proposal
            return AssistantTurn(
                reply: cineworld ? "Cineworld lists calories only." : "Found it in Odeon's nutrition PDF.", writes: [],
                proposals: [proposal], model: "sample", stoppedAtStepLimit: false)
        }
        if text.contains("yoghurt"), !text.contains("greek") {
            let greek = SampleData.foods[7]
            return AssistantTurn(
                reply: "Which yoghurt was it?", writes: [],
                choices: [
                    AssistantChoice(
                        label: "Glenisk Greek style yogurt, 1 pot",
                        food: .init(id: greek.foodId, name: greek.name, brand: greek.brand, servingLabel: "1 pot (150 g)",
                                    kcal: 134, proteinG: 8.4, carbsG: 6.9, fatG: 8)),
                    AssistantChoice(
                        label: "Fage Total 0%, 1 pot",
                        food: .init(id: "sample-fage", name: "Fage Total 0%", brand: "Fage", servingLabel: "1 pot (170 g)",
                                    kcal: 97, proteinG: 17, carbsG: 5.1, fatG: 0)),
                    AssistantChoice(label: "Something else", food: nil),
                ],
                model: "sample", stoppedAtStepLimit: false)
        }
        let known: [(word: String, food: Int, count: Double)] = [
            ("toast", 0, 2), ("banana", 5, 1), ("milk", 4, 1), ("porridge", 3, 1), ("yog", 7, 1),
        ]
        let items = known.filter { text.contains($0.word) }.map { pick in
            let food = SampleData.foods[pick.food]
            return LogFoodItem(foodId: food.foodId, quantity: .serving(id: food.servings[0].servingId, count: pick.count))
        }
        guard !items.isEmpty else {
            return AssistantTurn(
                reply: "Sample mode knows toast, banana, milk, porridge and yoghurt.", writes: [], model: nil,
                stoppedAtStepLimit: false)
        }
        let meal = Meal.allCases.first { text.contains($0.rawValue) } ?? .snacks
        let result = try await logFoods(LogFoodsRequest(date: today, meal: meal, items: items))
        let left = result.days.first?.remaining?.energyKcal?.remaining ?? 0
        return AssistantTurn(
            reply: "Logged to \(meal.lowercased). You have **\(Format.kcal(left)) kcal** left today.",
            writes: [AssistantWrite(tool: .logFoods, output: result)], model: "sample", stoppedAtStepLimit: false)
    }

    func confirmProposal(_ id: String, _ body: ProposalConfirmRequest) async throws -> ProposalConfirmResult {
        try await Task.sleep(for: .milliseconds(600))
        guard let proposal = sampleProposals[id] else { throw APIError.offline }
        let result = try await quickAdd(
            QuickAddRequest(
                date: body.date, meal: body.meal, label: "\(proposal.name) (\(proposal.servingName))",
                energyKcal: proposal.kcal ?? 0, proteinG: proposal.proteinG, carbohydrateG: proposal.carbsG,
                fatG: proposal.fatG))
        return ProposalConfirmResult(foodId: nil, write: AssistantWrite(tool: .quickAdd, output: result))
    }

    func readLabel(_ photo: Data) async throws -> LabelReading? {
        try await Task.sleep(for: .seconds(1.5))
        return SampleLabel.reading
    }

    func searchFoods(_ text: String) async throws -> [Food] {
        try await Task.sleep(for: .milliseconds(150))
        if text.allSatisfy(\.isNumber) { return SampleData.foods.filter { $0.barcode == text } }
        let words = text.lowercased().split(separator: " ")
        return SampleData.foods.filter { food in
            let haystack = [food.name, food.brand ?? ""].joined(separator: " ").lowercased()
            return words.allSatisfy { haystack.contains($0) }
        }
    }

    func recentFoods() async throws -> [RecentFood] {
        SampleData.foods.prefix(4).map {
            RecentFood(food: $0, lastQuantity: $0.servings.first.map { .serving(id: $0.servingId, count: 1) } ?? .grams(100), lastLoggedAt: "")
        }
    }

    func frequentFoods() async throws -> [RecentFood] {
        try await recentFoods().reversed().map { var food = $0; food.timesLogged = 12; return food }
    }

    func foodPairings(foodId: String, date: IsoDate, meal: Meal) async throws -> FoodPairings {
        let others = SampleData.foods.filter { $0.foodId != foodId }.prefix(3)
        return FoodPairings(
            slots: 8,
            foods: others.enumerated().map { index, food in
                PairedFood(
                    food: food,
                    lastQuantity: food.servings.first.map { .serving(id: $0.servingId, count: 1) } ?? .grams(80),
                    timesPaired: 6 - index * 2)
            })
    }

    func myFoods() async throws -> [Food] { await SampleFoods.shared.myFoods() }

    func savedMeals() async throws -> [SavedMeal] { await SampleFoods.shared.savedMeals() }

    // MARK: Day building

    private func record(_ date: IsoDate, _ change: (inout [Entry]) -> Void) -> DiaryWriteResult {
        let operationId = UUID().uuidString.lowercased()
        history[operationId] = [date: entries[date] ?? []]
        var list = entries[date] ?? []
        let before = Set(list.map(\.self))
        change(&list)
        entries[date] = list
        let day = makeDay(date)
        return DiaryWriteResult(
            operationId: operationId, date: date, timeZone: day.timeZone, items: list.filter { !before.contains($0) },
            days: [DaySummary(date: date, totals: day.totals, remaining: day.remaining)])
    }

    private func makeDay(_ date: IsoDate) -> Day {
        let list = entries[date] ?? []
        var meals = DayMeals(
            breakfast: MealSection(entries: [], totals: Self.totals([])),
            lunch: MealSection(entries: [], totals: Self.totals([])),
            dinner: MealSection(entries: [], totals: Self.totals([])),
            snacks: MealSection(entries: [], totals: Self.totals([])))
        for meal in Meal.allCases {
            let mealEntries = list.filter { $0.meal == meal }
            meals[meal] = MealSection(entries: mealEntries, totals: Self.totals(mealEntries))
        }
        let totals = Self.totals(list)
        let detail = details[date] ?? (nil, nil, nil)
        let isToday = date == today
        let activity = isToday ? Activity(activeKcal: 320, basalKcal: 1650, steps: 8412, weightKg: nil) : nil
        let exercise = detail.exercise ?? activity?.activeKcal ?? 0
        let source: ExerciseSource? = detail.exercise != nil ? .manual : activity != nil ? .health : nil
        func remaining(_ key: NutrientKey) -> RemainingValue? {
            guard let target = goal[key] else { return nil }
            let total = totals.nutrients[key]
            let food = total.value ?? 0
            let unknown: Int = if case .atLeast(_, let count) = total { count } else if case .unknown(let count) = total { count } else { 0 }
            let burn = key == .energyKcal ? exercise : 0
            return RemainingValue(goal: target, food: food, exercise: burn, remaining: target - food + burn, unknownEntries: unknown)
        }
        return Day(
            date: date, timeZone: TimeZone.current.identifier, meals: meals, totals: totals, goal: goal,
            remaining: Remaining(
                energyKcal: remaining(.energyKcal), proteinG: remaining(.proteinG),
                carbohydrateG: remaining(.carbohydrateG), fatG: remaining(.fatG)),
            waterMl: detail.water, exerciseKcal: detail.exercise, notes: detail.notes,
            activity: activity, exerciseSource: source)
    }

    static func totals(_ entries: [Entry]) -> Totals {
        func summary(_ key: NutrientKey) -> TotalSummary {
            let values = entries.map { $0.nutrients[key] }
            let known = values.compactMap { $0 }
            let unknown = values.count - known.count
            if unknown == 0 { return .complete(known.reduce(0, +)) }
            if known.isEmpty { return .unknown(unknownEntries: unknown) }
            return .atLeast(known.reduce(0, +), unknownEntries: unknown)
        }
        return Totals(
            entries: entries.count,
            nutrients: NutrientTotals(
                energyKcal: summary(.energyKcal), energyKj: summary(.energyKj), fatG: summary(.fatG),
                saturatesG: summary(.saturatesG), carbohydrateG: summary(.carbohydrateG), sugarsG: summary(.sugarsG),
                fibreG: summary(.fibreG), proteinG: summary(.proteinG), saltG: summary(.saltG)))
    }
}
#endif
