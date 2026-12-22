import SwiftUI

// Edits or deletes one of the user's own foods. It follows SavedMealEditor: a pushed screen with Save,
// and a warning before it drops changes. Entries already in the diary keep their name and values.
struct FoodEditor: View {
    let foodId: String
    let onSaved: (Food) -> Void
    let onDeleted: () -> Void
    // A write failed, and may have reached the server all the same.
    let onFailed: () -> Void
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var form: EditFoodForm?
    @State private var error: String?
    // A save whose answer was lost. It may be stored, and a repeat would name servings that are gone
    // or add the new ones twice, so the next save looks first.
    @State private var unanswered: EditFoodRequest?
    @State private var saving = false
    @State private var deleting = false
    @State private var confirmingDelete = false
    @State private var savedMeals = 0
    @State private var confirmingLeave = false
    @FocusState private var focusedServing: String?

    private var dirty: Bool { form?.dirty == true }
    private var busy: Bool { saving || deleting }

    var body: some View {
        List {
            if let form = Binding($form) {
                sections(form)
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
            if let error {
                Section {
                    Text(error).foregroundStyle(Color.destructive)
                    if form == nil {
                        Button("Try again") { Task { await load() } }
                    }
                }
            }
            if let form {
                deleteSection(form.base)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(14)
        .scrollContentBackground(.hidden)
        .background(Color.appBackground)
        .navigationTitle("Edit food")
        .navigationBarBackButtonHidden(dirty || busy)
        .toolbar {
            if dirty && !busy {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Back", systemImage: "chevron.backward") { confirmingLeave = true }
                        .confirmationDialog("Leave without saving?", isPresented: $confirmingLeave, titleVisibility: .visible) {
                            Button("Leave", role: .destructive) { dismiss() }
                        } message: {
                            Text("Your changes to this food are lost.")
                        }
                }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Save", action: save)
                    .buttonStyle(.glassProminent)
                    .disabled(!dirty || form?.problem != nil || busy)
            }
        }
        .task { if form == nil { await load() } }
    }

    // MARK: Parts

    @ViewBuilder private func sections(_ form: Binding<EditFoodForm>) -> some View {
        let current = form.wrappedValue
        Group {
            Section {
                TextRow(label: "Name", prompt: "Required", text: form.name, limit: 200, clears: true)
                TextRow(label: "Brand", prompt: "Optional", text: form.brand, limit: 100)
                BarcodeRow(text: form.barcode, alignment: .leading)
            }
            Section("Servings") {
                ForEach(current.servings) { serving in
                    ServingRow(
                        label: Binding(get: { serving.label }, set: { form.wrappedValue.rename(serving.id, to: $0) }),
                        unit: serving.unit,
                        size: Binding(get: { serving.size }, set: { form.wrappedValue.resize(serving.id, to: $0) })
                    )
                    .focused($focusedServing, equals: serving.id)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button { form.wrappedValue.removeServing(serving.id) } label: { Label("Remove", systemImage: "trash") }
                            .tint(Color.destructive)
                    }
                }
                Button { focusedServing = form.wrappedValue.addServing() } label: {
                    Label("Add serving", systemImage: "plus.circle").foregroundStyle(Color.tint)
                }
                .disabled(current.servings.count >= EditFoodForm.servingLimit)
            }
            Section {
                Picker("Values per", selection: Binding(get: { current.per }, set: { form.wrappedValue.choose($0) })) {
                    Text(current.label(.hundred)).tag(EditFoodForm.Per.hundred)
                    ForEach(perOptions(current), id: \.self) { Text(current.label($0)).tag($0) }
                }
                ForEach(CreateFoodForm.fields, id: \.key) { field in
                    NumberRow(
                        label: Format.label(field.key), unit: Format.unit(field.key), prompt: "–",
                        text: Binding(get: { current.texts[field.key] ?? "" }, set: { form.wrappedValue.type($0, for: field.key) }),
                        indented: field.indented)
                }
            } header: {
                Text("Nutrition")
            } footer: {
                VStack(alignment: .leading, spacing: 4) {
                    if current.dirty, let problem = current.problem { Text(problem) }
                    Text("Entries already in your diary keep their name and values.")
                }
            }
        }
        .disabled(busy)
    }

    // The chosen serving stays in the list while its name or size is being typed.
    private func perOptions(_ form: EditFoodForm) -> [EditFoodForm.Per] {
        let options = form.perServings.map { EditFoodForm.Per.serving($0.id) }
        return form.per == .hundred || options.contains(form.per) ? options : options + [form.per]
    }

    private func deleteSection(_ food: CustomFoodDetail) -> some View {
        Section {
            Button(role: .destructive, action: askToDelete) {
                Text("Delete food").frame(maxWidth: .infinity)
            }
            .foregroundStyle(Color.destructive)
            .disabled(busy)
            .confirmationDialog("Delete \(food.food.name)?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                Button("Delete food", role: .destructive, action: delete)
            } message: {
                Text(FoodEditorText.deleteMessage(savedMeals: savedMeals))
            }
        }
    }

    // MARK: Server

    private func load() async {
        error = nil
        do {
            form = EditFoodForm(try await store.api.customFood(foodId))
        } catch is CancellationError {
        } catch {
            self.error = FoodEditorText.describe(error)
        }
    }

    private func save() {
        guard let form, form.dirty, form.problem == nil, !busy else { return }
        send($saving) {
            let request = form.request()
            if let sent = unanswered {
                let now = try await store.api.customFood(foodId)
                if EditFoodForm.applied(sent, to: now) {
                    guard sent == request else { throw FoodEditorText.SavedEarlier() }
                    return onSaved(now.food)
                }
                unanswered = nil
            }
            do {
                onSaved(try await store.api.editFood(foodId, request).food)
            } catch let error as APIError where error.isAmbiguous {
                unanswered = request
                guard let now = try? await store.api.customFood(foodId), EditFoodForm.applied(request, to: now) else {
                    throw error
                }
                onSaved(now.food)
            }
        }
    }

    // Counts the saved meals now: another tab can save one while the editor is open.
    private func askToDelete() {
        guard !busy else { return }
        deleting = true
        error = nil
        Task {
            defer { deleting = false }
            do {
                savedMeals = try await store.api.customFood(foodId).savedMeals
                confirmingDelete = true
            } catch {
                self.error = FoodEditorText.describe(error)
            }
        }
    }

    private func delete() {
        guard let form, !busy else { return }
        send($deleting) {
            do {
                _ = try await store.api.deleteFood(foodId)
            } catch let error as APIError where error.code == "not_found" {
                // Deleted already, by a request whose answer was lost.
            }
            store.toasts.show("Deleted \(form.base.food.name).")
            onDeleted()
        }
    }

    private func send(_ flag: Binding<Bool>, _ work: @escaping () async throws -> Void) {
        flag.wrappedValue = true
        error = nil
        Task {
            defer { flag.wrappedValue = false }
            do {
                try await work()
                dismiss()
            } catch {
                self.error = FoodEditorText.describe(error)
                onFailed()
            }
        }
    }
}

enum FoodEditorText {
    // An earlier save got through after all, and the form has changed since.
    struct SavedEarlier: Error {}

