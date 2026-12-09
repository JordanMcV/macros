import SwiftUI

// The saved meal editor's food picker: Add food's search and lists, without logging. Choosing a
// food and its amount hands them back.
struct FoodPickerSheet: View {
    let title: String
    let subtitle: String
    let actionLabel: String
    let onPick: (Food, Quantity) -> Void
    @Environment(DiaryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var tab: FoodTab = .search
    @State private var text = ""
    @State private var model = FoodLists()
    @State private var selected: ListedFood?

    private static let tabs: [FoodTab] = [.search, .recent, .frequent, .mine]
    private var filter: String { text.trimmingCharacters(in: .whitespaces) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    FoodResults(model: model, tab: tab, filter: filter, items: model.items(tab: tab, filter: filter, scanned: nil)) {
                        selected = $0
                    }
                } header: {
                    FoodTabChips(tabs: Self.tabs, selection: $tab)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle(title)
            .navigationSubtitle(subtitle)
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Name, brand or barcode")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
            .task(id: "\(tab.rawValue)|\(filter)") { await model.load(tab: tab, text: filter, api: store.api) }
            .sheet(item: $selected) { listed in
                FoodServingSheet(listed: listed, actionLabel: actionLabel) { quantity in
                    onPick(listed.food, quantity)
                    dismiss()
                }
            }
        }
        .presentationDetents([.large])
    }
}
