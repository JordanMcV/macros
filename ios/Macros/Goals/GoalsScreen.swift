import SwiftUI

// Daily goals: the current goal, a form to set one from a start date, and the history. Settings
// and the day summary push it.
struct GoalsScreen: View {
    @Environment(DiaryStore.self) private var store
    @State private var goals: Goals?
    @State private var loadError: Error?
    @State private var form = GoalForm(today: "", current: nil)
    @State private var impact: GoalImpact?
    @State private var saving = false
    @State private var saveError: String?
    @State private var retry = WriteRetry<SetGoalRequest>()
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if let goals {
                list(goals)
            } else if let loadError {
                LoadFailure(error: loadError, title: "The goals did not load") { Task { await load() } }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.appBackground)
        .navigationTitle("Daily goals")
        .navigationBarTitleDisplayMode(.large)
        // The revision also moves on a return to the foreground, so "today" follows the date.
        .task(id: store.revision) { await load() }
        .task(id: form.effectiveFrom) { await loadImpact() }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focused = false }
            }
        }
    }

    private func list(_ goals: Goals) -> some View {
        let today = goals.today
        let backdated = form.backdated(today: today)
        return List {
            Section("Current") { current(goals) }
            Section {
                DatePicker(
                    "Starts on",
                    selection: Binding(
                        get: { Dates.pickerDate(form.effectiveFrom) },
                        set: { form.effectiveFrom = Dates.isoFromPicker($0); saveError = nil }),
                    in: ...Dates.pickerDate(today), displayedComponents: .date)
                field("Energy", unit: "kcal", text: $form.energy, prompt: "Required")
                field("Protein", unit: "g", text: $form.protein)
                field("Carbs", unit: "g", text: $form.carbs)
                field("Fat", unit: "g", text: $form.fat)
            } header: {
                Text("Set a goal")
            } footer: {
                Text("Leave a macro empty for no target.")
            }
            .disabled(saving)
            if backdated {
                Section {
                    Label {
                        Text(GoalText.warning(from: form.effectiveFrom, today: today, impact: impact))
                            .font(.subheadline)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle").foregroundStyle(Color.over)
                    }
                }
            }
            Section {
                Button(action: save) {
                    Text(backdated ? "Save and restate past days" : "Save goal")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .disabled(!form.valid(today: today) || saving)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                if let saveError {
                    Text(saveError).foregroundStyle(Color.destructive).listRowBackground(Color.clear)
                }
            }
            Section("History") {
                if goals.history.isEmpty {
                    Text("No goals yet. Reports show no target before the first goal.").foregroundStyle(.secondary)
                } else {
                    ForEach(goals.history, id: \.effectiveFrom) { goal in
                        VStack(alignment: .leading, spacing: 2) {
                            Text("From \(GoalText.date(goal.effectiveFrom, today: today))")
                            Text(GoalText.describe(goal))
                                .font(.figure(.footnote))
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 2)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .contentMargins(.bottom, 24, for: .scrollContent)
        .refreshable { await load() }
    }

    @ViewBuilder private func current(_ goals: Goals) -> some View {
        if let goal = goals.current {
            VStack(alignment: .leading, spacing: 2) {
                ValueUnit(value: Format.kcal(goal.energyKcal ?? 0), unit: "kcal", font: .figure(.body))
                Text("From \(GoalText.date(goal.effectiveFrom, today: goals.today))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .combine)
            let macros = Format.macros.filter { goal[$0] != nil }
            if !macros.isEmpty {
                HStack(spacing: 18) {
                    ForEach(macros, id: \.self) { key in
                        HStack(spacing: 6) {
                            Swatch(color: MacroBar.color(key))
                            ValueUnit(
                                value: "\(Format.label(key).prefix(1)) \(Format.nutrient(key, goal[key] ?? 0))", unit: "g",
                                font: .figure(.subheadline))
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("\(Format.label(key)) \(Format.nutrient(key, goal[key] ?? 0)) g")
                    }
                }
            }
        } else {
            Text("No goal yet.").foregroundStyle(.secondary)
        }
    }

    private func field(_ label: String, unit: String, text: Binding<String>, prompt: String = "") -> some View {
        HStack(spacing: 8) {
            Text(label)
            TextField(label, text: text, prompt: Text(prompt))
                .keyboardType(.decimalPad)
                .multilineTextAlignment(.trailing)
                .font(.figure(.body))
                .focused($focused)
                .onChange(of: text.wrappedValue) { saveError = nil }
            Text(unit)
                .foregroundStyle(.secondary)
                .frame(width: 38, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(label), \(unit)")
    }

    private func load() async {
        do {
            let result = try await store.api.goals()
            // A form the user has not touched follows the new today and current goal; a draft stays.
            if goals.map({ form == GoalForm(today: $0.today, current: $0.current) }) ?? true {
                form = GoalForm(today: result.today, current: result.current)
            }
            goals = result
            loadError = nil
            #if DEBUG
            if SampleScreen.current == .goalsBackdated { form.effectiveFrom = Dates.addDays(result.today, -8) }
            #endif
        } catch is CancellationError {
        } catch {
            if goals == nil { loadError = error }
        }
    }

    private func loadImpact() async {
        guard let today = goals?.today, form.backdated(today: today) else {
            impact = nil
            return
        }
        let date = form.effectiveFrom
        if impact?.effectiveFrom != date { impact = nil }
        guard let result = try? await store.api.goalImpact(date), result.effectiveFrom == form.effectiveFrom else { return }
        impact = result
    }

    private func save() {
        guard let today = goals?.today, form.valid(today: today), let fresh = form.request() else { return }
        focused = false
        saving = true
        saveError = nil
        let body = retry.request(for: fresh)
        Task {
            defer { saving = false }
            do {
                let result = try await retry.send(body, store.api.setGoal)
                goals = result
                form = GoalForm(today: result.today, current: result.current)
                store.toasts.show("Goal saved, from \(GoalText.date(body.effectiveFrom, today: result.today)).")
                await store.goalChanged()
            } catch {
                saveError = ErrorText.describe(error)
            }
        }
    }
}
