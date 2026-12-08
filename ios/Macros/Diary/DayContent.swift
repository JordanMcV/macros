import SwiftUI

struct DayContent: View {
    let date: IsoDate
    @Environment(DiaryStore.self) private var store
    @Environment(\.openWeb) private var openWeb
    @State private var editing: Entry?
    @State private var mealAction: MealActionTarget?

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
            DragGesture(minimumDistance: 30).onEnded { value in
                let dx = value.translation.width
                guard abs(dx) > 90, abs(dx) > abs(value.translation.height) * 2 else { return }
                withAnimation { store.selectedDate = Dates.addDays(date, dx < 0 ? 1 : -1) }
            }
        )
        .sheet(item: $editing) { entry in
            EntryEditSheet(entry: entry, date: date)
        }
        .mealActionSheets($mealAction)
    }

    private func list(_ day: Day) -> some View {
        ScrollViewReader { proxy in
        List {
            if store.loadErrors[date] != nil {
                Section { OfflineBanner { Task { await store.load(date) } } }
            }
            Section {
                DaySummaryView(day: day) { openWeb("/goals") }
            }
            ActivitySection(day: day)
            ForEach(Meal.allCases) { meal in
                MealSectionView(
                    day: day, meal: meal,
                    onEdit: { editing = $0 },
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
    let onAction: (MealAction) -> Void
    let onAdd: () -> Void

    private var section: MealSection { day.meals[meal] }

    var body: some View {
        Section {
            ForEach(section.entries) { entry in
                Button { onEdit(entry) } label: { EntryRow(entry: entry) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Edits the entry")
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
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "wifi.slash").foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(ErrorText.offlineTitle).font(.subheadline.weight(.semibold))
                Text(ErrorText.offlineMessage).font(.footnote).foregroundStyle(.secondary)
            }
            Spacer()
            Button("Try again", action: retry)
                .buttonStyle(.glass)
        }
    }
}

struct LoadFailure: View {
    let error: Error
    let retry: () -> Void

    var body: some View {
        let offline = (error as? APIError) == .offline
        ContentUnavailableView {
            Label(
                offline ? ErrorText.offlineTitle : "The day did not load",
                systemImage: offline ? "wifi.slash" : "exclamationmark.triangle")
        } description: {
            Text(offline ? ErrorText.offlineMessage : ErrorText.describe(error))
        } actions: {
            Button("Try again", action: retry)
                .buttonStyle(.glass)
        }
    }
}
