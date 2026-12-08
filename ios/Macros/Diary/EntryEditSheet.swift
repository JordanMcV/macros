import SwiftUI

struct EntryEditSheet: View {
    let entry: Entry
    let date: IsoDate
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var amount = ""
    @State private var meal: Meal = .breakfast
    @State private var error: String?
    @State private var sending = false

    private var initialAmount: String { entry.quantity.map { Format.quantity($0.amount).replacingOccurrences(of: ",", with: "") } ?? "" }
    private var parsedAmount: Double? { Double(amount.replacingOccurrences(of: ",", with: ".")) }
    private var invalid: Bool { entry.quantity != nil && !((parsedAmount ?? 0) > 0) }
    private var unchanged: Bool { amount == initialAmount && meal == entry.meal }

    private var newQuantity: Quantity? {
        guard let quantity = entry.quantity, amount != initialAmount, let value = parsedAmount, value > 0 else { return nil }
        return quantity.with(amount: value)
    }

    private var previewEnergy: Double? {
        guard let old = entry.quantity, let new = newQuantity else { return entry.nutrients.energyKcal }
        return FoodMath.rescale(entry.nutrients, from: old, to: new)?.energyKcal
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if let quantity = entry.quantity {
                        amountRow(quantity)
                    }
                    Picker("Meal", selection: $meal) {
                        ForEach(Meal.allCases) { Text($0.label).tag($0) }
                    }
                    HStack {
                        Text("Energy")
                        Spacer()
                        ValueUnit(value: previewEnergy.map(Format.kcal) ?? "?", unit: "kcal", font: .figure(.body))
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
            .navigationTitle(entry.foodLabel)
            .navigationSubtitle("\(entry.meal.label) · \(Format.client(entry.client))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }
                        .buttonStyle(.glassProminent)
                        .disabled(unchanged || invalid || sending)
                }
            }
        }
        .presentationDetents([.height(460), .large])
        .onAppear {
            amount = initialAmount
            meal = entry.meal
        }
    }

    @ViewBuilder private func amountRow(_ quantity: Quantity) -> some View {
        switch quantity {
        case .serving:
            CountStepperRow(label: "Servings of \(entry.servingLabel ?? "the serving")", text: $amount)
        case .grams, .millilitres:
            AmountRow(unit: quantity.isGrams ? "g" : "ml", text: $amount)
        }
    }

    private func save() {
        sending = true
        let body = UpdateEntryRequest(
            entryId: entry.entryId, version: entry.version, quantity: newQuantity,
            meal: meal != entry.meal ? meal : nil)
        let label = entry.foodLabel
        Task {
            error = await store.write([date], message: { _ in "Updated \(label)." }) {
                try await store.api.updateEntry(body)
            }
            sending = false
            if error == nil { dismiss() }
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
            if error == nil { dismiss() }
        }
    }
}

extension Quantity {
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
