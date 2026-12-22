import SwiftUI

// Create a food from its label: the fields and checks of CreateFoodPage in web/src/pages/Foods.tsx.
// The server keeps the values as typed and answers advisory warnings. From Add food, the created
// screen offers "Add it to <meal>", which opens the serving sheet; nothing is logged before that.
struct CreateFoodSheet: View {
    var target: AddTarget?
    var barcode: String?
    var fromScan = false
    var label: LabelScan?
    var name: String?
    var brand: String?
    var onCreated: () -> Void = {}
    var onLogged: () -> Void = {}
    // Saves the form another way than creating the food only, and closes it: the chat also logs it.
    var onSave: ((CreateFoodRequest) async throws -> Void)?
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var form = CreateFoodForm()
    @State private var scan: LabelScan?
    @State private var scanningLabel = false
    @State private var created: CreateFoodResult?
    @State private var adding = false
    @State private var sending = false
    @State private var error: String?
    @State private var retry = WriteRetry<CreateFoodRequest>()
    @FocusState private var nameFocused: Bool

    var body: some View {
        NavigationStack {
            Group {
                if let created {
                    createdList(created)
                } else if let scan, scan.reading == nil {
                    notRead
                } else {
                    formList
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle("Create a food")
            .navigationSubtitle(target.map { "For \($0.meal.lowercased) · \(Dates.longText($0.date))" } ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if let scan, scan.reading == nil {
                        EmptyView()
                    } else if created == nil {
                        Button(onSave == nil ? "Save" : "Save and log", action: submit)
                            .buttonStyle(.glassProminent)
                            .disabled(form.problem != nil || sending)
                    } else {
                        Button("Done") { dismiss() }
                    }
                }
            }
            .sheet(isPresented: $adding) {
                if let created, let target {
                    FoodServingSheet(listed: ListedFood(food: created.food), target: target) {
                        dismiss()
                        onLogged()
                    }
                }
            }
        }
        .fullScreenCover(isPresented: $scanningLabel) {
            ScanView(purpose: .readLabel) { result in
                scanningLabel = false
                if case .label(let scan) = result { show(scan) }
            }
        }
        .interactiveDismissDisabled(created == nil && form.touched)
        .onAppear {
            if let barcode, form.barcode.isEmpty { form.barcode = barcode }
            if let label {
                if scan == nil {
                    form.name = name ?? ""
                    form.brand = brand ?? ""
                    show(label)
                }
                return
            }
            #if DEBUG
            if SampleScreen.current != nil { openSampleState(); return }
            #endif
            nameFocused = true
        }
    }

    // MARK: Label

    private func show(_ scan: LabelScan) {
        self.scan = scan
        if let reading = scan.reading { form.fill(from: reading) }
    }

    private var notRead: some View {
        VStack(spacing: 8) {
            Spacer()
            Image(systemName: "list.bullet.rectangle.portrait")
                .font(.system(size: 48))
                .foregroundStyle(.secondary)
                .padding(.bottom, 6)
                .accessibilityHidden(true)
            Text("No nutrition table found").font(.title2.bold())
            Text("Move closer, keep the pack flat, and avoid glare.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button { scanningLabel = true } label: {
                Text("Scan again").font(.headline).frame(maxWidth: .infinity, minHeight: 36)
            }
            .buttonStyle(.glassProminent)
            .padding(.top, 16)
            Button { scan = nil } label: {
                Text("Type the values").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
            }
            .foregroundStyle(Color.tint)
            Spacer()
            Spacer()
        }
        .padding(.horizontal, 20)
    }

    private func labelSection(_ scan: LabelScan) -> some View {
        Section {
            VStack(spacing: 0) {
                if !scan.photo.isEmpty {
                    PhotoThumbnail(id: scan.photo, label: "Label photo") { scan.photo }
                        .frame(height: 212)
                        .clipShape(.rect(cornerRadius: 22))
                }
                HStack {
                    if !form.flags.isEmpty {
                        Label(Format.valuesToCheck(form.flags.count), systemImage: "exclamationmark.triangle")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.over)
                    }
                    Spacer()
                    if onSave == nil {
                        Button("Scan again") { scanningLabel = true }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.tint)
                            .buttonStyle(.borderless)
                    }
                }
                .frame(minHeight: form.flags.isEmpty && onSave != nil ? 0 : 44)
                .padding(.horizontal, 4)
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
        }
    }

