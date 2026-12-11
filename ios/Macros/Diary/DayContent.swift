import SwiftUI

struct DayContent: View {
    let date: IsoDate
    @Environment(DiaryStore.self) private var store
    @State private var editing: Entry?
    @State private var mealAction: MealActionTarget?
    @State private var deleting: Entry?
    @State private var rowFrames = RowFrames()
    @State private var showsGoals = false

    var body: some View {
        Group {
            if let day = store.days[date] {
                list(day)
            } else if let error = store.loadErrors[date] {
                LoadFailure(error: error) { Task { await store.load(date) } }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.appBackground)
        .task(id: date) {
            await store.load(date)
            #if DEBUG
            if SampleScreen.current == .editEntry { editing = store.days[date]?.meals.dinner.entries.first }
            #endif
        }
        .refreshable { await store.load(date) }
        .simultaneousGesture(
            DragGesture(minimumDistance: 30, coordinateSpace: .global).onEnded { value in
                let dx = value.translation.width
                guard abs(dx) > 90, abs(dx) > abs(value.translation.height) * 2 else { return }
                // A swipe that starts on an entry opens its Delete action, not the next day.
                guard !rowFrames.containsRow(atY: value.startLocation.y) else { return }
                withAnimation { store.selectedDate = Dates.addDays(date, dx < 0 ? 1 : -1) }
            }
        )
        .sheet(item: $editing) { entry in
            EntryEditSheet(entry: entry, date: date)
        }
        .mealActionSheets($mealAction)
        .navigationDestination(isPresented: $showsGoals) { GoalsScreen() }
    }

    private func delete(_ entry: Entry) {
        let label = entry.foodLabel
        Task {
            if let error = await store.write([date], message: { _ in "Deleted \(label)." }, {
                try await store.api.deleteEntries(DeleteEntriesRequest(entryIds: [entry.entryId]))
            }) {
                store.toasts.show(error, isError: true)
            }
        }
    }

    private func list(_ day: Day) -> some View {
        ScrollViewReader { proxy in
        List {
            if store.loadErrors[date] != nil {
                Section { OfflineBanner { Task { await store.load(date) } } }
            }
            Section {
                DaySummaryView(day: day) { showsGoals = true }
            }
            ActivitySection(day: day)
            ForEach(Meal.allCases) { meal in
                MealSectionView(
                    day: day, meal: meal,
                    onEdit: { editing = $0 },
                    deleting: $deleting,
                    onDelete: delete,
                    rowFrames: rowFrames,
                    onAction: { mealAction = MealActionTarget(day: day, meal: meal, action: $0) },
                    onAdd: { store.addTarget = AddTarget(date: day.date, meal: meal) })
            }
            DayFooterView(day: day)
            Color.clear.frame(height: 1).id("end").listRowBackground(Color.clear)
        }
        .task {
            #if DEBUG
            if SampleScreen.current == .dayEnd {
                try? await Task.sleep(for: .milliseconds(300))
                proxy.scrollTo("end", anchor: .bottom)
            }
            #endif
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(20)
        .scrollContentBackground(.hidden)
        .contentMargins(.bottom, 24, for: .scrollContent)
        }
    }
}

// The on-screen frames of the entry rows. A plain class, so scrolling does not redraw the day.
final class RowFrames {
    var frames: [String: CGRect] = [:]

    func containsRow(atY y: CGFloat) -> Bool {
        frames.values.contains { y >= $0.minY && y <= $0.maxY }
    }
}

struct ActivitySection: View {
    let day: Day
    @Environment(DiaryStore.self) private var store
    @State private var editingExercise = false
    @State private var exerciseText = ""

    private var exercise: Double { day.exerciseKcal ?? day.activity?.activeKcal ?? 0 }

    var body: some View {
        Section {
            Button {
                exerciseText = Format.kcal(exercise).replacingOccurrences(of: ",", with: "")
                editingExercise = true
            } label: {
                HStack(spacing: 8) {
                    Text("Exercise").foregroundStyle(.primary)
                    Spacer()
                    if day.exerciseSource == .health {
                        Label("Health", systemImage: "heart.fill")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .labelIconToTitleSpacing(4)
                            .symbolRenderingMode(.multicolor)
                    }
                    ValueUnit(value: Format.kcal(exercise), unit: "kcal")
                }
                .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
            }
            .buttonStyle(.plain)
            .accessibilityHint("Changes the exercise calories")
            if let steps = day.activity?.steps {
                HStack {
                    Text("Steps")
                    Spacer()
                    Text(Format.number(steps, decimals: 0))
                        .font(.figure(.callout))
                }
            }
        }
        .alert("Exercise", isPresented: $editingExercise) {
            TextField("kcal", text: $exerciseText)
                .keyboardType(.numberPad)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                guard let value = Double(exerciseText), value >= 0, value <= 10_000 else { return }
                Task {
                    await store.setDay(
                        SetDayRequest(date: day.date, exerciseKcal: .set(value)), message: "Exercise saved.")
                }
            }
            if day.exerciseKcal != nil {
                Button("Use Apple Health") {
                    Task {
                        await store.setDay(
                            SetDayRequest(date: day.date, exerciseKcal: .clear), message: "Exercise uses Apple Health.")
                    }
                }
            }
        } message: {
            Text("Calories burned, in kcal. A value you enter here wins over Apple Health.")
        }
    }
}

struct MealSectionView: View {
    let day: Day
    let meal: Meal
    let onEdit: (Entry) -> Void
    @Binding var deleting: Entry?
    let onDelete: (Entry) -> Void
    let rowFrames: RowFrames
    let onAction: (MealAction) -> Void
    let onAdd: () -> Void

