import SwiftUI

// A unit the sheet offers: one of the food's servings, or the food's own basis unit.
enum FoodUnit: Hashable {
    case serving(String)
    case basis

    func quantity(_ amount: Double, basis: Basis) -> Quantity {
        switch self {
        case .serving(let id): .serving(id: id, count: amount)
        case .basis: basis == .mass ? .grams(amount) : .millilitres(amount)
        }
    }

    // The unit and amount the sheet starts with: the last quantity when the food still offers it,
    // else 1 of the first serving, else 100 g or ml.
    static func start(for food: Food, last: Quantity?) -> (FoodUnit, Double) {
        switch last {
        case .serving(let id, let count) where food.servings.contains(where: { $0.servingId == id }):
            return (.serving(id), count)
        case .grams(let value) where food.basis == .mass:
            return (.basis, value)
        case .millilitres(let value) where food.basis == .volume:
            return (.basis, value)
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
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var meal: Meal
    @State private var unit: FoodUnit = .basis
    @State private var amount = ""
    @State private var error: String?
    @State private var sending = false
    @State private var retry = WriteRetry<LogFoodsRequest>()

    init(listed: ListedFood, target: AddTarget, choosesMeal: Bool = false, onLogged: @escaping () -> Void) {
        self.listed = listed
        self.target = target
        purpose = .log(choosesMeal: choosesMeal, onLogged: onLogged)
        _meal = State(initialValue: target.meal)
    }

    init(listed: ListedFood, actionLabel: String, subtitle: String? = nil, onPick: @escaping (Quantity) -> Void) {
        self.listed = listed
        self.subtitle = subtitle
        target = AddTarget(date: "", meal: .breakfast)
        purpose = .pick(label: actionLabel, onPick: onPick)
        _meal = State(initialValue: .breakfast)
    }

    private var food: Food { listed.food }
    private var choosesMeal: Bool {
        if case .log(true, _) = purpose { true } else { false }
    }
    private var basisLabel: String { food.basis == .mass ? "Grams" : "Millilitres" }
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
                if !food.servings.isEmpty {
                    Section {
                        Picker("Amount by", selection: modeBinding) {
                            Text("Serving").tag(true)
                            Text(basisLabel).tag(false)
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
                        AmountRow(unit: food.basis == .mass ? "g" : "ml", text: $amount)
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
        .presentationDetents([.height(600), .large])
        .onAppear {
            let start = FoodUnit.start(for: food, last: listed.last)
            unit = start.0
            amount = Format.quantity(start.1).replacingOccurrences(of: ",", with: "")
        }
    }

    private var meta: String {
        if let subtitle { return subtitle }
        return [Format.foodMeta(food), listed.barcodeMatch ? "Barcode match" : food.loggedBefore ? "Logged before" : nil]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private var logLabel: String {
        let base: String =
            switch purpose {
            case .log: "Add to \(meal.lowercased)"
            case .pick(let label, _): label
            }
        guard case .success(let (_, nutrients)) = choice, let energy = nutrients.energyKcal else { return base }
        return "\(base) · \(Format.kcal(energy)) kcal"
    }

    // A new unit starts at 1 serving or 100 g or ml.
    private var modeBinding: Binding<Bool> {
        Binding(
            get: { if case .serving = unit { true } else { false } },
            set: { serving in
                unit = serving ? .serving(lastServing) : .basis
                amount = serving ? "1" : "100"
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
        let body = retry.request(
            for: LogFoodsRequest(
                date: target.date, meal: meal,
                items: [LogFoodItem(foodId: food.foodId, foodRevision: food.foodRevision, quantity: quantity)]))
        Task {
            error = await store.write([target.date], message: { result in
                result.items.contains { $0.revisionChanged == true }
                    ? "Added \(name) to \(mealName). Its values changed since the search."
                    : "Added \(name) to \(mealName)."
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
