import AppIntents
import OSLog

private let logger = Logger(subsystem: "dev.macros.app", category: "Siri")

struct LogFoodIntent: AppIntent {
    static let title: LocalizedStringResource = "Log food"
    static let description = IntentDescription("Logs food to today with the macros assistant.")

    @Parameter(title: "Food", requestValueDialog: "What did you eat?")
    var food: String

    @Dependency private var app: AppModel

    // The assistant may ask more than once, for example for each of two foods.
    private static let choiceRounds = 3

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetIntent {
        if let block = await app.readyForSiri() {
            let notice = Self.notice(block)
            return .result(dialog: notice.dialog, snippetIntent: notice.snippet)
        }
        var turn = await app.chat.sendFromSiri(food)
        var rounds = 0
        while case .answered(let answer) = turn, !answer.choices.isEmpty, let from = answer.choicesMessageId,
            rounds < Self.choiceRounds
        {
            rounds += 1
            guard let index = try await ask(answer.choices.map(\.label), answer.reply ?? "Which one?") else { break }
            turn = await app.chat.chooseFromSiri(answer.choices[index], from: from)
        }
        switch turn {
        case .busy:
            return .result(
                dialog: "Macros is still sending a message. Try again in a moment.",
                snippetIntent: NoticeSnippetIntent(title: "Still sending", detail: "A message from the app is on its way."))
        case .failed(let failure):
            logger.warning("[Siri] Log food failed: \(failure.line, privacy: .public)")
            if failure == .offline {
                let notice = Self.notice(.unreachable)
                return .result(dialog: notice.dialog, snippetIntent: notice.snippet)
            }
            return .result(
                dialog: "\(failure.notice ?? failure.line)",
                snippetIntent: NoticeSnippetIntent(title: "Not logged", detail: failure.notice ?? failure.line))
        case .answered(let answer):
            let today = app.diary.days[app.today].map { TodaySnapshot(day: $0, fetchedAt: .now) }
            return .result(
                dialog: "\(SiriText.logged(answer, today: today))",
                snippetIntent: LoggedSnippetIntent(turnId: answer.turnId.uuidString))
        }
    }

    private nonisolated func ask(_ labels: [String], _ question: String) async throws -> Int? {
        let options = labels.map { IntentChoiceOption(title: "\($0)") }
        let picked = try await requestChoice(between: options, dialog: IntentDialog("\(question)"))
        return options.firstIndex(of: picked)
    }

    static func notice(_ block: AppModel.SiriBlock) -> (dialog: IntentDialog, snippet: NoticeSnippetIntent) {
        switch block {
        case .signedOut:
            ("You need to sign in to Macros first.", NoticeSnippetIntent(title: "Sign in to macros", detail: "Open the app to sign in."))
        case .unreachable:
            (
                "I can’t reach Macros. Check that Tailscale is on.",
                NoticeSnippetIntent(title: "Can’t reach macros", detail: "Check that Tailscale is on. Nothing was logged.")
            )
        }
    }
}

struct KcalLeftIntent: AppIntent {
    static let title: LocalizedStringResource = "Kcal left today"
    static let description = IntentDescription("Says what is left of today's goal, with protein, carbs and fat.")

    @Dependency private var app: AppModel

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetIntent {
        if let block = await app.readyForSiri() {
            let notice = LogFoodIntent.notice(block)
            return .result(dialog: notice.dialog, snippetIntent: notice.snippet)
        }
        let date = app.today
        await app.diary.load(date)
        guard let day = app.diary.days[date], app.diary.loadErrors[date] == nil else {
            let notice = LogFoodIntent.notice(.unreachable)
            return .result(dialog: notice.dialog, snippetIntent: notice.snippet)
        }
        let snapshot = TodaySnapshot(day: day, fetchedAt: .now)
        return .result(dialog: "\(SiriText.left(snapshot))", snippetIntent: TodaySnippetIntent())
    }
}

struct UndoSiriLogIntent: AppIntent {
    static let title: LocalizedStringResource = "Undo log"
    static let isDiscoverable = false

    @Parameter(title: "Turn") var turnId: String
    @Dependency private var app: AppModel

    init() {}
    init(turnId: String) { self.turnId = turnId }

