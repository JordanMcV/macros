import SwiftUI

struct SettingsScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(HealthSync.self) private var health
    @Environment(\.openWeb) private var openWeb
    @Environment(\.openURL) private var openURL
    @State private var confirmingSignOut = false
    @State private var path: [SettingsPage] = []
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    NavigationLink("Goals", value: SettingsPage.goals)
                }
                healthSection
                if health.enabled {
                    Section("Writes") {
                        StatusRow(title: "Food energy and nutrients", on: health.access.food)
                        StatusRow(title: "Water", on: health.access.water)
                    }
                    Section {
                        Text("Active energy")
                        Text("Resting energy")
                        Text("Steps")
                        Text("Weight")
                        Button("Change in the Health app") { openURL(URL(string: "x-apple-health://")!) }
                    } header: {
                        Text("Reads")
                    } footer: {
                        Text("iOS does not tell apps which reads you allowed. Active energy becomes Exercise in the diary.")
                    }
                }
                Section("Connection") {
                    LabeledContent("Server", value: AppConfig.serverURL.host() ?? "")
                    LabeledContent("Status") {
                        StatusLabel(on: app.reachable, onText: "Connected", offText: "Can't reach")
                    }
                }
                Section("Account") {
                    LabeledContent("Linked as", value: app.me?.user.name ?? "")
                    Button("Manage this iPhone on the web") { openWeb("/account") }
                    Button("Sign out", role: .destructive) { confirmingSignOut = true }
                        .foregroundStyle(Color.destructive)
                }
                Section("About") {
                    NavigationLink("Data sources", value: SettingsPage.dataSources)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.appBackground)
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
            .confirmationDialog("Sign out of macros on this iPhone?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) { Task { await app.signOut() } }
            } message: {
                Text("Apple Health keeps what macros wrote.")
            }
            .navigationDestination(for: SettingsPage.self) { page in
                switch page {
                case .goals: GoalsScreen()
                case .dataSources: DataSourcesScreen()
                }
            }
            .task { await health.refreshAccess() }
            .task {
                #if DEBUG
                if [.goals, .goalsBackdated].contains(SampleScreen.current) { path = [.goals] }
                if SampleScreen.current == .dataSources { path = [.dataSources] }
                #endif
            }
        }
    }

    @ViewBuilder private var healthSection: some View {
        Section {
            if !health.store.isAvailable {
                Text("This device has no Apple Health.").foregroundStyle(.secondary)
            } else if !health.enabled {
                Button("Connect Apple Health") { Task { await health.connectHealth() } }
            } else {
                LabeledContent("Last sync") {
                    if health.waiting {
                        Text("Waiting to continue")
                    } else if health.running {
                        Text("Syncing")
                    } else if let lastSync = health.lastSync {
                        Text(Format.lastSync(lastSync))
                    } else {
                        Text("Never")
                    }
                }
                if let progress = health.progress {
                    VStack(alignment: .leading, spacing: 8) {
                        LabeledContent("Backfill") {
                            Text("\(progress.done) / \(progress.total) days").font(.figure(.callout))
                        }
                        ProgressView(value: Double(progress.done), total: Double(max(progress.total, 1)))
                    }
                }
                if let error = health.lastError {
                    Text(error).foregroundStyle(Color.destructive)
                }
                Button("Sync now") { Task { await health.syncAll() } }
                    .disabled(health.running)
            }
        } header: {
            Text("Apple Health")
        }
    }
}

enum SettingsPage: Hashable {
    case goals, dataSources
}

struct StatusRow: View {
    let title: String
    let on: Bool

    var body: some View {
        LabeledContent(title) { StatusLabel(on: on) }
    }
}

struct StatusLabel: View {
    let on: Bool
    var onText = "On"
    var offText = "Off"

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(on ? Color.success : Color.secondary)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)
            Text(on ? onText : offText)
        }
    }
}
