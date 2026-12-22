import SwiftUI

// The Foods tab: the user's own foods and saved meals, to manage, not to log. Each opens
// its editor. Add food logs them.
struct FoodsScreen: View {
    enum Segment: String, CaseIterable, Identifiable {
        case mine, saved

        var id: String { rawValue }
        var label: String { self == .mine ? "My foods" : "Saved meals" }
    }

    // An editor in the stack. A nil id is a new saved meal.
    enum EditorRoute: Hashable {
        case food(String)
        case savedMeal(String?)
    }

    @Environment(DiaryStore.self) private var store
    @State private var segment: Segment = .mine
    @State private var text = ""
    @State private var foods: [Food]?
    // The list may be out of date, and loads again when it is shown.
    @State private var foodsStale = false
    @State private var savedMeals: [SavedMeal]?
    @State private var error: String?
    @State private var path: [EditorRoute] = []
    @State private var creating: CreateFoodContext?

    // How Create a food opens: from the tab, or (sample mode) as from Add food.
    struct CreateFoodContext: Identifiable {
        var target: AddTarget?
        var barcode: String?
        var fromScan = false
        var id: String { "\(target?.id ?? "")|\(barcode ?? "")" }
    }

    private var filter: String { text.trimmingCharacters(in: .whitespaces) }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    Picker("Show", selection: $segment) {
                        ForEach(Segment.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    if savedMeals?.isEmpty != true || segment == .mine {
                        SearchField(prompt: segment == .mine ? "Search my foods" : "Search saved meals", text: $text)
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets(top: 12, leading: 0, bottom: 0, trailing: 0))
                            .listRowSeparator(.hidden)
                    }
                }
                switch segment {
                case .mine: foodsSection
                case .saved: savedMealsSection
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle("Foods")
            .navigationBarTitleDisplayMode(.large)
            .refreshable { await load(force: true) }
            .task(id: segment) { await load(force: false) }
            .onChange(of: segment) { text = "" }
            .navigationDestination(for: EditorRoute.self) { route in
                switch route {
                case .food(let id):
                    FoodEditor(foodId: id) { food in
                        changeFoods { $0.map { $0.foodId == food.foodId ? food : $0 } }
                    } onDeleted: {
                        changeFoods { $0.filter { $0.foodId != id } }
                    } onFailed: {
                        foodsStale = true
                        savedMeals = nil
                    }
                case .savedMeal(let id):
                    SavedMealEditor(savedMealId: id) { _ in
                        Task { await loadSavedMeals() }
                    } onDeleted: {
                        Task { await loadSavedMeals() }
                    }
                }
            }
            .itemSheet($creating) { context in
                CreateFoodSheet(target: context.target, barcode: context.barcode, fromScan: context.fromScan) {
                    Task { await loadFoods() }
                }
            }
        }
        .onAppear(perform: openSampleState)
    }

    // MARK: My foods

    @ViewBuilder private var foodsSection: some View {
        let shown = (foods ?? []).filter { filter.isEmpty || matches(filter, [$0.name, $0.brand, $0.barcode]) }
        Section {
            Button { creating = CreateFoodContext() } label: {
                Label("Create a food", systemImage: "plus.circle").foregroundStyle(Color.tint)
            }
            if foods == nil {
                loadingRow
            } else if foods?.isEmpty == true {
                Text("You have no foods of your own yet.").foregroundStyle(.secondary)
            } else if shown.isEmpty {
                Text("No foods match your search.").foregroundStyle(.secondary)
            } else {
                ForEach(shown) { food in
                    NavigationLink(value: EditorRoute.food(food.foodId)) { MyFoodRow(food: food) }
                }
            }
        } footer: {
            Text("Foods you created. Only you can see them. Search finds them too.")
        }
    }

    // MARK: Saved meals

    @ViewBuilder private var savedMealsSection: some View {
        let shown = (savedMeals ?? []).filter { filter.isEmpty || matches(filter, [$0.name]) }
        if savedMeals?.isEmpty == true {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "list.bullet.rectangle")
                        .font(.system(size: 36))
                        .foregroundStyle(.tertiary)
                    Text("No saved meals yet").font(.title3.bold())
                    Text("Add the foods you eat together.").foregroundStyle(.secondary)
                    Button("New saved meal") { path.append(.savedMeal(nil)) }
                        .buttonStyle(.glassProminent)
                        .padding(.top, 8)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 24)
            }
        } else {
            Section {
                Button { path.append(.savedMeal(nil)) } label: {
                    Label("New saved meal", systemImage: "plus.circle").foregroundStyle(Color.tint)
                }
                if savedMeals == nil {
                    loadingRow
                } else if shown.isEmpty {
                    Text("No saved meals match your search.").foregroundStyle(.secondary)
                } else {
                    ForEach(shown) { savedMeal in
                        NavigationLink(value: EditorRoute.savedMeal(savedMeal.savedMealId)) {
                            ManagedSavedMealRow(savedMeal: savedMeal)
                        }
                    }
                }
            } footer: {
                Text("Foods you log together in one step.")
            }
        }
    }

    @ViewBuilder private var loadingRow: some View {
        if let error {
            Text(error).foregroundStyle(Color.destructive)
        } else {
            ProgressView().frame(maxWidth: .infinity)
        }
    }

    // MARK: Loading

    private func load(force: Bool) async {
        switch segment {
        case .mine: if force || foods == nil || foodsStale { await loadFoods() }
        case .saved: if force || savedMeals == nil { await loadSavedMeals() }
        }
    }

    private func loadFoods() async {
        error = nil
        do {
            foods = try await store.api.myFoods()
            foodsStale = false
        } catch is CancellationError {
        } catch {
            self.error = ErrorText.describe(error)
        }
    }

    // Shows a saved change at once, so the list is right even when it cannot load again. Saved meals
    // show their foods' names and values, so they load again too.
    private func changeFoods(_ change: ([Food]) -> [Food]) {
        foods = foods.map(change)
        savedMeals = nil
        Task { await loadFoods() }
    }

    private func loadSavedMeals() async {
        error = nil
        do {
            savedMeals = try await store.api.savedMeals()
        } catch is CancellationError {
        } catch {
            self.error = SavedMealErrorText.describe(error)
        }
    }

    private func openSampleState() {
        #if DEBUG
        let lunch = AddTarget(date: store.todayDate, meal: .lunch)
        switch SampleScreen.current {
        case .foodsSaved: segment = .saved
        case .createFood: creating = CreateFoodContext()
        case .createFoodScan: creating = CreateFoodContext(target: lunch, barcode: "5014067009451", fromScan: true)
        case .foodCreated: creating = CreateFoodContext(target: lunch)
        case .foodEdit: path = [.food(SampleFoods.editedFoodId)]
        case .savedMealEdit, .savedMealConflict, .savedMealDelete:
            segment = .saved
            path = [.savedMeal(SampleFoods.savedMealIds[0])]
        default: break
        }
        #endif
    }
}

// The board's search field: a glass capsule under the segmented control, which stays in view.
private struct SearchField: View {
    let prompt: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(prompt, text: $text)
                .autocorrectionDisabled()
                .submitLabel(.search)
            if !text.isEmpty {
                Button("Clear", systemImage: "xmark.circle.fill") { text = "" }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .frame(height: 44)
        .glassEffect(.regular.interactive(), in: .capsule)
    }
}
