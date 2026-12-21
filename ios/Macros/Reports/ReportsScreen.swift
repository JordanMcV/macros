import Charts
import SwiftUI

struct ReportsScreen: View {
    @Environment(DiaryStore.self) private var store
    @State private var period: ReportPeriod = .week
    @State private var report: Report?
    // Kept apart from the report, so a change of period does not blank the card.
    @State private var streak: LoggingStreak?
    @State private var loadedFor: String?
    @State private var error: Error?

    private var today: IsoDate { store.todayDate }
    private var from: IsoDate { Dates.addDays(today, 1 - period.rawValue) }
    private var requestKey: String { "\(from)-\(today)-\(store.revision)" }

    var body: some View {
        NavigationStack {
            content
                .background(Color.appBackground)
                .navigationTitle("Reports")
                .navigationSubtitle("\(Dates.shortText(from)) to \(Dates.shortText(today))")
                .navigationBarTitleDisplayMode(.large)
                .task(id: requestKey) { await load() }
                .onAppear { if loadedFor != nil { Task { await load() } } }
                .task {
                    #if DEBUG
                    if SampleScreen.current == .reports30 { period = .month }
                    if SampleScreen.current == .reports90 { period = .quarter }
                    #endif
                }
        }
    }

    @ViewBuilder private var content: some View {
        List {
            Section {
                HStack(alignment: .top, spacing: 16) {
                    StatView(label: "Logging streak", stat: ReportText.streak(streak?.current))
                    StatView(label: "Longest", stat: ReportText.streak(streak?.longest))
                }
                .padding(.vertical, 6)
            }
            Section {
                Picker("Period", selection: $period) {
                    ForEach(ReportPeriod.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
            }
            if let report, loadedFor?.hasPrefix(from) == true {
                // A failed refresh keeps the last report, and says it may be out of date.
                if let error {
                    Section {
                        if (error as? APIError) == .offline {
                            OfflineBanner { Task { await load() } }
                        } else {
                            OfflineBanner(
                                title: "The report did not refresh", message: ErrorText.describe(error),
                                systemImage: "exclamationmark.triangle"
                            ) { Task { await load() } }
                        }
                    }
                }
                ReportSections(report: report, today: today, period: period)
            } else if let error {
                Section {
                    LoadFailure(error: error, title: "The report did not load") { Task { await load() } }
                }
                .listRowBackground(Color.clear)
            } else {
                Section {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                }
                .listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(20)
        .scrollContentBackground(.hidden)
        .contentMargins(.bottom, 24, for: .scrollContent)
        .refreshable { await load() }
    }

    private func load() async {
        let key = requestKey
        let (from, to) = (from, today)
        do {
            let result = try await store.api.report(from: from, to: to)
            guard key == requestKey else { return }
            report = result
            streak = result.streak
            loadedFor = key
            error = nil
        } catch is CancellationError {
        } catch {
            guard key == requestKey else { return }
            self.error = error
            if loadedFor?.hasPrefix(from) != true { report = nil }
        }
    }
}

private struct StatView: View {
    let label: String
    let stat: ReportText.Stat

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.footnote).foregroundStyle(.secondary)
            Text(stat.value)
                .font(.system(size: 34, weight: .bold))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.6)
            Text(stat.detail).font(.footnote).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue("\(stat.atLeast ? "at least " : "")\(stat.value) \(stat.detail)")
    }
}

private struct ReportSections: View {
    let report: Report
    let today: IsoDate
    let period: ReportPeriod

    private var goal: (value: Double, since: IsoDate?)? { ReportBars.currentGoal(report.days) }
    private var bars: [ChartBar] {
        period == .quarter
            ? ReportBars.weekly(report.days, today: today) : ReportBars.daily(report.days, today: today, period: period)
    }

    var body: some View {
        Section { summary }
        Section {
            VStack(alignment: .leading, spacing: 14) {
                EnergyChart(bars: bars, goal: goal?.value, period: period)
                legend
                Divider()
                MacroSplitView(report: report)
            }
            .padding(.vertical, 8)
        } header: {
            HStack(alignment: .firstTextBaseline) {
                Text("Energy").font(.title2.bold()).foregroundStyle(Color(uiColor: .label))
                Spacer()
                if period == .quarter { Text("Weekly averages").font(.footnote).foregroundStyle(.secondary) }
            }
            .textCase(nil)
            .padding(.horizontal, -4)
        } footer: {
            let notes = ReportText.notes(report)
            if !notes.isEmpty { Text(notes) }
        }
    }

