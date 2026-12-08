import SwiftUI

struct QuickAddSheet: View {
    let target: AddTarget
    var onDone: () -> Void = {}
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var label = ""
    @State private var energy = ""
    @State private var error: String?
    @State private var sending = false
    @State private var retry = WriteRetry<QuickAddRequest>()
    @FocusState private var labelFocused: Bool

    private var energyValue: Double? { Double(energy.replacingOccurrences(of: ",", with: ".")) }
    private var valid: Bool {
        !label.trimmingCharacters(in: .whitespaces).isEmpty && (energyValue ?? -1) >= 0 && (energyValue ?? 0) <= 10_000
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack {
                        Text("Label")
                        TextField("Required", text: $label)
                            .multilineTextAlignment(.trailing)
                            .focused($labelFocused)
                            .onChange(of: label) { _, value in label = String(value.prefix(100)) }
                    }
                    HStack(spacing: 8) {
                        Text("Energy")
                        TextField("0", text: $energy)
                            .keyboardType(.decimalPad)
                            .multilineTextAlignment(.trailing)
                            .font(.figure(.body))
                        Text("kcal").foregroundStyle(.secondary)
                    }
                }
                if let error {
                    Section { Text(error).foregroundStyle(Color.destructive) }
                }
            }
            .contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle("Quick add")
            .navigationSubtitle("\(target.meal.label) · \(Dates.longText(target.date))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
            .safeAreaBar(edge: .bottom) {
                Button(action: submit) {
                    Text("Quick add to \(target.meal.lowercased)")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .disabled(!valid || sending)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
        .presentationDetents([.height(380)])
        .onAppear { labelFocused = true }
    }

    private func submit() {
        guard valid, let energyValue else { return }
        sending = true
        let body = retry.request(
            for: QuickAddRequest(
                date: target.date, meal: target.meal, label: label.trimmingCharacters(in: .whitespaces),
                energyKcal: energyValue))
        let mealName = target.meal.lowercased
        Task {
            error = await store.write([target.date], message: { _ in "Quick added \(body.label) to \(mealName)." }) {
                try await retry.send(body, store.api.quickAdd)
            }
            sending = false
            if error == nil {
                dismiss()
                onDone()
            }
        }
    }
}
