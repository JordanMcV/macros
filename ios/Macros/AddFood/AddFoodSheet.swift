import SwiftUI

enum FoodTab: String, CaseIterable, Identifiable {
    case search, recent, frequent, mine, meals

    var id: String { rawValue }

    var label: String {
        switch self {
        case .search: "Search"
        case .recent: "Recent"
        case .frequent: "Frequent"
        case .mine: "My foods"
        case .meals: "Meals"
        }
    }
}

// A food in a list, with the quantity the serving sheet starts at.
struct ListedFood: Identifiable, Hashable {
    var food: Food
    var last: Quantity?
    var barcodeMatch = false

    var id: String { food.foodId }
}

struct AddFoodSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(DiaryStore.self) private var store
    @State private var meal: Meal
    @State private var tab: FoodTab = .search
    @State private var text = ""
    @State private var model = FoodLists()
    @State private var selected: ListedFood?
    @State private var savedMeal: SavedMeal?
    @State private var quickAdding = false
    @State private var creating: NewFood?
    @State private var scanMode: ScanView.Mode?
    // The label photo just taken; its form opens once the camera has closed.
    @State private var pendingLabel: LabelScan?
    @State private var scanned: String?
    let date: IsoDate

    // The Create a food form to open, from a label photo or empty.
    private struct NewFood: Identifiable {
        let id = UUID()
        var label: LabelScan?
    }

    init(target: AddTarget) {
        date = target.date
        _meal = State(initialValue: target.meal)
    }

    private var target: AddTarget { AddTarget(date: date, meal: meal) }
    private var filter: String { text.trimmingCharacters(in: .whitespaces) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    content
                } header: {
                    chips
                }
                if tab != .meals {
                    notTheRightFood
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle("Add to \(meal.lowercased)")
            .navigationSubtitle(Dates.longText(date))
            .navigationBarTitleDisplayMode(.inline)
            .toolbarTitleMenu {
                Picker("Meal", selection: $meal) {
                    ForEach(Meal.allCases) { Text($0.label).tag($0) }
                }
            }
            .searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Name, brand or barcode")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { store.addTarget = nil }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("Scan a barcode", systemImage: "barcode.viewfinder") { scanMode = .barcode }
                }
            }
            .task(id: "\(tab.rawValue)|\(filter)") { await model.load(tab: tab, text: filter, api: store.api) }
            .onChange(of: text) { scanned = nil }
            .itemSheet($selected) { listed in
                FoodServingSheet(listed: listed, target: target) { store.addTarget = nil }
            }
            .itemSheet($savedMeal) { savedMeal in
                SavedMealSheet(savedMeal: savedMeal, target: target) {
                    store.addTarget = nil
                } onChanged: {
                    model.savedMealsChanged()
                    Task { await model.load(tab: .meals, text: "", api: store.api) }
                }
            }
            .sheet(isPresented: $quickAdding) {
                QuickAddSheet(target: target) { store.addTarget = nil }
            }
            .itemSheet($creating) { newFood in
                CreateFoodSheet(
                    target: target, barcode: scanned, fromScan: scanned != nil && model.loadedTerm == scanned,
                    label: newFood.label
                ) {
                    model.foodCreated()
                } onLogged: {
                    store.addTarget = nil
                }
            }
            .fullScreenCover(item: $scanMode, onDismiss: openPendingLabel) { mode in
                ScanView(purpose: .addFood(target), mode: mode) { result in
                    scanMode = nil
                    handleScan(result)
                } onLogged: {
                    store.addTarget = nil
                }
            }
        }
        .presentationDetents([.large])
        .onAppear(perform: openSampleState)
    }

    // MARK: Parts

    private var chips: some View {
        FoodTabChips(tabs: FoodTab.allCases, selection: $tab)
    }

    @ViewBuilder private var content: some View {
        if tab == .meals {
            savedMealsContent
        } else {
            foodsContent
        }
    }

    @ViewBuilder private var foodsContent: some View {
        let items = model.items(tab: tab, filter: filter, scanned: scanned)
        if let scanned, tab == .search, model.loadedTerm == scanned, items.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("No food has barcode \(scanned)").font(.headline)
                Text("Create it from the label and the next scan finds it.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Button("Scan again") { scanMode = .barcode }
            Button("Create a food") { creating = NewFood() }
        } else {
            FoodResults(model: model, tab: tab, filter: filter, items: items) { selected = $0 }
        }
    }

    @ViewBuilder private var savedMealsContent: some View {
        let all = model.savedMeals
        let shown = filter.isEmpty ? all : all.filter { matches(filter, [$0.name]) }
        if model.loading && all.isEmpty {
            ProgressView().frame(maxWidth: .infinity)
        } else if let error = model.error {
            Text(error).foregroundStyle(Color.destructive)
        } else if all.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("No saved meals yet").font(.headline)
                Text(
                    "A saved meal is a group of foods you often eat together, like your usual breakfast. In the diary, open a meal's menu and pick \"Add to Saved meals\"."
                )
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
        } else if shown.isEmpty {
            Text("No saved meals match your search.").foregroundStyle(.secondary)
        } else {
            ForEach(shown) { savedMeal in
                Button { self.savedMeal = savedMeal } label: { SavedMealRow(savedMeal: savedMeal) }
                    .buttonStyle(.plain)
            }
        }
    }

    private var notTheRightFood: some View {
        Section("Not the right food?") {
            Button { quickAdding = true } label: {
                HStack {
                    Text("Quick add")
                    Spacer()
                    Image(systemName: "chevron.right").foregroundStyle(.tertiary)
                }
            }
            Button { scanMode = .label } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Scan a label")
                        if app.assistantOff {
                            Text("Off. The server has no OpenRouter key.").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Image(systemName: "chevron.right").foregroundStyle(.tertiary)
                }
            }
            .disabled(app.assistantOff)
            Button { creating = NewFood() } label: {
                HStack {
                    Text("Create a food")
                    Spacer()
                    Image(systemName: "chevron.right").foregroundStyle(.tertiary)
                }
            }
        }
    }

    // MARK: Scan

    private func handleScan(_ result: ScanView.Outcome) {
        switch result {
        case .cancelled, .logged, .photo, .supplement:
            break
        case .label(let scan):
            pendingLabel = scan
        case .barcode(let code, let foods):
            tab = .search
            text = code
            scanned = code
            model.setScanResults(code, foods)
        }
    }

    private func openPendingLabel() {
        guard let pendingLabel else { return }
        self.pendingLabel = nil
        creating = NewFood(label: pendingLabel)
    }

    private func openSampleState() {
        #if DEBUG
        switch SampleScreen.current {
        case .addFood: text = "brennans"
        case .foodSheet:
            text = "brennans"
            selected = ListedFood(food: SampleData.foods[0], last: .serving(id: SampleData.foods[0].servings[0].servingId, count: 2))
        case .meals: tab = .meals
        case .quickAdd: quickAdding = true
        case .scan: scanMode = .barcode
        case .scanLabel: scanMode = .label
        case .createFoodLabel, .labelNotRead:
            creating = NewFood(
                label: LabelScan(
                    photo: SampleLabel.photo, reading: SampleScreen.current == .labelNotRead ? nil : SampleLabel.unclear))
        default: break
        }
        #endif
    }
}

