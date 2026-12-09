import SwiftUI

struct SavedMealRow: View {
    let savedMeal: SavedMeal

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(savedMeal.name).lineLimit(2)
                Text(SavedMealText.summary(savedMeal.totals))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if savedMeal.totals.unavailableItems > 0 {
                    Label(
                        "Cannot log: \(SavedMealText.items(savedMeal.totals.unavailableItems)) unavailable",
                        systemImage: "exclamationmark.triangle"
                    )
                    .font(.caption)
                    .foregroundStyle(Color.destructive)
                }
            }
            Spacer(minLength: 8)
            SavedMealText.energy(savedMeal.totals)
            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.tertiary)
        }
        .contentShape(.rect)
    }
}

enum SavedMealText {
    static func items(_ count: Int) -> String { "\(count) \(count == 1 ? "item" : "items")" }

    // "4 items · P at least 14 g · C 73 g · F 18 g"
    static func summary(_ totals: PreviewTotals) -> String {
        let macros: [(String, PreviewTotal)] = [
            ("P", totals.nutrients.proteinG), ("C", totals.nutrients.carbohydrateG), ("F", totals.nutrients.fatG),
        ]
        let parts = macros.map { short, total -> String in
            switch total {
            case .unknown: "\(short) unknown"
            case .complete(let value): "\(short) \(Format.number(value, decimals: 0)) g"
            case .atLeast(let value): "\(short) at least \(Format.number(value, decimals: 0)) g"
            }
        }
        return ([items(totals.items)] + parts).joined(separator: " · ")
    }

    @ViewBuilder static func energy(_ totals: PreviewTotals) -> some View {
        switch totals.nutrients.energyKcal {
        case .unknown: Text("unknown").font(.callout).foregroundStyle(.secondary)
        case .complete(let value): ValueUnit(value: Format.kcal(value), unit: "kcal")
        case .atLeast(let value): ValueUnit(value: "≥ \(Format.kcal(value))", unit: "kcal")
        }
    }
}

struct SavedMealSheet: View {
    let target: AddTarget
    let onLogged: () -> Void
    // After an edit or a delete, so Add food lists the saved meals again.
    let onChanged: () -> Void
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var savedMeal: SavedMeal
    @State private var editing = false
    @State private var error: String?
    @State private var sending = false
    @State private var retry = WriteRetry<LogSavedMealRequest>()

    init(savedMeal: SavedMeal, target: AddTarget, onLogged: @escaping () -> Void, onChanged: @escaping () -> Void = {}) {
        _savedMeal = State(initialValue: savedMeal)
        self.target = target
        self.onLogged = onLogged
        self.onChanged = onChanged
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(savedMeal.items) { item in
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.foodLabel)
                                Text(Format.quantity(of: item.quantity, servingLabel: item.servingLabel, conversion: item.conversion))
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                if item.unavailable != nil {
                                    Text("This food is no longer in the food database, so it cannot be logged.")
                                        .font(.caption)
                                        .foregroundStyle(Color.destructive)
                                }
                            }
                            Spacer()
                            ValueUnit(value: item.nutrients?.energyKcal.map(Format.kcal) ?? "?", unit: "kcal")
                        }
                    }
                }
                Section {
                    PreviewRows(totals: savedMeal.totals)
                } footer: {
                    Text("Totals use current food data.")
                }
                if let error {
                    Section { Text(error).foregroundStyle(Color.destructive) }
                }
            }
            .listSectionSpacing(14)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle(savedMeal.name)
            .navigationSubtitle(SavedMealText.items(savedMeal.items.count))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("Edit") { editing = true }
                }
            }
            .navigationDestination(isPresented: $editing) {
                SavedMealEditor(savedMealId: savedMeal.savedMealId) { saved in
                    savedMeal = saved
                    error = nil
                    onChanged()
                } onDeleted: {
                    onChanged()
                    dismiss()
                }
            }
            .safeAreaBar(edge: .bottom) {
                Button(action: log) {
                    Text(logLabel)
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .disabled(!savedMeal.loggable || sending)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var logLabel: String {
        let base = "Log to \(target.meal.lowercased)"
        if case .complete(let value) = savedMeal.totals.nutrients.energyKcal { return "\(base) · \(Format.kcal(value)) kcal" }
        return base
    }

    private func log() {
        sending = true
        let meal = savedMeal
        let body = retry.request(
            for: LogSavedMealRequest(
                savedMealId: meal.savedMealId, version: meal.version, date: target.date, diaryMeal: target.meal))
        Task {
            error = await store.write([target.date], message: { result in
                "Logged \(meal.name), \(SavedMealText.items(result.items.count))."
            }) {
                try await retry.send(body, store.api.logSavedMeal)
            }
            sending = false
            if error == nil {
                dismiss()
                onLogged()
            }
        }
    }
}

struct PreviewRows: View {
    let totals: PreviewTotals

    var body: some View {
        let rows: [(NutrientKey, PreviewTotal)] = [
            (.energyKcal, totals.nutrients.energyKcal), (.proteinG, totals.nutrients.proteinG),
            (.carbohydrateG, totals.nutrients.carbohydrateG), (.fatG, totals.nutrients.fatG),
        ]
        ForEach(rows, id: \.0) { key, total in
            HStack(spacing: 8) {
                if key != .energyKcal {
                    RoundedRectangle(cornerRadius: 2).fill(MacroBar.color(key)).frame(width: 8, height: 8)
                }
                Text(Format.label(key)).fontWeight(key == .energyKcal ? .semibold : .regular)
                Spacer()
                switch total {
                case .unknown: Text("unknown").foregroundStyle(.secondary)
                case .complete(let value): ValueUnit(value: Format.nutrient(key, value, fixed: true), unit: Format.unit(key))
                case .atLeast(let value): ValueUnit(value: "≥ \(Format.nutrient(key, value, fixed: true))", unit: Format.unit(key))
                }
            }
        }
    }
}