    private var section: MealSection { day.meals[meal] }

    var body: some View {
        Section {
            ForEach(section.entries) { entry in
                Button { onEdit(entry) } label: { EntryRow(entry: entry) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Edits the entry")
                    // Not role .destructive: that removes the row before the dialog is answered.
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button { deleting = entry } label: { Label("Delete", systemImage: "trash") }
                            .tint(Color.destructive)
                    }
                    // On the row, so the dialog points at the entry. On the list it pointed at the
                    // list's frame, which moved with the scroll position.
                    .confirmationDialog(
                        "Delete \(entry.foodLabel)?",
                        isPresented: Binding(
                            get: { deleting?.entryId == entry.entryId },
                            set: { if !$0, deleting?.entryId == entry.entryId { deleting = nil } }),
                        titleVisibility: .visible
                    ) {
                        Button("Delete", role: .destructive) { onDelete(entry) }
                    } message: {
                        Text("You can undo this afterwards.")
                    }
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                        rowFrames.frames[entry.entryId] = $0
                    }
                    .onDisappear { rowFrames.frames[entry.entryId] = nil }
            }
            Button(action: onAdd) {
                Label("Add food", systemImage: "plus.circle")
                    .foregroundStyle(Color.tint)
            }
            .accessibilityLabel("Add food to \(meal.lowercased)")
        } header: {
            HStack(spacing: 2) {
                Text(meal.label)
                    .font(.title2.bold())
                    .foregroundStyle(Color(.label))
                MealMenu(meal: meal, empty: section.entries.isEmpty, tooMany: section.entries.count > 50, onAction: onAction)
                Spacer()
                mealEnergy
            }
            .textCase(nil)
            .padding(.leading, -12)
            .padding(.trailing, -4)
        }
    }

    @ViewBuilder private var mealEnergy: some View {
        switch section.totals.nutrients.energyKcal {
        case .unknown:
            Text("kcal unknown").font(.callout).foregroundStyle(.secondary)
        case .complete(let value):
            ValueUnit(value: Format.kcal(value), unit: "kcal", font: .figure(.body, weight: .semibold))
                .foregroundStyle(section.entries.isEmpty ? Color(.secondaryLabel) : Color(.label))
        case .atLeast(let value, _):
            HStack(spacing: 4) {
                Text("at least").font(.callout).foregroundStyle(.secondary)
                ValueUnit(value: Format.kcal(value), unit: "kcal", font: .figure(.body, weight: .semibold))
                    .foregroundStyle(Color(.label))
            }
        }
    }
}

struct EntryRow: View {
    let entry: Entry

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.foodLabel)
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                Text(Format.entryDetails(entry))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            ValueUnit(value: entry.nutrients.energyKcal.map(Format.kcal) ?? "?", unit: "kcal")
                .foregroundStyle(.primary)
        }
        .contentShape(.rect)
    }
}

struct OfflineBanner: View {
    var title = ErrorText.offlineTitle
    var message = ErrorText.offlineMessage
    var systemImage = "wifi.slash"
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage).foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(message).font(.footnote).foregroundStyle(.secondary)
            }
            Spacer()
            Button("Try again", action: retry)
                .buttonStyle(.glass)
        }
    }
}

struct LoadFailure: View {
    let error: Error
    var title = "The day did not load"
    let retry: () -> Void

    var body: some View {
        let offline = (error as? APIError) == .offline
        ContentUnavailableView {
            Label(
                offline ? ErrorText.offlineTitle : title,
                systemImage: offline ? "wifi.slash" : "exclamationmark.triangle")
        } description: {
            Text(offline ? ErrorText.offlineMessage : ErrorText.describe(error))
        } actions: {
            Button("Try again", action: retry)
                .buttonStyle(.glass)
        }
    }
}
