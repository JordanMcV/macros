import SwiftUI
import WidgetKit

struct TodayWidgetView: View {
    let entry: TodayEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        content
            .widgetURL(AppConfig.widgetDiaryURL)
            .containerBackground(for: .widget) { Color.card }
    }

    @ViewBuilder private var content: some View {
        switch (entry.state, family) {
        case (.day(let day, _), .accessoryInline):
            Label(Hero(day: day).inline, systemImage: "fork.knife")
        case (.day(let day, _), .accessoryCircular):
            LockRing(day: day)
        case (.day(let day, _), .accessoryRectangular):
            LockBars(day: day)
        case (_, .accessoryInline), (_, .accessoryCircular), (_, .accessoryRectangular):
            Text(entry.state.isSignedOut ? "Sign in" : "macros")
        case (.day(let day, let asOf), .systemMedium):
            MediumView(day: day, asOf: asOf)
        case (.day(let day, let asOf), _):
            SmallNumberView(day: day, asOf: asOf)
        default:
            NoDayView(signedOut: entry.state.isSignedOut)
        }
    }
}

struct TodayRingView: View {
    let entry: TodayEntry

    var body: some View {
        Group {
            if case .day(let day, let asOf) = entry.state {
                SmallRingView(day: day, asOf: asOf)
            } else {
                NoDayView(signedOut: entry.state.isSignedOut)
            }
        }
        .widgetURL(AppConfig.widgetDiaryURL)
        .containerBackground(for: .widget) { Color.card }
    }
}

extension TodayState {
    var isSignedOut: Bool {
        if case .signedOut = self { return true }
        return false
    }
}

// The big number: kcal left, kcal over, or kcal eaten without a goal.
private struct Hero {
    let day: TodaySnapshot

    var value: String {
        if let left = day.kcalLeft { return Format.kcal(abs(left)) }
        return day.kcalEaten.map(Format.kcal) ?? "–"
    }

    var unit: String {
        guard day.kcalLeft != nil else { return "kcal eaten" }
        return day.isOver ? "kcal over" : "kcal left"
    }

    var color: Color { day.isOver ? .over : .primary }
    var inline: String { "\(value) \(unit)" }
}

private struct HeroNumber: View {
    let day: TodaySnapshot
    var size: CGFloat = 40