    private var summary: some View {
        let average = ReportText.average(report, goal: goal?.value)
        let adherence = ReportText.adherence(report)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 16) {
                StatView(label: "Daily average", stat: average)
                StatView(label: "At or under goal", stat: adherence)
            }
            if let difference = ReportText.goalDifference(report, today: today) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(ReportText.goalDifferenceText(difference.kcal))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ReportBars.jsRound(difference.kcal) > 0 ? Color.over : .primary)
                    Text("Goal plus exercise, across \(difference.days) \(difference.days == 1 ? "day" : "days")")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
            countsText
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 6)
    }

    private var countsText: Text {
        ReportText.counts(report).enumerated().reduce(Text("")) { text, item in
            let count = Text("\(item.element.count)").bold().foregroundStyle(.primary)
            return Text("\(text)\(item.offset == 0 ? "" : " · ")\(count) \(item.element.label)")
        }
    }

    private var legend: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 14) { legendItems }
            VStack(alignment: .leading, spacing: 6) { legendItems }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }

    @ViewBuilder private var legendItems: some View {
            if let goal {
                HStack(spacing: 6) {
                    GoalDash().frame(width: 16, height: 2)
                    Text("Goal \(Format.kcal(goal.value)) kcal\(goal.since.map { " from \(ReportBars.dayMonth($0))" } ?? "")")
                }
            }
            if bars.contains(where: { $0.over == true }) {
                HStack(spacing: 6) {
                    Swatch(color: .over)
                    Text("Over goal")
                }
            }
            if bars.contains(where: \.capped) {
                HStack(spacing: 6) {
                    Swatch(color: .track)
                    Text("Some energy unknown")
                }
            }
    }
}

struct Swatch: View {
    let color: Color

    var body: some View {
        RoundedRectangle(cornerRadius: 2).fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
    }
}

private struct GoalDash: View {
    var body: some View {
        Path { path in
            path.move(to: CGPoint(x: 0, y: 1))
            path.addLine(to: CGPoint(x: 16, y: 1))
        }
        .stroke(Color.primary.opacity(0.55), style: StrokeStyle(lineWidth: 1.5, dash: [3, 2]))
        .accessibilityHidden(true)
    }
}

struct EnergyChart: View {
    let bars: [ChartBar]
    let goal: Double?
    let period: ReportPeriod
    @State private var selected: String?

    private var top: Double { max(1, goal ?? 0, bars.compactMap(\.energy).max() ?? 0) }
    // The cap and the empty-day stub, in kcal at this chart's scale: 10 and 3 points of 150.
    private var cap: Double { top * 10 / 150 }
    private var stub: Double { top * 3 / 150 }

