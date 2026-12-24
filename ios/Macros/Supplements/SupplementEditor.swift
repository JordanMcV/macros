import SwiftUI

enum SupplementTarget: Identifiable, Hashable {
    case new
    case edit(Supplement)

    var id: String {
        switch self {
        case .new: "new"
        case .edit(let supplement): supplement.id
        }
    }
}

// Creates, edits or deletes a supplement. Doses already logged keep their amounts.
struct SupplementEditor: View {
    let target: SupplementTarget
    let date: IsoDate
    @Environment(AppModel.self) private var app
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    // Made once per form, so a repeated save after a lost answer is the same supplement.
    @State private var id: String
    @State private var draft: SupplementDraft
    @State private var scan: SupplementScan?
    @State private var scanning = false
    @State private var addingNutrient = false
    @State private var sending = false
    @State private var confirmingDelete = false
    @State private var error: String?
    private let original: SupplementDraft

    init(target: SupplementTarget, date: IsoDate) {
        self.target = target
        self.date = date
        switch target {
        case .new:
            original = SupplementDraft()
            _id = State(initialValue: UUID().uuidString.lowercased())
        case .edit(let supplement):
            original = SupplementDraft(supplement)
            _id = State(initialValue: supplement.id)
        }
        _draft = State(initialValue: original)
    }

    private var isNew: Bool { target == .new }
    private var dirty: Bool { draft != original }

    var body: some View {
        NavigationStack {
            List {
                if isNew { labelSection }
                Section {
                    TextRow(label: "Name", prompt: "Required", text: $draft.name, limit: 100)
                    TextRow(label: "Brand", prompt: "Optional", text: $draft.brand, limit: 100)
                }
                doseSection
                nutrientSection
                if let error {
                    Section { Text(error).foregroundStyle(Color.destructive) }
                }
                if !isNew { deleteSection }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .contentMargins(.top, 4, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .disabled(sending)
            .navigationTitle(isNew ? "New supplement" : "Edit supplement")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save)
                        .buttonStyle(.glassProminent)
                        .disabled(!dirty || draft.problem != nil || sending)
                }
            }
        }
        .interactiveDismissDisabled(dirty)
        .sheet(isPresented: $addingNutrient) {
            NutrientPicker(taken: Set(draft.rows.map { $0.name.lowercased() })) { name, unit in
                draft.rows.append(.init(name: name, unit: unit))
            }
        }
        .fullScreenCover(isPresented: $scanning) {
            ScanView(purpose: .readSupplement) { result in
                scanning = false
                if case .supplement(let scan) = result { show(scan) }
            }
        }
        #if DEBUG
        .onAppear {
            if SampleScreen.current == .supplementLabel, scan == nil {
                show(SupplementScan(photo: SampleSupplements.photo, reading: SampleSupplements.reading))
            }
        }
        #endif
    }

    // MARK: Label

    @ViewBuilder private var labelSection: some View {
        if let scan {
            Section {
                VStack(spacing: 0) {
                    PhotoThumbnail(id: scan.photo, label: "Label photo") { scan.photo }
                        .frame(height: 150)
                        .clipShape(.rect(cornerRadius: 22))
                    HStack {
                        Text(scan.reading.map { "\($0.nutrients.count) \($0.nutrients.count == 1 ? "nutrient" : "nutrients") read" }
                            ?? "No nutrient amounts found")
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("Scan again") { scanning = true }
                            .fontWeight(.semibold)
                            .foregroundStyle(Color.tint)
                            .buttonStyle(.borderless)
                    }
                    .font(.subheadline)
                    .frame(minHeight: 44)
                    .padding(.horizontal, 4)
                    if let note = Self.note(scan.reading) {
                        Label(note, systemImage: "exclamationmark.triangle")
                            .font(.subheadline)
                            .foregroundStyle(Color.over)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 4)
                    }
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
                .listRowSeparator(.hidden)
            }
        } else if !app.assistantOff {
            Section {
                Button { scanning = true } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "camera")
                        Text("Scan the label")
                    }
                    .font(.headline)
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
        }
    }

    private static func note(_ reading: SupplementReading?) -> String? {
        guard let reading else { return "Move closer, keep the pack flat, and avoid glare." }
        return reading.notRead.isEmpty ? nil : "Not read: \(Format.list(reading.notRead)). Add them by hand if you need them."
    }

    private func show(_ scan: SupplementScan) {
        self.scan = scan
        if let reading = scan.reading { draft.fill(from: reading) }
    }

    // MARK: Form

    private var doseSection: some View {
        Section("Dose") {
            Picker("Form", selection: $draft.form) {
                ForEach(SupplementForm.allCases) { Text($0.name).tag($0) }
            }
            Stepper(value: $draft.doseCount, in: SupplementDraft.countRange) {
                HStack {
                    Text("I take")
                    Spacer()
                    Text("\(draft.doseCount)").font(.figure(.body))
                }
            }
            .accessibilityValue(draft.form.text(draft.doseCount))
            Toggle("Every day", isOn: $draft.everyDay).tint(Color.success)
        }
    }

    private var nutrientSection: some View {
        Section {
            Picker("Label amounts are for", selection: $draft.labelCount) {
                ForEach(1...max(30, draft.labelCount), id: \.self) { Text(draft.form.text($0)).tag($0) }
            }
            ForEach($draft.rows) { $row in
                NutrientRow(row: $row)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button { draft.rows.removeAll { $0.id == row.id } } label: { Label("Remove", systemImage: "trash") }
                            .tint(Color.destructive)
                    }
            }
            Button { addingNutrient = true } label: {
                Label("Add nutrient", systemImage: "plus.circle").foregroundStyle(Color.tint)
            }
            .disabled(draft.rows.count >= SupplementDraft.nutrientLimit)
        } header: {
            HStack {
                Text("Nutrients")
                Spacer()
                if !draft.rows.isEmpty { Text("% daily reference") }
            }
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                if dirty, let problem = draft.problem { Text(problem) }
                if !isNew { Text("Doses already logged keep their amounts.") }
            }
        }
    }

    private var deleteSection: some View {
        Section {
            Button(role: .destructive) { confirmingDelete = true } label: {
                Text("Delete supplement").frame(maxWidth: .infinity)
            }
            .foregroundStyle(Color.destructive)
            .confirmationDialog("Delete \(original.name)?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                Button("Delete supplement", role: .destructive) { send { try await store.deleteSupplement(id, date: date) } }
            } message: {
                Text("Doses you already logged stay in your diary. You cannot undo a delete.")
            }
        }
    }

    private func save() {
        guard draft.problem == nil else { return }
        let request = draft.request
        send { try await store.saveSupplement(id, request, date: date) }
    }

    private func send(_ work: @escaping () async throws -> Void) {
        guard !sending else { return }
        sending = true
        error = nil
        Task {
            defer { sending = false }
            do {
                try await work()
                dismiss()
            } catch {
                self.error = ErrorText.describe(error)
            }
        }
    }
}

