import SwiftUI

enum AppTab: Hashable {
    case diary, chat, foods, reports, add
}

struct MainView: View {
    @Environment(AppModel.self) private var app
    @Environment(DiaryStore.self) private var store
    @State private var tab: AppTab = .diary
    @State private var webPage: WebPage?
    @State private var showsSettings = false

    var body: some View {
        @Bindable var store = store
        TabView(selection: selection) {
            Tab("Diary", systemImage: "book.closed", value: AppTab.diary) {
                DiaryScreen()
            }
            Tab("Chat", systemImage: "bubble.left", value: AppTab.chat) {
                ChatScreen()
            }
            Tab("Foods", systemImage: "fork.knife", value: AppTab.foods) {
                FoodsScreen()
            }
            Tab("Reports", systemImage: "chart.bar", value: AppTab.reports) {
                ReportsScreen()
            }
            // The prominent role puts this tab apart, as the glass button beside the tab bar. Choosing
            // it opens Add food and keeps the current tab.
            Tab("Add food", systemImage: "plus", value: AppTab.add, role: .prominent) {
                Color.clear
            }
        }
        .tabViewBottomAccessory(isEnabled: app.toasts.current != nil) {
            UndoBar()
        }
        .itemSheet($store.addTarget) { target in
            AddFoodSheet(target: target)
        }
        // The tab bar holds 5 items with Add food, so Settings opens from the Diary toolbar.
        .sheet(isPresented: $showsSettings) { SettingsSheet() }
        .sheet(item: $webPage) { page in
            SafariView(url: page.url).ignoresSafeArea()
        }
        .environment(\.openWeb, OpenWebAction { webPage = WebPage(path: $0) })
        .environment(\.openSettings, { showsSettings = true })
        .task { await openSampleScreen() }
        .onOpenURL(perform: openWidgetLink)
    }

    // The widgets open today in Diary, or Chat with the keyboard up.
    private func openWidgetLink(_ url: URL) {
        guard url.scheme == AppConfig.callbackScheme else { return }
        switch url.host() {
        case "diary":
            store.selectedDate = store.todayDate
            tab = .diary
        case "chat":
            tab = .chat
            app.chat.requestFocus()
        default:
            break
        }
    }

    private var selection: Binding<AppTab> {
        Binding(
            get: { tab },
            set: { next in
                if next == .add {
                    let date = tab == .diary ? store.selectedDate : store.todayDate
                    store.addTarget = AddTarget(date: date, meal: store.defaultMeal())
                } else {
                    tab = next
                }
            })
    }
}

// Settings opens web pages over its own sheet.
private struct SettingsSheet: View {
    @State private var webPage: WebPage?

    var body: some View {
        SettingsScreen()
            .sheet(item: $webPage) { page in
                SafariView(url: page.url).ignoresSafeArea()
            }
            .environment(\.openWeb, OpenWebAction { webPage = WebPage(path: $0) })
    }
}

struct UndoBar: View {
    @Environment(AppModel.self) private var app
    @Environment(DiaryStore.self) private var store

    var body: some View {
        if let toast = app.toasts.current {
            HStack(spacing: 10) {
                Image(systemName: toast.isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(toast.isError ? Color.destructive : Color.success)
                Text(toast.message)
                    .font(.subheadline)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let action = toast.action {
                    Button(actionTitle(action)) {
                        app.toasts.dismiss()
                        Task { await store.perform(action) }
                    }
                    .font(.subheadline.weight(.semibold))
                    .buttonStyle(.borderless)
                }
            }
            .padding(.horizontal, 16)
            .accessibilityElement(children: .contain)
            .accessibilityAddTraits(.updatesFrequently)
        }
    }

    private func actionTitle(_ action: ToastCenter.Toast.Action) -> String {
        if case .redo = action { return "Redo" }
        return "Undo"
    }
}

extension MainView {
    // Sample mode: open the screen that -screen names.
    func openSampleScreen() async {
        #if DEBUG
        guard let screen = SampleScreen.current else { return }
        try? await Task.sleep(for: .milliseconds(600))
        switch screen {
        case .addFood, .foodSheet, .meals, .scan, .quickAdd, .scanLabel, .createFoodLabel, .labelNotRead, .addFoodChatOff:
            store.addTarget = AddTarget(date: store.todayDate, meal: .lunch)
        case .undo:
            app.toasts.show("Added Wholemeal bread, sliced pan to lunch.", action: .undo(operationId: "sample"))
        case .chatOff:
            app.chat.clear()
            tab = .chat
        case .chat, .chatVoice:
            app.chat.clear()
            tab = .chat
            await app.chat.send("Two slices of toast and a banana for breakfast")
            await app.chat.send("And a glass of milk")
        case .chatQuestion:
            app.chat.clear()
            tab = .chat
            await app.chat.send("Two slices of toast for lunch")
            await app.chat.send("And some yoghurt")
        case .chatLookup:
            app.chat.clear()
            tab = .chat
            await app.chat.send("Log a regular sweet popcorn from Cineworld")
            await app.chat.send("Log the Odeon medium sweet popcorn for lunch tomorrow")
        case .chatLabel:
            app.chat.clear()
            tab = .chat
            await app.chat.send("Two slices of this brown soda bread for lunch", photo: SampleLabel.photo)
        case .chatLabelCheck:
            app.chat.clear()
            tab = .chat
            await app.chat.send("Three slices of this one", photo: SampleLabel.photo)
        case .chatLabelPhoto:
            app.chat.clear()
            tab = .chat
        case .chatStates:
            app.chat.clear()
            tab = .chat
            await app.chat.send("Half a pizza")
            await app.chat.send("A bowl of chicken soup")
        case .settings, .health, .goals, .goalsBackdated, .dataSources:
            showsSettings = true
        case .reports, .reports30, .reports90:
            tab = .reports
        case .foods, .foodsSaved, .createFood, .createFoodScan, .foodCreated, .savedMealEdit, .savedMealConflict, .savedMealDelete,
            .foodEdit:
            tab = .foods
        default:
            break
        }
        #endif
    }
}