    // Selection changes nothing's size and is not animated. An animated change made Charts lag the
    // dimming by about a second and flash the bars, while the List row grew and shrank around a tip.
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            details
            chart
        }
        .sensoryFeedback(.selection, trigger: selected)
        .onChange(of: bars.map(\.key)) { select(nil) }
        .task {
            #if DEBUG
            if SampleScreen.current == .reports, bars.count > 1 { select(bars[bars.count - 2].key) }
            #endif
        }
        .transaction {
            $0.animation = nil
            $0.disablesAnimations = true
        }
    }

    private func select(_ key: String?) {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) { selected = key }
    }

    // The chosen bar's details, in a space as tall as the tallest of them, so choosing a bar never
    // moves the chart.
    private var details: some View {
        ZStack(alignment: .topLeading) {
            prompt.hidden()
            ForEach(bars) { BarDetails(bar: $0).hidden() }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topLeading) {
            if let bar = bars.first(where: { $0.key == selected }) {
                BarDetails(bar: bar)
            } else {
                prompt
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private var prompt: some View {
        Text(period == .quarter ? "Tap a bar for that week's average" : "Tap a bar for that day")
            .font(.subheadline)
            .foregroundStyle(.secondary)
    }

    private var chart: some View {
        Chart {
            ForEach(Array(bars.enumerated()), id: \.element.key) { index, bar in
                marks(bar, isLast: index == bars.count - 1)
            }
            if let goal {
                RuleMark(y: .value("Goal", goal))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                    .foregroundStyle(Color.primary.opacity(0.55))
                    .accessibilityLabel("Goal")
                    .accessibilityValue("\(Format.kcal(goal)) kcal")
            }
        }
        .chartYScale(domain: 0...(top + cap) * 1.04)
        .chartYAxis(.hidden)
        .chartXAxis {
            AxisMarks(values: bars.map(\.key)) { value in
                if let key = value.as(String.self), let text = axisText(key), !text.isEmpty {
                    AxisValueLabel(centered: true, collisionResolution: .disabled) {
                        Text(text)
                            .font(.caption2)
                            .fontWeight(bars.first { $0.key == key }?.now == true ? .semibold : .regular)
                            .fixedSize()
                    }
                }
            }
        }
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Rectangle().fill(.clear).contentShape(Rectangle())
                    .onTapGesture { location in
                        guard let frame = proxy.plotFrame.map({ geometry[$0] }), frame.contains(location),
                            let key: String = proxy.value(atX: location.x - frame.minX),
                            bars.contains(where: { $0.key == key })
                        else { return }
                        select(selected == key ? nil : key)
                    }
                    .accessibilityHidden(true)
            }
        }
        .frame(height: 190)
    }

    @ChartContentBuilder
    private func marks(_ bar: ChartBar, isLast: Bool) -> some ChartContent {
        let dimmed = selected != nil && selected != bar.key
        let color: Color = !bar.logged ? .track : bar.over == true ? .over : .tint
        let height = bar.logged ? bar.energy.map { max($0, stub) } ?? 0 : stub
        BarMark(x: .value("Day", bar.key), yStart: .value("Start", 0), yEnd: .value("Energy", height), width: .ratio(0.78))
            .foregroundStyle(color)
            .opacity(dimmed ? 0.3 : bar.partial ? 0.55 : 1)
            .clipShape(UnevenRoundedRectangle(topLeadingRadius: 4, bottomLeadingRadius: 2, bottomTrailingRadius: 2, topTrailingRadius: 4))
            .accessibilityLabel(bar.label)
            .accessibilityValue(ReportBars.spoken(bar).replacingOccurrences(of: "\(bar.label): ", with: ""))
        if bar.capped {
            BarMark(
                x: .value("Day", bar.key), yStart: .value("Start", height), yEnd: .value("Unknown", height + cap),
                width: .ratio(0.78)
            )
            .foregroundStyle(Color.track)
            .opacity(dimmed ? 0.3 : 1)
            .clipShape(UnevenRoundedRectangle(topLeadingRadius: 4, topTrailingRadius: 4))
            .accessibilityHidden(true)
        }
        if bar.now || (period == .quarter && isLast) {
            BarMark(
                x: .value("Day", bar.key), yStart: .value("Start", 0),
                yEnd: .value("Energy", height + (bar.capped ? cap : 0)), width: .ratio(0.78)
            )
            .foregroundStyle(.clear)
            .clipShape(UnevenRoundedRectangle(topLeadingRadius: 4, bottomLeadingRadius: 2, bottomTrailingRadius: 2, topTrailingRadius: 4))
            .annotation(position: .overlay) {
                UnevenRoundedRectangle(topLeadingRadius: 5, bottomLeadingRadius: 3, bottomTrailingRadius: 3, topTrailingRadius: 5)
                    .stroke(Color.primary, lineWidth: 1.5)
                    .opacity(dimmed ? 0.3 : 1)
                    .padding(-2)
            }
            .accessibilityHidden(true)
        }
    }

    // A 30-day label says only the day when its month is the one before it: "10 Nov", "17", "24".
    private func axisText(_ key: String) -> String? {
        guard let index = bars.firstIndex(where: { $0.key == key }) else { return nil }
        let axis = bars[index].axis
        guard period == .month, !axis.isEmpty else { return axis }
        let previous = bars[..<index].last { !$0.axis.isEmpty }
        guard let previous, previous.key.prefix(7) == key.prefix(7) else { return axis }
        return String(axis.split(separator: " ").first ?? "")
    }
}

private struct BarDetails: View {
    let bar: ChartBar

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(bar.label).font(.subheadline).foregroundStyle(.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(ReportBars.value(bar)).font(.figure(.title3, weight: .semibold))
                if bar.energy != nil { Text(bar.unit).font(.footnote).foregroundStyle(.secondary) }
                let delta = ReportBars.delta(bar)
                if !delta.isEmpty {
                    Text("· \(delta)").font(.subheadline).foregroundStyle(bar.over == true ? Color.over : .primary)
                }
            }
            let macros = ReportBars.macros(bar)
            if !macros.isEmpty { Text(macros).font(.figure(.footnote)).foregroundStyle(.secondary) }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct MacroSplitView: View {
    let report: Report

    var body: some View {
        if let shares = report.stats.macroSplit?.shares {
            VStack(alignment: .leading, spacing: 10) {
                GeometryReader { proxy in
                    HStack(spacing: 2) {
                        ForEach(Format.macros, id: \.self) { key in
                            MacroBar.color(key)
                                .frame(width: max(0, (proxy.size.width - 4) * (shares[key]?.percent ?? 0) / 100))
                        }
                    }
                    .clipShape(Capsule())
                }
                .frame(height: 10)
                .accessibilityElement()
                .accessibilityLabel(
                    Format.macros.map { "\(Format.label($0)) \(Int(ReportBars.jsRound(shares[$0]?.percent ?? 0))) percent" }
                        .joined(separator: ", "))
                Text("Share of energy, and the average per logged day")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                ForEach(Format.macros, id: \.self) { key in
                    let split = ReportText.split(key, report)
                    HStack(alignment: .firstTextBaseline) {
                        Swatch(color: MacroBar.color(key))
                        Text(Format.label(key)).fontWeight(.semibold)
                        Spacer()
                        Text("\(split.value) \(Text(split.rest).foregroundStyle(.secondary))")
                            .font(.figure(.subheadline))
                            .monospacedDigit()
                    }
                    .font(.subheadline)
                    .accessibilityElement(children: .combine)
                }
            }
        } else {
            Text("No macros logged in this period.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
    }
}
