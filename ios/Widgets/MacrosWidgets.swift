import AppIntents
import SwiftUI
import WidgetKit

@main
struct MacrosWidgets: WidgetBundle {
    var body: some Widget {
        TodayWidget()
        TodayRingWidget()
        LogFoodControl()
    }
}

// Control Center, the Lock Screen and the Action button: opens Chat with the keyboard up.
struct LogFoodControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "log-food") {
            ControlWidgetButton(action: OpenChatIntent()) {
                Label("Log food", systemImage: "bubble.left")
            }
        }
        .displayName("Log food")
        .description("Opens the chat in macros, ready to type.")
    }
}

struct TodayIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Today"
}

struct TodayWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "today", intent: TodayIntent.self, provider: TodayProvider()) { entry in
            TodayWidgetView(entry: entry)
        }
        .configurationDisplayName("Kcal left")
        .description("What is left of today's goal, with protein, carbs and fat.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryInline, .accessoryCircular, .accessoryRectangular])
    }
}

struct TodayRingWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "today-ring", intent: TodayIntent.self, provider: TodayProvider()) { entry in
            TodayRingView(entry: entry)
        }
        .configurationDisplayName("Kcal ring")
        .description("What is left of today's goal, as a ring.")
        .supportedFamilies([.systemSmall])
    }
}

struct TodayEntry: TimelineEntry {
    let date: Date
    let state: TodayState
}

struct TodayProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> TodayEntry {
        TodayEntry(date: .now, state: .day(.sample, asOf: nil))
    }

    func snapshot(for configuration: TodayIntent, in context: Context) async -> TodayEntry {
        if context.isPreview { return placeholder(in: context) }
        return TodayEntry(date: .now, state: await TodayLoader.load())
    }

    // Refreshes from the server every 20 minutes, and starts the new day at midnight. The app asks
    // for a refresh whenever today changes in it.
    func timeline(for configuration: TodayIntent, in context: Context) async -> Timeline<TodayEntry> {
        let now = Date.now
        let state = await TodayLoader.load(now: now)
        var entries = [TodayEntry(date: now, state: state)]
        let midnight = Calendar.current.startOfDay(for: now.addingTimeInterval(86_400))
        if case .day(let snapshot, _) = state {
            let next = snapshot.newDay(Dates.isoDate(of: midnight, in: .current))
            entries.append(TodayEntry(date: midnight, state: .day(next, asOf: snapshot.fetchedAt)))
        }
        return Timeline(entries: entries, policy: .after(min(now.addingTimeInterval(20 * 60), midnight)))
    }
}