    // MARK: Form

    private var formList: some View {
        List {
            if let scan {
                labelSection(scan)
            } else if fromScan, let barcode {
                Section {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: "barcode.viewfinder").foregroundStyle(Color.tint)
                        Text("No food has barcode \(Text(barcode).font(.figure(.subheadline))). Create it from the label and the next scan finds it.")
                            .font(.subheadline)
                    }
                    .listRowBackground(Color.tint.opacity(0.12))
                }
            }
            Section {
                TextRow(label: "Name", prompt: "Required", text: $form.name, limit: 200)
                    .focused($nameFocused)
                TextRow(label: "Brand", prompt: "Optional", text: $form.brand, limit: 100)
                BarcodeRow(text: $form.barcode)
            }
            Section {
                Picker("Values are per", selection: $form.valuesPer) {
                    ForEach(ValuesPer.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            } header: {
                Text("Values are per")
            }
            Section("Serving") {
                TextRow(label: "Name", prompt: form.valuesPer == .serving ? "1 slice, required" : "1 slice", text: $form.servingLabel, limit: 100)
                NumberRow(label: "Size", unit: form.servingUnit, prompt: form.valuesPer == .serving ? "Required" : "–", text: $form.servingSize)
            }
            Section {
                ForEach(CreateFoodForm.fields, id: \.key) { field in
                    NumberRow(
                        label: Format.label(field.key), unit: Format.unit(field.key), prompt: "–",
                        text: Binding(get: { form.values[field.key] ?? "" }, set: { form.type($0, for: field.key) }),
                        indented: field.indented, flag: form.flags[field.key])
                }
            } header: {
                Text("Nutrition per \(form.valuesPer == .serving ? "serving" : form.valuesPer.label)")
            } footer: {
                if form.touched, let problem = form.problem {
                    Text(problem)
                }
            }
            if let error {
                Section { Text(error).foregroundStyle(Color.destructive) }
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(14)
        .contentMargins(.top, 4, for: .scrollContent)
        .disabled(sending)
    }

    private func submit() {
        guard form.problem == nil else { return }
        sending = true
        error = nil
        if let onSave {
            let body = form.request()
            Task {
                defer { sending = false }
                do {
                    try await onSave(body)
                    dismiss()
                } catch {
                    self.error = ErrorText.describe(error)
                }
            }
            return
        }
        let body = retry.request(for: form.request())
        Task {
            defer { sending = false }
            do {
                created = try await retry.send(body, store.api.createFood)
                onCreated()
            } catch {
                self.error = ErrorText.describe(error)
            }
        }
    }

    // MARK: Created

    private func createdList(_ result: CreateFoodResult) -> some View {
        List {
            Section {
                VStack(spacing: 10) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 28, weight: .bold))
                        .foregroundStyle(Color.tint)
                        .frame(width: 64, height: 64)
                        .background(Color.tint.opacity(0.12), in: .circle)
                    Text("Food created").font(.title2.bold())
                    Text("**\(result.food.name)** is in My foods.")
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 24)
                .listRowBackground(Color.clear)
            }
            if !result.warnings.isEmpty {
                Section {
                    Label(
                        "Check the label: \(result.warnings.map(\.text).joined(separator: "; ")). The values were saved as you entered them.",
                        systemImage: "exclamationmark.triangle"
                    )
                    .font(.subheadline)
                    .foregroundStyle(Color.over)
                }
            }
            Section {
                MyFoodRow(food: result.food)
            }
        }
        .listStyle(.insetGrouped)
        .safeAreaBar(edge: .bottom) {
            if let target {
                Button { adding = true } label: {
                    Text("Add it to \(target.meal.lowercased)")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glassProminent)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
            }
        }
    }

    private func openSampleState() {
        #if DEBUG
        guard SampleScreen.current == .foodCreated, created == nil else { return }
        form.name = "Protein porridge"
        form.brand = "Homemade"
        form.values[.energyKcal] = "142"
        form.values[.saturatesG] = "4"
        form.values[.fatG] = "3.1"
        submit()
        #endif
    }
}