// The name, the amount with its unit, and the label's percentage.
private struct NutrientRow: View {
    @Binding var row: SupplementDraft.Row

    var body: some View {
        HStack(spacing: 6) {
            Text(row.name)
            Spacer(minLength: 4)
            TextField("0", text: $row.amount)
                .keyboardType(.decimalPad)
                .multilineTextAlignment(.trailing)
                .font(.figure(.body))
                .frame(width: 76)
                .accessibilityLabel("\(row.name), \(row.unit.rawValue)")
            Menu {
                Picker("Unit", selection: $row.unit) {
                    ForEach(SupplementUnit.allCases) { Text($0.rawValue).tag($0) }
                }
            } label: {
                Text(row.unit.rawValue).foregroundStyle(Color(.secondaryLabel)).frame(width: 30, height: 32, alignment: .leading)
            }
            .accessibilityLabel("Unit of \(row.name)")
            TextField("–", text: $row.percent)
                .keyboardType(.decimalPad)
                .multilineTextAlignment(.trailing)
                .font(.figure(.subheadline))
                .frame(width: 48)
                .accessibilityLabel("\(row.name), percent of the daily reference")
            Text("%").font(.subheadline).foregroundStyle(.secondary)
        }
    }
}

private struct NutrientPicker: View {
    let taken: Set<String>
    let onPick: (String, SupplementUnit) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    private var typed: String { String(search.trimmingCharacters(in: .whitespaces).prefix(100)) }

    private var found: [KnownNutrient] {
        KnownNutrient.all.filter {
            !taken.contains($0.name.lowercased()) && (typed.isEmpty || $0.name.localizedCaseInsensitiveContains(typed))
        }
    }

    private var isOther: Bool {
        !typed.isEmpty && !taken.contains(typed.lowercased())
            && !KnownNutrient.all.contains { $0.name.lowercased() == typed.lowercased() }
    }

    var body: some View {
        NavigationStack {
            List {
                if isOther {
                    Button("Add “\(typed)”") { pick(typed, .mg) }.foregroundStyle(Color.tint)
                }
                ForEach(KnownNutrient.Group.allCases, id: \.self) { group in
                    let rows = found.filter { $0.group == group }
                    if !rows.isEmpty {
                        Section(group.rawValue) {
                            ForEach(rows) { nutrient in
                                Button(nutrient.name) { pick(nutrient.name, nutrient.unit) }.foregroundStyle(.primary)
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Name of the nutrient")
            .navigationTitle("Add nutrient")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
        }
    }

    private func pick(_ name: String, _ unit: SupplementUnit) {
        onPick(name, unit)
        dismiss()
    }
}
