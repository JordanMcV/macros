import SwiftUI

// A unit the sheet offers: one of the food's servings, the food's own basis unit, or the other one
// (grams of a food with a volume basis), which only a saved meal item keeps.
enum FoodUnit: Hashable {
    case serving(String)
    case basis
    case otherBasis

    func quantity(_ amount: Double, basis: Basis) -> Quantity {
        switch self {
        case .serving(let id): .serving(id: id, count: amount)
        case .basis: basis == .mass ? .grams(amount) : .millilitres(amount)
        case .otherBasis: basis == .mass ? .millilitres(amount) : .grams(amount)
        }
    }

    // The unit and amount the sheet starts with: the last quantity when the food still offers it,
    // else 1 of the first serving, else 100 g or ml. `keepsUnit` keeps a saved item's grams or
    // millilitres even when they are not the food's basis, as draftOptions in the web does.
    static func start(for food: Food, last: Quantity?, keepsUnit: Bool = false) -> (FoodUnit, Double) {
        switch last {
        case .serving(let id, let count) where food.servings.contains(where: { $0.servingId == id }):
            return (.serving(id), count)
        case .grams(let value) where food.basis == .mass:
            return (.basis, value)
        case .millilitres(let value) where food.basis == .volume:
            return (.basis, value)
        case .grams(let value) where keepsUnit, .millilitres(let value) where keepsUnit:
            return (.otherBasis, value)
        default:
            if let first = food.servings.first { return (.serving(first.servingId), 1) }
            return (.basis, 100)
        }
    }
}

// Logs a food to a meal, or, for the saved meal editor, picks a quantity of it.
struct FoodServingSheet: View {
    enum Purpose {
        case log(choosesMeal: Bool, onLogged: () -> Void)
        case pick(label: String, onPick: (Quantity) -> Void)
    }

    let listed: ListedFood
    let target: AddTarget
    let purpose: Purpose
    private var subtitle: String?
    private var keepsUnit = false
    @Environment(\.sheetHeightNudge) private var heightNudge
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var meal: Meal
    @State private var unit: FoodUnit = .basis
    @State private var offersOtherBasis = false
    @State private var amount = ""
    @State private var error: String?
    @State private var sending = false
    @State private var retry = WriteRetry<LogFoodsRequest>()
    @State private var pairing = PairingChoice()
    @State private var changing: PairedFood?

    init(listed: ListedFood, target: AddTarget, choosesMeal: Bool = false, onLogged: @escaping () -> Void) {
        self.listed = listed
        self.target = target
        purpose = .log(choosesMeal: choosesMeal, onLogged: onLogged)
        _meal = State(initialValue: target.meal)
    }

    init(
        listed: ListedFood, actionLabel: String, subtitle: String? = nil, keepsUnit: Bool = false,
        onPick: @escaping (Quantity) -> Void
    ) {
        self.listed = listed
        self.subtitle = subtitle
        self.keepsUnit = keepsUnit
        target = AddTarget(date: "", meal: .breakfast)
        purpose = .pick(label: actionLabel, onPick: onPick)
        _meal = State(initialValue: .breakfast)
    }

    private var food: Food { listed.food }
    private var choosesMeal: Bool {
        if case .log(true, _) = purpose { true } else { false }
    }
    private var basisLabel: String { food.basis == .mass ? "Grams" : "Millilitres" }
    private var otherBasisLabel: String { food.basis == .mass ? "Millilitres" : "Grams" }
    private var lastServing: String { food.servings.first?.servingId ?? "" }

    private var choice: Result<(Quantity, Nutrients), FoodMath.Failure> {
        guard let value = Double(amount.replacingOccurrences(of: ",", with: ".")), value > 0 else {
            return .failure(.notPositive)
        }
        let quantity = unit.quantity(value, basis: food.basis)
        return FoodMath.preview(food: food, quantity: quantity).map { (quantity, $0) }
    }