    @MainActor
    func perform() async throws -> some IntentResult {
        if let id = UUID(uuidString: turnId) { await app.chat.undoSiriTurn(id) }
        LoggedSnippetIntent.reload()
        return .result()
    }
}

struct LoggedSnippetIntent: SnippetIntent {
    static let title: LocalizedStringResource = "Logged food"
    static let isDiscoverable = false

    @Parameter(title: "Turn") var turnId: String
    @Dependency private var app: AppModel

    init() {}
    init(turnId: String) { self.turnId = turnId }

    @MainActor
    func perform() async throws -> some IntentResult & ShowsSnippetView {
        guard let id = UUID(uuidString: turnId), case .answered(let answer) = app.chat.siriTurn(id) else {
            return .result(view: NoticeSnippetView(title: "Not logged", detail: "Open the chat to see what happened."))
        }
        let today = app.diary.days[app.today].map { TodaySnapshot(day: $0, fetchedAt: .now) }
        return .result(view: LoggedSnippetView(answer: answer, today: today, todayDate: app.today))
    }
}

struct TodaySnippetIntent: SnippetIntent {
    static let title: LocalizedStringResource = "Today"
    static let isDiscoverable = false

    @Dependency private var app: AppModel

    @MainActor
    func perform() async throws -> some IntentResult & ShowsSnippetView {
        guard let day = app.diary.days[app.today] else {
            return .result(view: NoticeSnippetView(title: "Can’t reach macros", detail: "Check that Tailscale is on."))
        }
        return .result(view: TodaySnippetView(day: TodaySnapshot(day: day, fetchedAt: .now)))
    }
}

struct NoticeSnippetIntent: SnippetIntent {
    static let title: LocalizedStringResource = "Notice"
    static let isDiscoverable = false

    @Parameter(title: "Title") var title: String
    @Parameter(title: "Detail") var detail: String

    init() {}
    init(title: String, detail: String) {
        self.title = title
        self.detail = detail
    }

    func perform() async throws -> some IntentResult & ShowsSnippetView {
        .result(view: NoticeSnippetView(title: title, detail: detail))
    }
}

struct MacrosShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: LogFoodIntent(),
            phrases: ["Log food in \(.applicationName)", "Log a meal with \(.applicationName)"],
            shortTitle: "Log food", systemImageName: "bubble.left")
        AppShortcut(
            intent: KcalLeftIntent(),
            phrases: ["How much is left in \(.applicationName)", "How many calories are left in \(.applicationName)"],
            shortTitle: "Kcal left", systemImageName: "fork.knife")
    }
}

// What Siri says. Short lines built from the numbers, not the assistant's reply.
enum SiriText {
    static func logged(_ answer: SiriAnswer, today: TodaySnapshot?) -> String {
        let logTools: Set<AssistantTool> = [.logFoods, .quickAdd, .logSavedMeal]
        let items = answer.cards.flatMap(\.result.items)
        guard !answer.cards.isEmpty, answer.cards.allSatisfy({ logTools.contains($0.tool) }), !items.isEmpty else {
            return answer.reply ?? "Done."
        }
        let what = items.count == 1 ? items[0].foodLabel : "\(items.count) items"
        let kcal = items.compactMap(\.nutrients.energyKcal).reduce(0, +)
        var line = "Logged \(what), \(Format.kcal(kcal)) kcal."
        if let today, let left = kcalLeftPhrase(today) { line += " You have \(left)." }
        return line
    }

    static func left(_ day: TodaySnapshot) -> String {
        let amounts = [("Protein", day.protein), ("carbs", day.carbs), ("fat", day.fat)]
        let macros = amounts.enumerated().map { index, item in
            let (name, amount) = item
            var text = "\(name) \(Format.nutrient(.proteinG, amount.value ?? 0))"
            if let goal = amount.goal { text += " of \(Format.nutrient(.proteinG, goal))" }
            return index == 0 ? text + " grams" : text
        }
        let head = kcalLeftPhrase(day) ?? "\(Format.kcal(day.kcalEaten ?? 0)) kcal eaten"
        return "\(head). \(macros.joined(separator: ", "))."
    }

    private static func kcalLeftPhrase(_ day: TodaySnapshot) -> String? {
        guard let left = day.kcalLeft else { return nil }
        return left < 0 ? "\(Format.kcal(-left)) kcal over" : "\(Format.kcal(left)) kcal left"
    }
}