// The form's text, kept as typed until the save.
struct CreateFoodForm: Equatable {
    struct Field {
        var key: NutrientKey
        var indented = false
    }

    static let fields: [Field] = [
        Field(key: .energyKcal), Field(key: .fatG), Field(key: .saturatesG, indented: true),
        Field(key: .carbohydrateG), Field(key: .sugarsG, indented: true), Field(key: .fibreG),
        Field(key: .proteinG), Field(key: .saltG),
    ]

    var name = ""
    var brand = ""
    var barcode = ""
    var valuesPer = ValuesPer.per100g
    var servingLabel = ""
    var servingSize = ""
    var values: [NutrientKey: String] = [:]
    // What a label scan left for the user to look at. Typing the value clears it.
    var flags: [NutrientKey: Flag] = [:]

    enum Flag: String {
        case check = "Check"
        case notRead = "Not read"
    }

    mutating func type(_ text: String, for key: NutrientKey) {
        guard text != values[key] ?? "" else { return }
        values[key] = text
        flags[key] = nil
    }

    // The label's values replace the ones in the form; a name or brand already typed stays.
    mutating func fill(from reading: LabelReading) {
        if name.isEmpty { name = String((reading.name ?? "").prefix(200)) }
        if brand.isEmpty { brand = String((reading.brand ?? "").prefix(100)) }
        valuesPer = reading.valuesPer
        servingLabel = reading.serving?.label ?? ""
        servingSize = reading.serving.map { Self.text($0.size) } ?? ""
        values = [:]
        flags = [:]
        for field in Self.fields { values[field.key] = reading.nutrients[field.key].map(Self.text) }
        for key in reading.check { flags[key] = .check }
        for key in reading.notRead { flags[key] = .notRead }
    }

    static func text(_ value: Double) -> String {
        value.formatted(.number.grouping(.never).precision(.fractionLength(0...2)).locale(Locale(identifier: "en_GB")))
    }

    var servingUnit: String { valuesPer == .per100ml ? "ml" : "g" }

    var touched: Bool {
        self != CreateFoodForm(barcode: barcode)
    }

    // MAX_ENERGY_KCAL and MAX_NUTRIENT_G in shared/src/mcp/common.ts, the create_food schema's limits.
    // A serving's grams or ml have the nutrient limit too.
    static let energyLimit = 10_000.0
    static let nutrientLimit = 2000.0

    private static func limit(_ key: NutrientKey) -> Double { key == .energyKcal ? energyLimit : nutrientLimit }

