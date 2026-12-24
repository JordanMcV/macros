import SwiftUI

let waterStepMl = 250.0

// Water and notes, as in the web day view, and the supplements.
struct DayFooterView: View {
    let day: Day
    let onSupplements: () -> Void
    @Environment(DiaryStore.self) private var store
    @State private var notes = ""
    @State private var busy = false
    @FocusState private var notesFocused: Bool

    var body: some View {
        Section {
            HStack(spacing: 12) {
                Text("Water")
                Spacer()
                Text(Format.ml(day.waterMl ?? 0))
                    .font(.figure(.callout))
                    .contentTransition(.numericText())
                Button("+ \(Format.number(waterStepMl, decimals: 0)) ml") {
                    send(SetDayRequest(date: day.date, waterMl: (day.waterMl ?? 0) + waterStepMl)) {
                        "Water \(Format.ml($0 + waterStepMl))."
                    }
                }
                .buttonStyle(.glass)
                .disabled(busy)
                .accessibilityLabel("Add \(Format.number(waterStepMl, decimals: 0)) ml water")
            }
            .contextMenu {
                if (day.waterMl ?? 0) >= waterStepMl {
                    Button("Remove \(Format.number(waterStepMl, decimals: 0)) ml", systemImage: "minus") {
                        send(SetDayRequest(date: day.date, waterMl: (day.waterMl ?? 0) - waterStepMl)) {
                            "Water \(Format.ml($0 - waterStepMl))."
                        }
                    }
                }
            }
            SupplementsRow(date: day.date, onOpen: onSupplements)
        }
        Section {
            TextField("Notes", text: $notes, axis: .vertical)
                .lineLimit(2...8)
                .focused($notesFocused)
                .onSubmit(saveNotes)
                .onChange(of: notesFocused) { _, focused in
                    if !focused { saveNotes() }
                }
        } header: {
            Text("Notes")
        } footer: {
            if store.failedNotes.contains(day.date) {
                Text("Not saved.").foregroundStyle(Color.destructive)
            }
        }
        .onAppear {
            notes = store.unsavedNotes[day.date] ?? day.notes ?? ""
        }
    }

    private func send(_ body: SetDayRequest, message: (Double) -> String) {
        busy = true
        let text = message(day.waterMl ?? 0)
        Task {
            await store.setDay(body, message: text)
            busy = false
        }
    }

    private func saveNotes() {
        let text = notes
        let date = day.date
        Task { await store.saveNotes(text, date: date) }
    }
}
