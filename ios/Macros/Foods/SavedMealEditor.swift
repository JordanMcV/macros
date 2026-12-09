import SwiftUI

// Create or edit a saved meal: the editor of web/src/pages/SavedMeals.tsx. It works on the version it
// loaded; a save sends that version, and a version conflict holds the draft until the user reloads.
struct SavedMealEditor: View {
    let savedMealId: String?
    var onSaved: (SavedMeal) -> Void = { _ in }
    var onDeleted: () -> Void = {}
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var base: SavedMealDetail?
    @State private var loadError: String?
    @State private var name = ""
    @State private var items: [DraftItem] = []
    @State private var conflict = false
    @State private var saving = false
    @State private var deleting = false
    @State private var reloading = false
    @State private var error: String?
    @State private var picker: PickerMode?
    @State private var editingItem: DraftItem?
    @State private var confirmingDelete = false
    @State private var confirmingLeave = false
    @State private var createRetry = WriteRetry<CreateSavedMealFromItemsRequest>()

    enum PickerMode: Identifiable, Hashable {
        case add
        case replace(String)

        var id: String {
            switch self {
            case .add: "add"
            case .replace(let key): key
            }
        }
    }

    init(savedMealId: String?, onSaved: @escaping (SavedMeal) -> Void = { _ in }, onDeleted: @escaping () -> Void = {}) {
        self.savedMealId = savedMealId
        self.onSaved = onSaved
        self.onDeleted = onDeleted
    }

    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasUnavailable: Bool { items.contains(where: \.unavailable) }

    private var dirty: Bool {
        guard let base else { return !trimmed.isEmpty || !items.isEmpty }
        return trimmed != base.name || !SavedMealMath.keepsItems(items, base.items)
    }

    private var canSave: Bool {
        !trimmed.isEmpty && !items.isEmpty && !hasUnavailable && !conflict && dirty && !saving && !deleting && !reloading
    }

    var body: some View {
        Group {
            if savedMealId != nil && base == nil {
                loadingList
            } else {
                form
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.appBackground)
        .navigationTitle(savedMealId == nil ? "New saved meal" : "Edit saved meal")
        .navigationBarBackButtonHidden(dirty)
        // From Add food the editor is inside a sheet: a swipe down must not lose the draft either.
        .interactiveDismissDisabled(dirty)
        .toolbar {
            if dirty {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Back", systemImage: "chevron.backward") { confirmingLeave = true }
                        .confirmationDialog("Leave without saving?", isPresented: $confirmingLeave, titleVisibility: .visible) {
                            Button("Leave", role: .destructive) { dismiss() }
                        } message: {
                            Text("Your changes to this saved meal are lost.")
                        }
                }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Save", action: save)
                    .buttonStyle(.glassProminent)
                    .disabled(!canSave)
            }
        }
        .sheet(item: $picker) { mode in
            pickerSheet(mode)
        }
        .sheet(item: $editingItem) { draft in
            if let food = draft.food {
                FoodServingSheet(
                    listed: ListedFood(food: food, last: draft.quantity), actionLabel: "Update item",
                    subtitle: trimmed.isEmpty ? "Saved meal" : "In \(trimmed)", keepsUnit: true
                ) { quantity in
                    guard let index = items.firstIndex(where: { $0.key == draft.key }) else { return }
                    items[index].quantity = quantity
                }
            }
        }
        .task { await loadIfNeeded() }
    }

    // MARK: Parts