    var body: some View {
        let hero = Hero(day: day)
        VStack(alignment: .leading, spacing: 4) {
            Text(hero.value)
                .font(.system(size: size, weight: .bold))
                .kerning(-1)
                .monospacedDigit()
                .foregroundStyle(hero.color)
                .lineLimit(1)
                .minimumScaleFactor(0.5)
                .widgetAccentable()
            Text(hero.unit)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct AsOf: View {
    let date: Date?

    var body: some View {
        if let date {
            Text("As of \(date, format: .dateTime.hour().minute())")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }
}

private struct Macro: Identifiable {
    let name: String
    let letter: String
    let amount: MacroAmount
    let color: Color
    // Over the goal shows in the over colour; protein's goal is a minimum.
    let isMinimum: Bool

    var id: String { name }
    var isOver: Bool { !isMinimum && (amount.value ?? 0) > (amount.goal ?? .infinity) }
    var barColor: Color { isOver ? .over : color }
    var grams: String { amount.value.map { Format.nutrient(.proteinG, $0) } ?? "?" }

    static func all(_ day: TodaySnapshot) -> [Macro] {
        [
            Macro(name: "Protein", letter: "P", amount: day.protein, color: .protein, isMinimum: true),
            Macro(name: "Carbs", letter: "C", amount: day.carbs, color: .carbs, isMinimum: false),
            Macro(name: "Fat", letter: "F", amount: day.fat, color: .fat, isMinimum: false),
        ]
    }
}

private struct Bar: View {
    let fraction: Double
    let color: Color
    var height: CGFloat = 5

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.track)
                Capsule().fill(color).frame(width: proxy.size.width * fraction).widgetAccentable()
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

private struct SmallNumberView: View {
    let day: TodaySnapshot
    let asOf: Date?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HeroNumber(day: day)
            AsOf(date: asOf).padding(.top, 2)
            Spacer(minLength: 6)
            if day.kcalLeft == nil {
                Text(Macro.all(day).map { "\($0.letter) \($0.grams) g" }.joined(separator: "\n"))
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(.secondary)
            } else {
                VStack(spacing: 6) {
                    ForEach(Macro.all(day)) { macro in
                        HStack(spacing: 8) {
                            Text(macro.letter)
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(.secondary)
                                .frame(width: 10, alignment: .leading)
                            Bar(fraction: macro.amount.fraction, color: macro.barColor)
                        }
                        .accessibilityElement()
                        .accessibilityLabel("\(macro.name) \(macro.grams) of \(macro.amount.goal.map { Format.nutrient(.proteinG, $0) } ?? "no goal") g")
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

private struct SmallRingView: View {
    let day: TodaySnapshot
    let asOf: Date?

    var body: some View {
        let hero = Hero(day: day)
        VStack(spacing: 8) {
            ZStack {
                Circle().stroke(Color.track, lineWidth: 10)
                Circle()
                    .trim(from: 0, to: day.kcalFraction)
                    .stroke(day.isOver ? Color.over : Color.tint, style: StrokeStyle(lineWidth: 10, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .widgetAccentable()
                VStack(spacing: 2) {
                    Text(hero.value)
                        .font(.system(size: 26, weight: .bold))
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                    Text(hero.unit)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 14)
            }
            .frame(width: 104, height: 104)
            .accessibilityElement(children: .combine)
            if let asOf {
                AsOf(date: asOf)
            } else {
                Text(Macro.all(day).map { "\($0.letter) \($0.grams)" }.joined(separator: " · "))
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct MediumView: View {
    let day: TodaySnapshot
    let asOf: Date?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top) {
                HeroNumber(day: day)
                Spacer(minLength: 8)
                if let asOf {
                    AsOf(date: asOf)
                } else {
                    Link(destination: AppConfig.widgetChatURL) {
                        Label("Log food", systemImage: "bubble.left")
                            .font(.subheadline.weight(.semibold))
                            .padding(.horizontal, 14)
                            .frame(height: 34)
                            .background(Color.tint.opacity(0.14), in: Capsule())
                            .foregroundStyle(Color.tint)
                    }
                }
            }
            Spacer(minLength: 8)
            HStack(alignment: .bottom, spacing: 14) {
                ForEach(Macro.all(day)) { macro in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(macro.name)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text("\(macro.grams)\(Text(macro.amount.goal.map { " / \(Format.nutrient(.proteinG, $0)) g" } ?? " g").foregroundStyle(.secondary))")
                            .font(.system(size: 13, design: .monospaced))
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                        if macro.amount.goal != nil {
                            Bar(fraction: macro.amount.fraction, color: macro.barColor)
                                .padding(.top, 2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

private struct NoDayView: View {
    let signedOut: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(signedOut ? "Sign in to macros" : "Can't reach macros")
                .font(.headline)
            Text("Tap to open the app.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

private struct LockRing: View {
    let day: TodaySnapshot

    var body: some View {
        Gauge(value: day.kcalFraction) {
            Text("kcal")
        } currentValueLabel: {
            Text(Hero(day: day).value).monospacedDigit()
        }
        .gaugeStyle(.accessoryCircularCapacity)
        .widgetAccentable()
        .accessibilityLabel(Hero(day: day).inline)
    }
}

private struct LockBars: View {
    let day: TodaySnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(Hero(day: day).inline)
                .font(.headline)
                .widgetAccentable()
            ForEach(Macro.all(day)) { macro in
                HStack(spacing: 6) {
                    Text(macro.letter).font(.system(size: 11, weight: .bold)).frame(width: 9, alignment: .leading)
                    Bar(fraction: macro.amount.fraction, color: .primary, height: 4)
                    Text("\(macro.grams)/\(macro.amount.goal.map { Format.nutrient(.proteinG, $0) } ?? "–")")
                        .font(.system(size: 11, design: .monospaced))
                        .frame(width: 58, alignment: .trailing)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