    // A finite number, or nil. Double("nan") and Double("inf") parse, and JSON cannot carry them.
    static func number(_ text: String) -> Double? {
        Double(text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")).flatMap { $0.isFinite ? $0 : nil }
    }

    private var servingSizeValid: Bool {
        guard let size = Self.number(servingSize) else { return false }
        return size > 0 && size <= Self.nutrientLimit
    }

    private var servingInput: ServingInput? {
        let label = servingLabel.trimmingCharacters(in: .whitespaces)
        guard !label.isEmpty, servingSizeValid, let size = Self.number(servingSize) else { return nil }
        return valuesPer == .per100ml ? ServingInput(label: label, ml: size) : ServingInput(label: label, grams: size)
    }

    // Why Save is off, or nil when the form can be sent.
    var problem: String? {
        let energy = Self.number(values[.energyKcal] ?? "")
        let badNumber = Self.fields.contains { field in
            let text = (values[field.key] ?? "").trimmingCharacters(in: .whitespaces)
            guard !text.isEmpty else { return false }
            guard let value = Self.number(text) else { return true }
            return value < 0 || value > Self.limit(field.key)
        }
        if name.trimmingCharacters(in: .whitespaces).isEmpty || energy == nil || (valuesPer == .serving && servingInput == nil) {
            return "Name and energy are required\(valuesPer == .serving ? ", and the serving with its size" : "")."
        }
        if badNumber { return "Enter each value as a number from 0 to 2,000, or to 10,000 for energy." }
        if !servingSize.trimmingCharacters(in: .whitespaces).isEmpty && !servingSizeValid {
            return "Enter the serving size as a number above 0 and up to 2,000."
        }
        if !barcode.isEmpty && !(8...14).contains(barcode.count) { return "A barcode has 8 to 14 digits." }
        return nil
    }

    func request() -> CreateFoodRequest {
        var nutrients = Nutrients()
        for field in Self.fields {
            if let value = Self.number(values[field.key] ?? "") { nutrients[field.key] = value }
        }
        let brand = brand.trimmingCharacters(in: .whitespaces)
        let serving = servingInput
        return CreateFoodRequest(
            name: name.trimmingCharacters(in: .whitespaces), brand: brand.isEmpty ? nil : brand,
            barcode: barcode.isEmpty ? nil : barcode, valuesPer: valuesPer, nutrients: nutrients,
            serving: valuesPer == .serving ? serving : nil,
            servings: valuesPer != .serving ? serving.map { [$0] } : nil)
    }
}

struct BarcodeRow: View {
    @Binding var text: String
    // Leading puts the digits in the column of the TextRows above.
    var alignment = TextAlignment.trailing

    var body: some View {
        HStack(spacing: alignment == .leading ? 12 : 8) {
            Text("Barcode").frame(width: alignment == .leading ? 84 : nil, alignment: .leading)
            TextField("Optional", text: $text)
                .keyboardType(.numberPad)
                .multilineTextAlignment(alignment)
                .font(.figure(.body))
                .onChange(of: text) { text = String(text.filter(\.isNumber).prefix(14)) }
        }
    }
}

struct TextRow: View {
    let label: String
    let prompt: String
    @Binding var text: String
    let limit: Int
    var clears = false

    var body: some View {
        HStack(spacing: 12) {
            Text(label).frame(width: 84, alignment: .leading)
            TextField(prompt, text: $text)
                .onChange(of: text) { if text.count > limit { text = String(text.prefix(limit)) } }
            if clears && !text.isEmpty {
                Button("Clear \(label.lowercased())", systemImage: "xmark.circle.fill") { text = "" }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.tertiary)
                    .buttonStyle(.plain)
            }
        }
    }
}

// A number field with its unit in a fixed column, so values and units line up.
struct NumberRow: View {
    let label: String
    let unit: String
    let prompt: String
    @Binding var text: String
    var indented = false
    var flag: CreateFoodForm.Flag?

    var body: some View {
        HStack(spacing: 8) {
            Text(label)
                .foregroundStyle(indented ? .secondary : .primary)
                .padding(.leading, indented ? 16 : 0)
            if let flag { CheckBadge(text: flag.rawValue) }
            Spacer()
            NumberField(label: label, unit: unit, prompt: prompt, text: $text)
        }
    }
}

struct NumberField: View {
    let label: String
    let unit: String
    let prompt: String
    @Binding var text: String

    var body: some View {
        TextField(prompt, text: $text)
            .keyboardType(.decimalPad)
            .multilineTextAlignment(.trailing)
            .font(.figure(.body))
            .frame(maxWidth: 120)
            .accessibilityLabel("\(label), \(unit)")
        Text(unit)
            .foregroundStyle(.secondary)
            .frame(width: 34, alignment: .leading)
    }
}