    var body: some View {
        NavigationStack {
            Form {
                if choosesMeal {
                    Section {
                        Picker("Meal", selection: $meal) {
                            ForEach(Meal.allCases) { Text($0.label).tag($0) }
                        }
                        LabeledContent("Date", value: Dates.longText(target.date))
                    }
                }
                if !food.servings.isEmpty || offersOtherBasis {
                    Section {
                        Picker("Amount by", selection: modeBinding) {
                            if !food.servings.isEmpty { Text("Serving").tag(FoodUnit.serving(lastServing)) }
                            Text(basisLabel).tag(FoodUnit.basis)
                            if offersOtherBasis { Text(otherBasisLabel).tag(FoodUnit.otherBasis) }
                        }
                        .pickerStyle(.segmented)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    }
                }
                Section {
                    if case .serving(let id) = unit {
                        Picker("Serving", selection: servingBinding(id)) {
                            ForEach(food.servings) { Text(Format.serving($0)).tag($0.servingId) }
                        }
                        CountStepperRow(text: $amount)
                    } else {
                        AmountRow(unit: (food.basis == .mass) == (unit == .basis) ? "g" : "ml", text: $amount)
                    }
                }
                Section {
                    switch choice {
                    case .success(let (_, nutrients)):
                        NutrientRows(nutrients: nutrients)
                    case .failure(let failure):
                        Text(failure.message).foregroundStyle(Color.destructive)
                    }
                } footer: {
                    if !food.qualityNotes.isEmpty {
                        Label(food.qualityNotes.joined(separator: " · "), systemImage: "exclamationmark.triangle")
                    }
                }
                if case .log = purpose {
                    PairingsSection(choice: $pairing) { changing = $0 }
                }
                if let error {
                    Section { Text(error).foregroundStyle(Color.destructive) }
                }
            }
            .listSectionSpacing(14)
            .contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle(food.name)
            .navigationSubtitle(meta)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
            .safeAreaBar(edge: .bottom) {
                Button(action: primary) {
                    Text(logLabel)
                        .font(.headline)
                        .monospacedDigit()
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .disabled(sending || (try? choice.get()) == nil)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
        .presentationDetents([.height(600 + heightNudge), .large])
        // A new meal has other foods in it, so its pairings differ; ticks start again at once, so Add
        // cannot send the last meal's ticks while the new ones load.
        .task(id: meal) {
            guard case .log = purpose else { return }
            pairing = PairingChoice()
            let pairings = try? await store.api.foodPairings(foodId: food.foodId, date: target.date, meal: meal)
            guard !Task.isCancelled else { return }
            pairing = PairingChoice(pairings: pairings)
        }
        .itemSheet($changing) { paired in
            FoodServingSheet(
                listed: ListedFood(food: paired.food, last: pairing.quantity(paired)), actionLabel: "Use this amount"
            ) { quantity in
                pairing.ticked[paired.food.foodId] = quantity
            }
        }
        .onAppear {
            let start = FoodUnit.start(for: food, last: listed.last, keepsUnit: keepsUnit)
            unit = start.0
            offersOtherBasis = start.0 == .otherBasis
            amount = Format.quantity(start.1).replacingOccurrences(of: ",", with: "")
        }
    }

    private var meta: String {
        if let subtitle { return subtitle }
        return [Format.foodMeta(food), listed.barcodeMatch ? "Barcode match" : food.loggedBefore ? "Logged before" : nil]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private var logLabel: String {
        let extra = pairing.ticked.count
        let base: String =
            switch purpose {
            case .log: extra == 0 ? "Add to \(meal.lowercased)" : "Add \(extra + 1) foods to \(meal.lowercased)"
            case .pick(let label, _): label
            }
        guard case .success(let (_, nutrients)) = choice, let energy = nutrients.energyKcal else { return base }
        guard extra > 0 else { return "\(base) · \(Format.kcal(energy)) kcal" }
        guard let more = pairing.tickedEnergy else { return base }
        return "\(base) · \(Format.kcal(energy + more)) kcal"
    }

    // A new unit starts at 1 serving or 100 g or ml.
    private var modeBinding: Binding<FoodUnit> {
        Binding(
            get: { if case .serving = unit { .serving(lastServing) } else { unit } },
            set: { mode in
                unit = mode
                if case .serving = mode { amount = "1" } else { amount = "100" }
            })
    }

    private func servingBinding(_ id: String) -> Binding<String> {
        Binding(get: { id }, set: { unit = .serving($0); amount = "1" })
    }

    private func primary() {
        guard case .success(let (quantity, _)) = choice else { return }
        switch purpose {
        case .log(_, let onLogged): log(quantity, onLogged: onLogged)
        case .pick(_, let onPick):
            dismiss()
            onPick(quantity)
        }
    }

    private func log(_ quantity: Quantity, onLogged: @escaping () -> Void) {
        sending = true
        let name = food.name
        let meal = meal
        let mealName = meal.lowercased
        let paired = pairing.items
        let added = paired.isEmpty ? name : "\(name) and \(paired.count) more"
        let body = retry.request(
            for: LogFoodsRequest(
                date: target.date, meal: meal,
                items: [LogFoodItem(foodId: food.foodId, foodRevision: food.foodRevision, quantity: quantity)] + paired))
        Task {
            error = await store.write([target.date], message: { result in
                result.items.contains { $0.revisionChanged == true }
                    ? "Added \(added) to \(mealName). Some values changed since the search."
                    : "Added \(added) to \(mealName)."
            }) {
                try await retry.send(body, store.api.logFoods)
            }
            sending = false
            if error == nil {
                dismiss()
                onLogged()
            }
        }
    }
}

// Energy and macros, with the macro colours.
struct NutrientRows: View {
    let nutrients: Nutrients

    var body: some View {
        HStack {
            Text("Energy").fontWeight(.semibold)
            Spacer()
            ValueUnit(value: nutrients.energyKcal.map(Format.kcal) ?? "unknown", unit: "kcal", font: .figure(.body, weight: .semibold))
        }
        ForEach(Format.macros, id: \.self) { key in
            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(MacroBar.color(key))
                    .frame(width: 8, height: 8)
                Text(Format.label(key)).font(.subheadline)
                Spacer()
                if let value = nutrients[key] {
                    ValueUnit(value: Format.nutrient(key, value, fixed: true), unit: "g", font: .figure(.subheadline))
                } else {
                    Text("unknown").font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
    }
}
