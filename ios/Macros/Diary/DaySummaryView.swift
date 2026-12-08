import SwiftUI

// The web Summary: what remains of the energy goal, the sum behind it, and the macros.
struct DaySummaryView: View {
    let day: Day
    var onSetGoal: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let energy = day.remaining?.energyKcal {
                energyHero(energy)
            } else {
                noGoal
            }
            ForEach(Format.macros, id: \.self) { key in
                MacroBar(key: key, total: day.totals.nutrients[key], goal: day.goal?[key])
            }
            if let note = Format.unknownNote(
                ([.energyKcal] + Format.macros).map { ($0, day.totals.nutrients[$0]) })
            {
                Text(note)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 6)
    }

    private func energyHero(_ energy: RemainingValue) -> some View {
        let over = energy.remaining < 0
        let atLeast = energy.unknownEntries > 0
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(Format.kcal(abs(energy.remaining)))
                    .font(.system(size: 52, weight: .bold))
                    .kerning(-1.2)
                    .foregroundStyle(over ? Color.over : Color.primary)
                    .monospacedDigit()
                Text(over ? "kcal over" : "kcal left")
                    .font(.body)
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(
                "\(atLeast ? (over ? "at least " : "at most ") : "")\(Format.kcal(abs(energy.remaining))) \(over ? "kcal over" : "kcal left")")
            Text(
                "\(Format.kcal(energy.goal)) goal − \(atLeast ? "at least " : "")\(Format.kcal(energy.food)) food + \(Format.kcal(energy.exercise)) exercise"
            )
            .font(.system(size: 14, design: .monospaced))
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
        }
    }

    private var noGoal: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(totalText(day.totals.nutrients.energyKcal))
                    .font(.system(size: 52, weight: .bold))
                    .kerning(-1.2)
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                Text("eaten")
                    .foregroundStyle(.secondary)
            }
            Text("No goal for this date. [Set a goal](macros-app://goals) to see what remains.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .environment(\.openURL, OpenURLAction { _ in
                    onSetGoal()
                    return .handled
                })
        }
    }

    private func totalText(_ total: TotalSummary) -> String {
        switch total {
        case .complete(let value): "\(Format.kcal(value)) kcal"
        case .atLeast(let value, _): "at least \(Format.kcal(value)) kcal"
        case .unknown: "unknown"
        }
    }
}

struct MacroBar: View {
    let key: NutrientKey
    let total: TotalSummary
    let goal: Double?

    private var color: Color { Self.color(key) }

    static func color(_ key: NutrientKey) -> Color {
        switch key {
        case .proteinG: .protein
        case .carbohydrateG: .carbs
        default: .fat
        }
    }

    var body: some View {
        VStack(spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(Format.label(key))
                    .font(.subheadline.weight(.semibold))
                Spacer()
                HStack(spacing: 0) {
                    if case .atLeast = total {
                        Text("at least ").font(.subheadline)
                    }
                    Text(value).font(.figure(.subheadline))
                    Text(goal.map { " / \(Format.nutrient(key, $0)) g" } ?? " g")
                        .font(.figure(.subheadline))
                        .foregroundStyle(.secondary)
                }
                .monospacedDigit()
            }
            if let goal, goal > 0 {
                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.track)
                        Capsule().fill(color)
                            .frame(width: proxy.size.width * min(1, (total.value ?? 0) / goal))
                    }
                }
                .frame(height: 6)
                .accessibilityHidden(true)
            }
        }
    }

    private var value: String {
        total.value.map { Format.nutrient(key, $0) } ?? "unknown"
    }
}
