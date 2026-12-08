import SwiftUI

enum MealAction: Hashable {
    case quickAdd, copyFrom, copyTo, addToSaved, removeAll
}

struct MealActionTarget: Identifiable, Hashable {
    let day: Day
    let meal: Meal
    let action: MealAction

    var id: String { "\(day.date)-\(meal.rawValue)-\(action)" }
}

// MAX_DELETE_ENTRIES in shared/src/mcp/common.ts: Remove all is one operation, so one undo.
let deleteLimit = 50

struct MealMenu: View {
    let meal: Meal
    let empty: Bool
    let tooMany: Bool
    let onAction: (MealAction) -> Void

    var body: some View {
        Menu {
            Button("Quick add", systemImage: "bolt") { onAction(.quickAdd) }
            Button("Copy from a date", systemImage: "arrow.down.doc") { onAction(.copyFrom) }
            Button("Copy to a date", systemImage: "arrow.up.doc") { onAction(.copyTo) }
                .disabled(empty)
            Button("Add to Saved meals", systemImage: "star") { onAction(.addToSaved) }
                .disabled(empty)
            Section(tooMany ? "Remove all works for up to \(deleteLimit) entries." : "") {
                Button("Remove all", systemImage: "trash", role: .destructive) { onAction(.removeAll) }
                    .disabled(empty || tooMany)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: 44, height: 36)
                .contentShape(.rect)
        }
        .accessibilityLabel("\(meal.label) options")
    }
}

extension View {
    func mealActionSheets(_ target: Binding<MealActionTarget?>) -> some View {
        modifier(MealActionSheets(target: target))
    }
}

private struct MealActionSheets: ViewModifier {
    @Binding var target: MealActionTarget?
    @Environment(DiaryStore.self) private var store
    @State private var savedMealName = ""

    private func binding(_ action: MealAction) -> Binding<MealActionTarget?> {
        Binding(
            get: { target?.action == action ? target : nil },
            set: { if $0 == nil { target = nil } })
    }

    private func isPresented(_ action: MealAction) -> Binding<Bool> {
        Binding(get: { target?.action == action }, set: { if !$0 { target = nil } })
    }

    func body(content: Content) -> some View {
        content
            .sheet(item: binding(.quickAdd)) { target in
                QuickAddSheet(target: AddTarget(date: target.day.date, meal: target.meal)) { self.target = nil }
            }
            .sheet(item: binding(.copyFrom)) { target in
                CopyMealSheet(day: target.day, meal: target.meal, direction: .from)
            }
            .sheet(item: binding(.copyTo)) { target in
                CopyMealSheet(day: target.day, meal: target.meal, direction: .to)
            }
            .alert("Add to Saved meals", isPresented: isPresented(.addToSaved), presenting: target) { target in
                TextField("Name", text: $savedMealName)
                Button("Cancel", role: .cancel) {}
                Button("Save") { save(target) }
            } message: { target in
                Text("Saves the foods of \(target.meal.lowercased) as a saved meal. Quick adds are left out.")
            }
            .confirmationDialog(
                removeAllTitle, isPresented: isPresented(.removeAll), titleVisibility: .visible, presenting: target
            ) { target in
                Button("Remove all", role: .destructive) { removeAll(target) }
            } message: { _ in
                Text("You can undo this afterwards.")
            }
            .onChange(of: target) { _, new in
                if let new, new.action == .addToSaved { savedMealName = defaultName(new) }
            }
    }

    private var removeAllTitle: String {
        guard let target else { return "Remove all" }
        return "Remove all \(Format.entries(target.day.meals[target.meal].entries.count)) from \(target.meal.lowercased)?"
    }

    // "Lunch, 31 Oct"
    private func defaultName(_ target: MealActionTarget) -> String {
        let short = Dates.shortText(target.day.date).split(separator: " ").dropFirst().joined(separator: " ")
        return "\(target.meal.label), \(short)"
    }

    private func save(_ target: MealActionTarget) {
        let name = savedMealName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        Task {
            do {
                let result = try await store.api.createSavedMeal(
                    CreateSavedMealRequest(name: String(name.prefix(100)), fromDate: target.day.date, diaryMeal: target.meal))
                let skipped = result.quickAddEntryIds.count
                store.toasts.show(
                    skipped == 0 ? "Saved \(result.savedMeal.name)." : "Saved \(result.savedMeal.name). Quick adds were left out.")
            } catch {
                store.toasts.show(ErrorText.describe(error), isError: true)
            }
        }
    }

    private func removeAll(_ target: MealActionTarget) {
        let entries = target.day.meals[target.meal].entries
        Task {
            await store.write([target.day.date], message: { _ in
                "Removed \(Format.entries(entries.count)) from \(target.meal.lowercased)."
            }) {
                try await store.api.deleteEntries(DeleteEntriesRequest(entryIds: entries.map(\.entryId)))
            }
        }
    }
}

struct CopyMealSheet: View {
    enum Direction { case from, to }

    let day: Day
    let meal: Meal
    let direction: Direction
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var other = Date.now
    @State private var error: String?
    @State private var sending = false

    private var otherDate: IsoDate { Dates.isoFromPicker(other) }

    var body: some View {
        NavigationStack {
            Form {
                DatePicker(
                    direction == .from ? "Copy \(meal.lowercased) from" : "Copy \(meal.lowercased) to",
                    selection: $other, displayedComponents: .date)
                if let error {
                    Text(error).foregroundStyle(Color.destructive)
                }
            }
            .navigationTitle(direction == .from ? "Copy from a date" : "Copy to a date")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Copy", systemImage: "checkmark") { copy() }
                        .disabled(otherDate == day.date || sending)
                }
            }
        }
        .presentationDetents([.height(260)])
        .onAppear { other = Dates.pickerDate(Dates.addDays(day.date, direction == .from ? -1 : 1)) }
    }

    private func copy() {
        let from = direction == .from ? otherDate : day.date
        let to = direction == .from ? day.date : otherDate
        let mealName = meal.lowercased
        sending = true
        Task {
            error = await store.write([from, to], message: { result in
                result.items.isEmpty
                    ? "There was nothing to copy in \(mealName) on \(Dates.shortText(from))."
                    : "Copied \(Format.entries(result.items.count)) to \(mealName) on \(Dates.shortText(to))."
            }) {
                try await store.api.copyMeal(CopyMealRequest(fromDate: from, toDate: to, meal: meal, toMeal: meal))
            }
            sending = false
            if error == nil { dismiss() }
        }
    }
}
