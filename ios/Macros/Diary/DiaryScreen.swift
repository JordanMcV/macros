import SwiftUI

struct DiaryScreen: View {
    @Environment(DiaryStore.self) private var store
    @Environment(\.openSettings) private var openSettings
    @State private var choosingDate = false

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            DayContent(date: store.selectedDate)
                .id(store.selectedDate)
                .navigationTitle(Dates.weekdayName(store.selectedDate))
                .navigationSubtitle(Dates.dayMonthText(store.selectedDate))
                .navigationBarTitleDisplayMode(.large)
                .toolbar {
                    ToolbarItemGroup(placement: .topBarLeading) {
                        Button("Previous day", systemImage: "chevron.left") { page(-1) }
                        Button("Next day", systemImage: "chevron.right") { page(1) }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Today") { store.selectedDate = store.todayDate }
                            .disabled(store.selectedDate == store.todayDate)
                    }
                    ToolbarSpacer(.fixed, placement: .topBarTrailing)
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Pick a date", systemImage: "calendar") { choosingDate = true }
                    }
                    ToolbarSpacer(.fixed, placement: .topBarTrailing)
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Settings", systemImage: "gearshape", action: openSettings)
                    }
                }
                .sheet(isPresented: $choosingDate) {
                    DatePickerSheet(date: store.selectedDate) { store.selectedDate = $0 }
                }
        }
    }

    private func page(_ days: Int) {
        store.selectedDate = Dates.addDays(store.selectedDate, days)
    }
}

struct DatePickerSheet: View {
    let date: IsoDate
    let onPick: (IsoDate) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var picked = Date.now

    var body: some View {
        NavigationStack {
            DatePicker("Date", selection: $picked, displayedComponents: .date)
                .datePickerStyle(.graphical)
                .padding(.horizontal)
                .navigationTitle("Choose a date")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close", systemImage: "xmark") { dismiss() }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Go", systemImage: "checkmark") {
                            onPick(Dates.isoFromPicker(picked))
                            dismiss()
                        }
                    }
                }
        }
        .presentationDetents([.medium])
        .onAppear { picked = Dates.pickerDate(date) }
    }
}