func matches(_ text: String, _ fields: [String?]) -> Bool {
    let haystack = fields.compactMap { $0 }.joined(separator: " ").lowercased()
    return text.lowercased().split(whereSeparator: \.isWhitespace).allSatisfy { haystack.contains($0) }
}

// The lists behind the tabs. Search runs on the server after a 300 ms pause; the other tabs load
// once and filter on the phone, as the web does.
@MainActor
@Observable
final class FoodLists {
    private(set) var search: [Food] = []
    private(set) var loadedTerm: String?
    private(set) var recent: [RecentFood]?
    private(set) var frequent: [RecentFood]?
    private(set) var mine: [Food]?
    private(set) var savedMeals: [SavedMeal] = []
    private(set) var loading = false
    private(set) var error: String?
    private var savedMealsLoaded = false

    func load(tab: FoodTab, text: String, api: any MacrosAPI) async {
        error = nil
        do {
            switch tab {
            case .search:
                guard text.count >= 2, text != loadedTerm else { return }
                try await Task.sleep(for: .milliseconds(300))
                loading = true
                defer { loading = false }
                let foods = try await api.searchFoods(text)
                search = foods
                loadedTerm = text
            case .recent where recent == nil:
                loading = true
                defer { loading = false }
                recent = try await api.recentFoods()
            case .frequent where frequent == nil:
                loading = true
                defer { loading = false }
                frequent = try await api.frequentFoods()
            case .mine where mine == nil:
                loading = true
                defer { loading = false }
                mine = try await api.myFoods()
            case .meals where !savedMealsLoaded:
                loading = true
                defer { loading = false }
                savedMeals = try await api.savedMeals()
                savedMealsLoaded = true
            default:
                return
            }
        } catch is CancellationError {
            return
        } catch {
            self.error = ErrorText.describe(error)
        }
    }

