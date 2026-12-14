import AppIntents
import SwiftUI

struct LoggedSnippetView: View {
    let answer: SiriAnswer
    let today: TodaySnapshot?
    let todayDate: IsoDate

    private var items: [Entry] { answer.cards.flatMap(\.result.items) }
    private var undone: Bool { !answer.cards.isEmpty && answer.cards.allSatisfy(\.undone) }
    private var canUndo: Bool { answer.cards.contains(where: \.canUndo) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(answer.cards.first.map { "macros · \($0.title(today: todayDate))" } ?? "macros")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.bottom, 8)
            if items.isEmpty {
                Text(answer.reply ?? "Nothing was logged.")
                    .font(.subheadline)
            } else {
                ForEach(items) { entry in
                    HStack {
                        Text(entry.foodLabel).lineLimit(1)
                        Spacer(minLength: 12)
                        Text(entry.nutrients.energyKcal.map { "\(Format.kcal($0)) kcal" } ?? "– kcal")
                            .font(.system(.subheadline, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    .font(.subheadline)
                    .strikethrough(undone)
                    .padding(.vertical, 4)
                }
            }
            if let today {
                Divider().padding(.vertical, 10)
                KcalLeftRow(day: today)
            }
            HStack(spacing: 8) {
                if canUndo {
                    Button(intent: UndoSiriLogIntent(turnId: answer.turnId.uuidString)) {
                        Text("Undo")
                    }
                }
                Button(intent: OpenChatIntent()) {
                    Label("Open chat", systemImage: "bubble.left")
                }
            }
            .buttonStyle(.bordered)
            .tint(.tint)
            .padding(.top, 14)
        }
        .padding()
    }
}

private struct KcalLeftRow: View {
    let day: TodaySnapshot

    var body: some View {
        HStack(spacing: 16) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(SiriNumbers.value(day))
                    .font(.system(size: 28, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(day.isOver ? Color.over : Color.primary)
                Text(SiriNumbers.unit(day))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .fixedSize()
            if day.kcalLeft != nil {
                VStack(spacing: 5) {
                    ForEach(SiriNumbers.macros(day), id: \.name) { macro in
                        HStack(spacing: 8) {
                            Text(macro.name.prefix(1))
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(.secondary)
                                .frame(width: 10, alignment: .leading)
                            SnippetBar(fraction: macro.amount.fraction, color: macro.color)
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct TodaySnippetView: View {
    let day: TodaySnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("macros · Today")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.bottom, 8)
            Text(SiriNumbers.value(day))
                .font(.system(size: 40, weight: .bold))
                .kerning(-1)
                .monospacedDigit()
                .foregroundStyle(day.isOver ? Color.over : Color.primary)
            Text(day.kcalGoal.map { "\(SiriNumbers.unit(day)) of \(Format.kcal($0))" } ?? SiriNumbers.unit(day))
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .padding(.top, 4)
            HStack(alignment: .bottom, spacing: 14) {
                ForEach(SiriNumbers.macros(day), id: \.name) { macro in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(macro.name)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(macro.grams)
                            .font(.system(size: 13, design: .monospaced))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                        if macro.amount.goal != nil {
                            SnippetBar(fraction: macro.amount.fraction, color: macro.color).padding(.top, 2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
            }
            .padding(.top, 18)
        }
        .padding()
    }
}

struct NoticeSnippetView: View {
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("macros")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.bottom, 4)
            Text(title).font(.headline)
            Text(detail).font(.subheadline).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
    }
}

private struct SnippetBar: View {
    let fraction: Double
    let color: Color

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.track)
                Capsule().fill(color).frame(width: proxy.size.width * fraction)
            }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }
}

private enum SiriNumbers {
    struct Macro {
        let name: String
        let amount: MacroAmount
        let color: Color

        var grams: AttributedString {
            var text = AttributedString(Format.nutrient(.proteinG, amount.value ?? 0))
            var rest = AttributedString(amount.goal.map { " / \(Format.nutrient(.proteinG, $0)) g" } ?? " g")
            rest.foregroundColor = .secondary
            text.append(rest)
            return text
        }
    }

    static func value(_ day: TodaySnapshot) -> String {
        if let left = day.kcalLeft { return Format.kcal(abs(left)) }
        return day.kcalEaten.map(Format.kcal) ?? "–"
    }

    static func unit(_ day: TodaySnapshot) -> String {
        guard day.kcalLeft != nil else { return "kcal eaten" }
        return day.isOver ? "kcal over" : "kcal left"
    }

    // Carbs and fat over their goal show in the over colour; protein's goal is a minimum.
    static func macros(_ day: TodaySnapshot) -> [Macro] {
        func color(_ amount: MacroAmount, _ base: Color) -> Color {
            (amount.value ?? 0) > (amount.goal ?? .infinity) ? .over : base
        }
        return [
            Macro(name: "Protein", amount: day.protein, color: .protein),
            Macro(name: "Carbs", amount: day.carbs, color: color(day.carbs, .carbs)),
            Macro(name: "Fat", amount: day.fat, color: color(day.fat, .fat)),
        ]
    }
}