    static func deleteMessage(savedMeals: Int) -> String {
        let used =
            switch savedMeals {
            case 0: ""
            case 1: "1 saved meal uses this food, and you need to replace it there. "
            default: "\(savedMeals) saved meals use this food, and you need to replace it there. "
            }
        return "Entries you already logged stay in your diary. \(used)You cannot undo a delete."
    }

    static func describe(_ error: Error) -> String {
        if error is SavedEarlier {
            return "Your previous save got through. Go back and open the food again to make more changes."
        }
        return switch (error as? APIError)?.code {
        case "not_found": "This food no longer exists."
        case "serving_not_found": "The servings of this food changed. Go back and open the food again."
        case "serving_in_use": "A saved meal needs a serving you changed or removed. Change that saved meal first."
        default: ErrorText.describe(error)
        }
    }
}

private struct ServingRow: View {
    @Binding var label: String
    let unit: String
    @Binding var size: String

    var body: some View {
        HStack(spacing: 8) {
            TextField("1 slice", text: $label)
                .onChange(of: label) { if label.count > 100 { label = String(label.prefix(100)) } }
                .accessibilityLabel("Serving name")
            NumberField(label: "Size of \(label.isEmpty ? "the serving" : label)", unit: unit, prompt: "Size", text: $size)
        }
        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
    }
}
