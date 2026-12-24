import SwiftUI

// The editor's values on top of the entry it started from. After a version conflict it moves onto
// the latest entry and keeps what the user changed.
struct EntryDraft: Equatable {
    private(set) var base: Entry
    var amount: String
    var meal: Meal
    // Set for a quick add, which has no amount.
    var quick: QuickAddDraft?

    init(_ entry: Entry) {
        base = entry
        amount = Self.amountText(entry)
        meal = entry.meal
        quick = entry.quantity == nil ? QuickAddDraft(entry) : nil
    }

    private static func amountText(_ entry: Entry) -> String {
        entry.quantity.map { Format.quantity($0.amount).replacingOccurrences(of: ",", with: "") } ?? ""
    }

    private var parsedAmount: Double? { Double(amount.replacingOccurrences(of: ",", with: ".")) }
    var invalid: Bool { quick.map(\.invalid) ?? !((parsedAmount ?? 0) > 0) }
    var unchanged: Bool { amount == Self.amountText(base) && meal == base.meal && quick?.change == nil }

    var newQuantity: Quantity? {
        guard let quantity = base.quantity, amount != Self.amountText(base), let value = parsedAmount, value > 0 else {
            return nil
        }
        return quantity.with(amount: value)
    }

    var previewEnergy: Double? {
        guard let old = base.quantity, let new = newQuantity else { return base.nutrients.energyKcal }
        return FoodMath.rescale(base.nutrients, from: old, to: new)?.energyKcal
    }

    var request: UpdateEntryRequest {
        UpdateEntryRequest(
            entryId: base.entryId, version: base.version, quantity: newQuantity, quickAdd: quick?.change,
            meal: meal != base.meal ? meal : nil)
    }

    mutating func rebase(on latest: Entry) {
        // A typed amount stays only while it still means the same unit.
        let keepAmount = amount != Self.amountText(base) && latest.quantity?.sameUnit(as: base.quantity) == true
        let keepMeal = meal != base.meal
        base = latest
        if !keepAmount { amount = Self.amountText(latest) }
        if !keepMeal { meal = latest.meal }
        quick?.rebase(on: latest)
    }
}

struct EntryEditSheet: View {
    let date: IsoDate
    @Environment(\.sheetHeightNudge) private var heightNudge
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var draft: EntryDraft
    @State private var error: String?
    @State private var sending = false
    @State private var gone = false

    init(entry: Entry, date: IsoDate) {
        self.date = date
        _draft = State(initialValue: EntryDraft(entry))
    }

    private var entry: Entry { draft.base }

    var body: some View {
        NavigationStack {
            Form {
                if let quick = Binding($draft.quick) {
                    QuickAddFields(draft: quick) { mealPicker }
                } else {
                    Section {
                        if let quantity = entry.quantity {
                            amountRow(quantity)
                        }
                        mealPicker
                        HStack {
                            Text("Energy")
                            Spacer()
                            ValueUnit(value: draft.previewEnergy.map(Format.kcal) ?? "?", unit: "kcal", font: .figure(.body))
                        }
                    }
                }
                if let error {
                    Section { Text(error).foregroundStyle(Color.destructive) }
                }
                Section {
                    Button(role: .destructive) {
                        delete()
                    } label: {
                        Label("Delete entry", systemImage: "trash")
                            .frame(maxWidth: .infinity)
                    }
                    .foregroundStyle(Color.destructive)
                    .disabled(sending)
                }
            }
            .listSectionSpacing(14)
            .contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle(draft.quick == nil ? entry.foodLabel : "Edit quick add")
            .navigationSubtitle(draft.quick == nil ? "\(entry.meal.label) · \(Format.client(entry.client))" : "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                        .buttonStyle(.glassProminent)
                        .disabled(draft.unchanged || draft.invalid || sending || gone)
                }
            }
        }
        .presentationDetents([.height((draft.quick == nil ? 460 : 600) + heightNudge), .large])
    }

    private var mealPicker: some View {
        Picker("Meal", selection: $draft.meal) {
            ForEach(Meal.allCases) { Text($0.label).tag($0) }
        }
    }

    @ViewBuilder private func amountRow(_ quantity: Quantity) -> some View {
        switch quantity {
        case .serving:
            CountStepperRow(label: "Servings of \(entry.servingLabel ?? "the serving")", text: $draft.amount)
        case .grams, .millilitres:
            AmountRow(unit: quantity.isGrams ? "g" : "ml", text: $draft.amount)
        }
    }

    private func save() {
        sending = true
        let body = draft.request
        let label = body.quickAdd?.label ?? entry.foodLabel
        Task {
            error = await store.write([date], message: { _ in "Updated \(label)." }) {
                try await store.api.updateEntry(body)
            }
            sending = false
            if error == nil {
                dismiss()
            } else {
                followReload()
            }
        }
    }

    private func delete() {
        sending = true
        let label = entry.foodLabel
        let id = entry.entryId
        Task {
            error = await store.write([date], message: { _ in "Deleted \(label)." }) {
                try await store.api.deleteEntries(DeleteEntriesRequest(entryIds: [id]))
            }
            sending = false
            if error == nil { dismiss() } else { followReload() }
        }
    }

    // A failed write reloads the day when the entry changed elsewhere. The editor then edits the
    // latest version, or says the entry is no longer on this day.
    private func followReload() {
        let latest = store.days[date]?.meals.all.first { $0.entryId == entry.entryId }
        if let latest {
            if latest.version != entry.version { draft.rebase(on: latest) }
        } else if store.days[date] != nil {
            gone = true
            error = "This entry was deleted or moved to another day. Close the editor to see the diary."
        }
    }
}

extension Quantity {
    func sameUnit(as other: Quantity?) -> Bool {
        switch (self, other) {
        case (.grams, .grams?), (.millilitres, .millilitres?): true
        case (.serving(let a, _), .serving(let b, _)?): a == b
        default: false
        }
    }

    var isGrams: Bool {
        if case .grams = self { return true }
        return false
    }
}

// A count of servings in half steps, from 0.5 to 50. Typed values may fall outside the steps.
struct CountStepperRow: View {
    var label = "Count"
    @Binding var text: String

    private var count: Double { Double(text.replacingOccurrences(of: ",", with: ".")) ?? 0 }

    var body: some View {
        HStack(spacing: 12) {
            Text(label).lineLimit(1)
            Spacer()
            TextField("Count", text: $text)
                .keyboardType(.decimalPad)
                .multilineTextAlignment(.trailing)
                .font(.figure(.body))
                .frame(width: 56)
                .padding(.vertical, 6)
                .padding(.horizontal, 8)
                .background(Color.track, in: .rect(cornerRadius: 8))
            Stepper(label, value: stepValue, in: 0.5...50, step: 0.5)
                .labelsHidden()
                .fixedSize()
        }
    }

    // The stepper moves in half steps from whatever was typed.
    private var stepValue: Binding<Double> {
        Binding(
            get: { count },
            set: { text = Format.quantity(max(0.5, ($0 * 2).rounded() / 2)) })
    }
}

struct AmountRow: View {
    let unit: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: 8) {
            Text("Amount")
            Spacer()
            TextField("Amount", text: $text)
                .keyboardType(.decimalPad)
                .multilineTextAlignment(.trailing)
                .font(.figure(.body))
                .frame(width: 90)
                .padding(.vertical, 6)
                .padding(.horizontal, 8)
                .background(Color.track, in: .rect(cornerRadius: 8))
                .accessibilityLabel("Amount in \(unit == "g" ? "grams" : "millilitres")")
            Text(unit).foregroundStyle(.secondary)
        }
    }
}