    // The next visit to My foods or Meals loads them again.
    func foodCreated() { mine = nil }
    func savedMealsChanged() { savedMealsLoaded = false }

    func setScanResults(_ code: String, _ foods: [Food]) {
        search = foods
        loadedTerm = code
    }

    func listed(tab: FoodTab) -> [ListedFood] {
        switch tab {
        case .search: search.map { ListedFood(food: $0) }
        case .recent: (recent ?? []).map { ListedFood(food: $0.food, last: $0.lastQuantity) }
        case .frequent: (frequent ?? []).map { ListedFood(food: $0.food, last: $0.lastQuantity) }
        case .mine: (mine ?? []).map { ListedFood(food: $0) }
        case .meals: []
        }
    }

    func items(tab: FoodTab, filter: String, scanned: String?) -> [ListedFood] {
        let listed = listed(tab: tab)
        if tab == .search {
            guard filter.count >= 2 else { return [] }
            return listed.map { item in
                var item = item
                item.barcodeMatch = scanned != nil && item.food.barcode == scanned
                return item
            }
        }
        return filter.isEmpty ? listed : listed.filter { matches(filter, [$0.food.name, $0.food.brand, $0.food.barcode]) }
    }
}

struct FoodTabChips: View {
    let tabs: [FoodTab]
    @Binding var selection: FoodTab

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    ForEach(tabs) { option in
                        chip(option)
                    }
                }
            }
            .padding(.vertical, 4)
        }
        .scrollClipDisabled()
        .textCase(nil)
        .listRowInsets(EdgeInsets())
        .padding(.bottom, 6)
    }

    @ViewBuilder private func chip(_ option: FoodTab) -> some View {
        if option == selection {
            Button(option.label) { selection = option }
                .buttonStyle(.glassProminent)
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isSelected)
        } else {
            Button(option.label) { selection = option }
                .buttonStyle(.glass)
                .font(.subheadline)
                .foregroundStyle(Color(.label))
        }
    }
}

// The rows of a food tab: loading, error, empty text or the foods.
struct FoodResults: View {
    let model: FoodLists
    let tab: FoodTab
    let filter: String
    let items: [ListedFood]
    let onSelect: (ListedFood) -> Void

    var body: some View {
        if model.loading && items.isEmpty {
            ProgressView().frame(maxWidth: .infinity)
        } else if let error = model.error {
            Text(error).foregroundStyle(Color.destructive)
        } else if items.isEmpty {
            Text(emptyText(listed: model.listed(tab: tab)))
                .foregroundStyle(.secondary)
        } else {
            ForEach(items) { listed in
                Button { onSelect(listed) } label: { FoodRow(food: listed.food) }
                    .buttonStyle(.plain)
            }
        }
    }

    private func emptyText(listed: [ListedFood]) -> String {
        switch tab {
        case .search:
            filter.count < 2 ? "Type at least 2 letters, or a barcode." : "No foods match. Try fewer words, or create the food."
        case _ where !listed.isEmpty: "No foods here match your search. Try the Search tab."
        case .mine: "You have no foods of your own yet."
        default: "Nothing logged yet."
        }
    }
}

struct FoodRow: View {
    let food: Food

    var body: some View {
        let energy = rowEnergy
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(food.name).lineLimit(2)
                Text([food.brand, energy?.amount ?? food.servings.first.map(Format.serving)].compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if !food.qualityNotes.isEmpty {
                    Label(food.qualityNotes.joined(separator: " · "), systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(Color.over)
                }
            }
            Spacer(minLength: 8)
            if let energy {
                ValueUnit(value: energy.value, unit: "kcal")
            }
            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.tertiary)
        }
        .contentShape(.rect)
    }

    // The energy a row shows, and the amount it is for: the first serving, else 100 g or ml.
    private var rowEnergy: (value: String, amount: String)? {
        if let serving = food.servings.first,
            case .success(let nutrients) = FoodMath.preview(food: food, quantity: .serving(id: serving.servingId, count: 1)),
            let energy = nutrients.energyKcal
        {
            return (Format.kcal(energy), Format.serving(serving))
        }
        guard let per100 = food.per100.energyKcal else { return nil }
        return (Format.kcal(per100), food.basis == .mass ? "100 g" : "100 ml")
    }
}