    @ViewBuilder private var loadingList: some View {
        List {
            if let loadError {
                Section {
                    Text(loadError).foregroundStyle(Color.destructive)
                    Button("Try again") { Task { await load() } }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
    }

    private var form: some View {
        List {
            if conflict {
                Section { ConflictNotice(reloading: reloading) { Task { await load() } } }
            }
            // Nothing changes the draft while a save or a reload is in flight, so its answer cannot
            // discard an edit.
            Group {
                Section {
                    HStack(spacing: 12) {
                        Text("Name").frame(width: 64, alignment: .leading)
                        TextField("Required", text: $name)
                            .onChange(of: name) { if name.count > DraftItem.nameLimit { name = String(name.prefix(DraftItem.nameLimit)) } }
                    }
                }
                itemsSection
            }
            .disabled(saving || reloading)
            totalsSection
            if let error {
                Section { Text(error).foregroundStyle(Color.destructive) }
            }
            if base != nil {
                Section {
                    Button(role: .destructive) { confirmingDelete = true } label: {
                        Text("Delete saved meal").frame(maxWidth: .infinity)
                    }
                    .foregroundStyle(Color.destructive)
                    .disabled(deleting || saving)
                    .confirmationDialog(
                        "Delete \(base?.name ?? "saved meal")?", isPresented: $confirmingDelete, titleVisibility: .visible
                    ) {
                        Button("Delete saved meal", role: .destructive, action: delete)
                    } message: {
                        Text("Entries you already logged from it stay in your diary. You cannot undo a delete.")
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(14)
    }

    private var itemsSection: some View {
        Section {
            if items.isEmpty {
                Text("Add the foods you eat together.").foregroundStyle(.secondary)
            }
            ForEach(items) { draft in
                Button {
                    if draft.unavailable { picker = .replace(draft.key) } else { editingItem = draft }
                } label: {
                    DraftRow(draft: draft)
                }
                .buttonStyle(.plain)
                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                    Button { items.removeAll { $0.key == draft.key } } label: { Label("Remove", systemImage: "trash") }
                        .tint(Color.destructive)
                }
            }
            Button { picker = .add } label: {
                Label("Add item", systemImage: "plus.circle").foregroundStyle(Color.tint)
            }
            .disabled(items.count >= DraftItem.itemLimit)
        } header: {
            Text("Items")
        } footer: {
            if hasUnavailable {
                Text("Replace or remove the unavailable item first.")
            }
        }
    }

    private var totalsSection: some View {
        let totals = SavedMealMath.totals(items.map(\.nutrients))
        return Section {
            HStack {
                Text("Totals").fontWeight(.semibold)
                Spacer()
                TotalValue(total: totals.nutrients.energyKcal, unit: "kcal", font: .figure(.callout))
            }
            HStack(spacing: 18) {
                macro(.proteinG, "P", totals.nutrients.proteinG)
                macro(.carbohydrateG, "C", totals.nutrients.carbohydrateG)
                macro(.fatG, "F", totals.nutrients.fatG)
                Spacer(minLength: 0)
            }
        } footer: {
            if let note = SavedMealMath.unknownNote(items) {
                Text(note)
            }
        }
    }

    private func macro(_ key: NutrientKey, _ short: String, _ total: PreviewTotal) -> some View {
        HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 2).fill(MacroBar.color(key)).frame(width: 8, height: 8)
            Text(short).font(.figure(.subheadline))
            TotalValue(total: total, unit: "g", font: .figure(.subheadline))
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Format.label(key))
    }

    private func pickerSheet(_ mode: PickerMode) -> some View {
        let label = trimmed.isEmpty ? "the saved meal" : trimmed
        let target: DraftItem? = if case .replace(let key) = mode { items.first { $0.key == key } } else { nil }
        return FoodPickerSheet(
            title: target.map { "Replace \($0.name)" } ?? "Add item to \(label)",
            subtitle: target == nil ? "Saved meal · nothing goes in your diary" : "In \(label) · nothing goes in your diary",
            actionLabel: target == nil ? "Add to saved meal" : "Replace item"
        ) { food, quantity in
            let picked = DraftItem(food: food, quantity: quantity)
            if let target, let index = items.firstIndex(where: { $0.key == target.key }) {
                items[index] = picked
            } else {
                items.append(picked)
            }
        }
    }

    // MARK: Server

    private func loadIfNeeded() async {
        if savedMealId != nil, base == nil { await load() }
        openSampleState()
    }

    // Loads the latest version, which replaces the draft. Reload after a conflict comes here.
    private func load() async {
        guard let savedMealId, !reloading else { return }
        reloading = true
        defer { reloading = false }
        loadError = nil
        do {
            let detail = try await store.api.savedMeal(savedMealId)
            base = detail
            name = detail.name
            items = detail.items.map(DraftItem.init(saved:))
            conflict = false
            error = nil
        } catch is CancellationError {
        } catch {
            if base == nil { loadError = SavedMealErrorText.describe(error) } else { self.error = SavedMealErrorText.describe(error) }
        }
    }

    private func save() {
        guard canSave else { return }
        saving = true
        error = nil
        let name = trimmed
        let drafts = items
        Task {
            defer { saving = false }
            do {
                let saved: SavedMeal
                if let base {
                    let body = EditSavedMealRequest(
                        version: base.version, name: name == base.name ? nil : name,
                        items: SavedMealMath.keepsItems(drafts, base.items) ? nil : drafts.map(\.requestItem))
                    saved = try await store.api.editSavedMeal(base.savedMealId, body)
                } else {
                    let body = createRetry.request(
                        for: CreateSavedMealFromItemsRequest(
                            name: name, items: drafts.map { SavedMealItemInput(foodId: $0.foodId, quantity: $0.quantity) }))
                    saved = try await createRetry.send(body, store.api.createSavedMeal(items:)).savedMeal
                }
                onSaved(saved)
                dismiss()
            } catch {
                fail(error)
            }
        }
    }

    private func delete() {
        guard let base else { return }
        deleting = true
        error = nil
        Task {
            defer { deleting = false }
            do {
                _ = try await store.api.deleteSavedMeal(base.savedMealId, DeleteSavedMealRequest(version: base.version))
                store.toasts.show("Deleted \(base.name).")
                dismiss()
                onDeleted()
            } catch {
                fail(error)
            }
        }
    }

    private func fail(_ error: Error) {
        if (error as? APIError)?.code == "version_conflict" {
            conflict = true
        } else {
            self.error = SavedMealErrorText.describe(error)
        }
    }

    private func openSampleState() {
        #if DEBUG
        switch SampleScreen.current {
        case .savedMealConflict: conflict = true
        case .savedMealDelete: confirmingDelete = true
        default: break
        }
        #endif
    }
}

private struct DraftRow: View {
    let draft: DraftItem

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(draft.name).lineLimit(2)
                if draft.unavailable {
                    Text("This food is no longer in the food database, so it cannot be logged.")
                        .font(.footnote)
                        .foregroundStyle(Color.destructive)
                } else {
                    Text(draft.quantityText)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if draft.unavailable {
                Text("Replace").font(.callout).foregroundStyle(Color.tint)
            } else if let energy = draft.nutrients?.energyKcal {
                ValueUnit(value: Format.kcal(energy), unit: "kcal")
            } else {
                Text("unknown").font(.callout).foregroundStyle(.secondary)
            }
        }
        .contentShape(.rect)
        .accessibilityHint(draft.unavailable ? "Replace the item" : "Change the amount")
    }
}

// "386 kcal", "≥ 14 g" or "unknown", for a saved meal total.
struct TotalValue: View {
    let total: PreviewTotal
    let unit: String
    var font: Font = .figure(.callout)

    var body: some View {
        switch total {
        case .unknown: Text("unknown").font(font).foregroundStyle(.secondary)
        case .complete(let value): ValueUnit(value: text(value), unit: unit, font: font)
        case .atLeast(let value): ValueUnit(value: "≥ \(text(value))", unit: unit, font: font)
        }
    }

    private func text(_ value: Double) -> String { Format.number(value, decimals: 0) }
}

// The board's version conflict notice, with Reload.
private struct ConflictNotice: View {
    let reloading: Bool
    let onReload: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "exclamationmark.triangle").foregroundStyle(Color.destructive)
                Text("**Not saved.** This saved meal changed somewhere else. Reload to see the latest version, then make your change again.")
                    .font(.subheadline)
            }
            Button("Reload", action: onReload)
                .buttonStyle(.glass)
                .foregroundStyle(Color.tint)
                .disabled(reloading)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
    }
}
