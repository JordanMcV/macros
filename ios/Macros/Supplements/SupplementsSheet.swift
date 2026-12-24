import SwiftUI

// The row under Water. DayContent owns the sheet it opens, because a list drops rows off the screen.
struct SupplementsRow: View {
    let date: IsoDate
    let onOpen: () -> Void
    @Environment(DiaryStore.self) private var store

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 8) {
                Text("Supplements").foregroundStyle(.primary)
                Spacer()
                if let day = store.supplementDays[date] {
                    if day.allTaken {
                        Label("All taken", systemImage: "checkmark")
                            .labelIconToTitleSpacing(6)
                            .foregroundStyle(Color.success)
                    } else if day.supplements.isEmpty && day.doses.isEmpty {
                        Text("Add").foregroundStyle(Color.tint)
                    }
                }
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
            .font(.callout)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

struct SupplementsSheet: View {
    let date: IsoDate
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var tab = Tab.log
    @State private var editing: SupplementTarget?
    // The rows whose change is on its way. Each shows its new state already.
    @State private var sending: Set<String> = []

    enum Tab: String, CaseIterable, Identifiable {
        case log = "Log"
        case nutrients = "Nutrients"
        var id: String { rawValue }
    }

    private var day: SupplementDay? { store.supplementDays[date] }

    var body: some View {
        NavigationStack {
            Group {
                if let day {
                    if day.supplements.isEmpty && day.doses.isEmpty { empty } else { list(day) }
                } else if let error = store.supplementErrors[date] {
                    LoadFailure(error: error, title: "Supplements did not load") {
                        Task { await store.loadSupplements(date) }
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(Color.appBackground)
            .navigationTitle("Supplements")
            .navigationSubtitle(Dates.longText(date))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
        }
        .itemSheet($editing) { SupplementEditor(target: $0, date: date) }
        .task {
            await store.loadSupplements(date)
            #if DEBUG
            switch SampleScreen.current {
            case .supplementsNutrients: tab = .nutrients
            case .supplementNew, .supplementLabel: editing = .new
            case .supplementEdit: editing = day?.supplements.dropFirst(2).first.map { .edit($0) }
            default: break
            }
            #endif
        }
    }

    private var empty: some View {
        ContentUnavailableView {
            Text("No supplements yet")
        } description: {
            Text("Add each one once. After that, one tap logs it.")
        } actions: {
            Button { editing = .new } label: {
                Text("New supplement").font(.headline).frame(maxWidth: .infinity, minHeight: 36)
            }
            .buttonStyle(.glassProminent)
        }
    }

    private func list(_ day: SupplementDay) -> some View {
        List {
            Section {
                Picker("View", selection: $tab) {
                    ForEach(Tab.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
            switch tab {
            case .log: log(day)
            case .nutrients: nutrients(day)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(14)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 4, for: .scrollContent)
        .safeAreaBar(edge: .bottom) {
            if tab == .log, !day.left.isEmpty {
                Button { take(day.left) } label: {
                    Text(day.takeTitle).font(.headline).frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .disabled(!sending.isEmpty)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
    }

    // MARK: Log

    @ViewBuilder private func log(_ day: SupplementDay) -> some View {
        group("Every day", day.everyDay, day)
        group("When needed", day.whenNeeded, day)
        group("Deleted supplements", day.deleted, day)
        Section {
            Button { editing = .new } label: {
                Label("New supplement", systemImage: "plus.circle").foregroundStyle(Color.tint)
            }
        }
    }

    @ViewBuilder private func group(_ title: String, _ items: [SupplementDay.Item], _ day: SupplementDay) -> some View {
        if !items.isEmpty {
            Section(title) {
                ForEach(items) { item in row(item, day) }
            }
        }
    }

    private func row(_ item: SupplementDay.Item, _ day: SupplementDay) -> some View {
        let taken = (item.dose != nil) != sending.contains(item.id)
        return HStack(spacing: 12) {
            Button {
                if let supplement = item.supplement { editing = .edit(supplement) }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.name).foregroundStyle(.primary)
                    Text(day.details(item)).font(.footnote).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(item.supplement == nil)
            .accessibilityHint("Edits the supplement")
            Button { toggle(item) } label: {
                Image(systemName: taken ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 26))
                    .foregroundStyle(taken ? AnyShapeStyle(Color.tint) : AnyShapeStyle(.tertiary))
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(!sending.isEmpty)
            .accessibilityLabel("\(item.name) taken")
            .accessibilityAddTraits(taken ? .isSelected : [])
            .padding(.trailing, -9)
        }
        .padding(.vertical, -4)
    }

    private func toggle(_ item: SupplementDay.Item) {
        if let dose = item.dose {
            send([item.id]) { await store.untakeSupplement(dose, date: date) }
        } else if let supplement = item.supplement {
            take([supplement])
        }
    }

    private func take(_ supplements: [Supplement]) {
        send(supplements.map(\.id)) { await store.takeSupplements(supplements.map(\.id), date: date) }
    }

    private func send(_ ids: [String], _ work: @escaping () async -> Void) {
        guard sending.isEmpty else { return }
        sending = Set(ids)
        Task {
            await work()
            sending = []
        }
    }

    // MARK: Nutrients

    @ViewBuilder private func nutrients(_ day: SupplementDay) -> some View {
        let totals = SupplementTotals(day.doses)
        if totals.groups.isEmpty {
            Section {
                Text(day.doses.isEmpty ? "Nothing taken on this day." : "The supplements taken have no nutrients saved.")
                    .foregroundStyle(.secondary)
            }
        }
        ForEach(totals.groups) { group in
            Section {
                ForEach(group.rows) { row in
                    HStack(spacing: 8) {
                        Text(row.name)
                        Spacer(minLength: 8)
                        Text(Format.supplementAmount(row.amount)).font(.figure(.callout))
                        Text(row.unit.rawValue)
                            .font(.figure(.callout))
                            .foregroundStyle(.secondary)
                            .frame(width: 24, alignment: .leading)
                        if group.hasPercent {
                            Text(row.percent.map { "\(Format.number($0, decimals: 0))%" } ?? "")
                                .font(.figure(.subheadline))
                                .foregroundStyle(.secondary)
                                .frame(width: 60, alignment: .trailing)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            } header: {
                HStack {
                    Text(group.title)
                    Spacer()
                    if group.hasPercent { Text("% daily reference") }
                }
            }
        }
    }
}
