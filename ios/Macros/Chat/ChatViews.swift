import SwiftUI

// A diary write in the chat: the entries it touched, their energy, and Undo.
struct WriteCard: View {
    let card: ChatCard
    let today: IsoDate
    let undoing: Bool
    let onUndo: () -> Void
    let onEdit: (Entry) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if !card.undone {
                    Image(systemName: card.tool == .deleteEntries ? "trash" : "checkmark")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(card.tool == .deleteEntries ? Color.secondary : Color.success)
                }
                Text(card.title(today: today))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(card.undone ? Color.secondary : Color.primary)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 4)

            ForEach(Array(card.result.items.enumerated()), id: \.element.entryId) { index, entry in
                if index > 0 { Divider().padding(.leading, 16) }
                if card.canEdit {
                    Button { onEdit(entry) } label: { row(entry) }
                        .buttonStyle(.plain)
                        .accessibilityHint("Edits the entry")
                } else {
                    row(entry)
                }
            }

            if card.canUndo {
                Divider()
                HStack(spacing: 10) {
                    total.frame(maxWidth: .infinity, alignment: .leading)
                    Button(action: onUndo) {
                        Text("Undo")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.tint)
                            .padding(.horizontal, 18)
                            .frame(height: 40)
                            .background(Color.tint.opacity(0.12), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .disabled(undoing)
                    .opacity(undoing ? 0.5 : 1)
                    .accessibilityLabel("Undo \(card.title(today: today).lowercased())")
                }
                .padding(.leading, 16)
                .padding(.trailing, 8)
                .padding(.vertical, 8)
            }
            if let error = card.undoError {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(Color.destructive)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
            }
        }
        .background(Color.card, in: .rect(cornerRadius: 22))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(card.title(today: today))
    }

    private func row(_ entry: Entry) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(entry.foodLabel)
                    .strikethrough(card.struck)
                    .foregroundStyle(card.struck || card.undone ? Color.secondary : Color.primary)
                    .lineLimit(2)
                Text(Format.quantity(of: entry.quantity, servingLabel: entry.servingLabel, conversion: entry.conversion))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            ValueUnit(value: entry.nutrients.energyKcal.map(Format.kcal) ?? "?", unit: "kcal")
                .foregroundStyle(card.struck || card.undone ? Color.secondary : Color.primary)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 52)
        .contentShape(.rect)
    }

    @ViewBuilder private var total: some View {
        let font = Font.figure(.callout, weight: .semibold)
        switch card.totalKcal {
        case .complete(let value):
            ValueUnit(value: Format.kcal(value), unit: "kcal", font: font)
        case .atLeast(let value, _):
            HStack(spacing: 4) {
                Text("at least").font(.footnote).foregroundStyle(.secondary)
                ValueUnit(value: Format.kcal(value), unit: "kcal", font: font)
            }
        case .unknown:
            Text("kcal unknown").font(.footnote).foregroundStyle(.secondary)
        }
    }
}

// The answers the assistant offers to its question, as one card. A tap sends the answer; then the
// card is inactive, as it is on an older message.
struct ChoiceCard: View {
    let choices: ChatChoices
    let canChoose: Bool
    let onChoose: (AssistantChoice) -> Void

    private var isActive: Bool { choices.isActive && canChoose }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(choices.options.enumerated()), id: \.offset) { index, option in
                if index > 0 { Divider().padding(.leading, 16) }
                Button { onChoose(option) } label: { row(option, chosen: choices.chosen == index) }
                    .buttonStyle(.plain)
                    .disabled(!isActive)
                    .opacity(isActive || choices.chosen == index ? 1 : 0.45)
                    .accessibilityLabel(Self.accessibilityLabel(option))
                    .accessibilityHint(isActive ? "Sends this answer" : "")
                    .accessibilityAddTraits(choices.chosen == index ? .isSelected : [])
            }
        }
        .background(Color.card, in: .rect(cornerRadius: 22))
        .accessibilityElement(children: .contain)
    }

    private func row(_ option: AssistantChoice, chosen: Bool) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(option.food?.name ?? option.label)
                    .font(.body)
                    .foregroundStyle(Color.primary)
                    .lineLimit(2)
                if let food = option.food {
                    Text([food.brand, food.servingLabel].compactMap { $0 }.joined(separator: " · "))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            if let kcal = option.food?.kcal {
                ValueUnit(value: Format.kcal(kcal), unit: "kcal")
            }
            if chosen {
                Image(systemName: "checkmark")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(Color.success)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 52)
        .contentShape(.rect)
    }

    static func accessibilityLabel(_ option: AssistantChoice) -> String {
        guard let food = option.food else { return option.label }
        var parts = [food.name, food.brand, food.servingLabel].compactMap { $0 }
        if let kcal = food.kcal { parts.append("\(Format.kcal(kcal)) kilocalories") }
        return parts.joined(separator: ", ")
    }
}

// The glass bar above the tab bar. The microphone shows while the field is empty, Send once it has text.
// The empty Chat tab when the server has no OpenRouter key.
struct ChatOffNotice: View {
    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "bubble.left")
                .font(.system(size: 40, weight: .light))
                .overlay {
                    Capsule()
                        .frame(width: 2.5, height: 56)
                        .background { Capsule().fill(Color.appBackground).padding(-2.5) }
                        .rotationEffect(.degrees(-42))
                }
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            Text("Chat is off")
                .font(.title2.bold())
                .padding(.top, 8)
            Text("This macros server has no OpenRouter key. Chat and label photos need one.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            Text("To turn it on, set \(Text("OPENROUTER_API_KEY").monospaced()) on the server.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.top, 6)
        }
        .fixedSize(horizontal: false, vertical: true)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 44)
        .accessibilityElement(children: .combine)
    }
}

struct ChatComposer: View {
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    @Binding var photo: Data?
    let canSend: Bool
    var isOff = false
    let onSend: () -> Void
    let onSpeak: () -> Void
    let onTakePhoto: () -> Void
    let onChoosePhoto: () -> Void

    private var placeholder: String {
        if isOff { return "Chat is off" }
        return photo == nil ? "Log food or ask about today" : "How much did you have?"
    }

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let photo { attachment(photo) }
            field
        }
        .padding(6)
        .frame(minHeight: 56)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 28))
        .disabled(isOff)
        .opacity(isOff ? 0.55 : 1)
    }

    private func attachment(_ photo: Data) -> some View {
        PhotoThumbnail(id: photo, label: "Photo to send") { photo }
            .frame(width: 96, height: 72)
            .clipShape(.rect(cornerRadius: 16))
            .overlay(alignment: .topTrailing) {
                Button { self.photo = nil } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white, .black.opacity(0.6))
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .offset(x: 10, y: -10)
                .accessibilityLabel("Remove photo")
            }
            .padding(.top, 6)
            .padding(.leading, 8)
    }

    private var field: some View {
        HStack(alignment: .bottom, spacing: 2) {
            Menu {
                Button("Take a photo", systemImage: "camera", action: onTakePhoto)
                Button("Choose a photo", systemImage: "photo.on.rectangle", action: onChoosePhoto)
            } label: {
                Image(systemName: "camera")
                    .font(.title3)
                    .foregroundStyle(Color.tint)
                    .frame(width: 44, height: 44)
                    .contentShape(.circle)
            }
            .accessibilityLabel("Add a photo of a label")
            TextField(placeholder, text: $text, axis: .vertical)
                .lineLimit(1...5)
                .focused(focused)
                .submitLabel(.send)
                .onSubmit(onSend)
                .padding(.vertical, 11)
                .onChange(of: text) { _, new in
                    let clamped = AssistantTurnRequest.clamp(new, to: AssistantTurnRequest.messageLimit)
                    if clamped != new { text = clamped }
                }
                .accessibilityLabel("Message")
            if isEmpty {
                Button(action: onSpeak) {
                    Image(systemName: "mic")
                        .font(.title3)
                        .foregroundStyle(Color.tint)
                        .frame(width: 44, height: 44)
                        .contentShape(.circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Speak")
            }
            if !isEmpty || photo != nil {
                Button(action: onSend) {
                    Image(systemName: "arrow.up")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(Color.tintFill, in: .circle)
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .opacity(canSend ? 1 : 0.4)
                .accessibilityLabel("Send")
                .accessibilityHint(canSend ? "" : "Waits for the reply to the last message")
            }
        }
    }
}

// The composer while dictating: the live transcript, a waveform, Stop and Send.
struct VoiceComposer: View {
    let dictation: Dictation
    let canSend: Bool
    let onStop: () -> Void
    let onSend: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Group {
                if dictation.transcript.isEmpty {
                    Text(dictation.phase == .starting ? "Getting ready" : "Listening").foregroundStyle(.secondary)
                } else {
                    Text(dictation.transcript)
                }
            }
            .font(.body)
            .lineSpacing(2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.updatesFrequently)

            HStack(spacing: 10) {
                Waveform(levels: dictation.levels)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("On this iPhone")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
                Button(action: onStop) {
                    Image(systemName: "stop.fill")
                        .font(.body)
                        .foregroundStyle(Color.tint)
                        .frame(width: 44, height: 44)
                        .background(Color.tint.opacity(0.12), in: .circle)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop listening")
                Button(action: onSend) {
                    Image(systemName: "arrow.up")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(Color.tintFill, in: .circle)
                }
                .buttonStyle(.plain)
                .disabled(!canSend || dictation.transcript.isEmpty)
                .opacity(canSend && !dictation.transcript.isEmpty ? 1 : 0.4)
                .accessibilityLabel("Send")
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.top, 16)
        .padding(.bottom, 12)
        .glassEffect(.regular, in: .rect(cornerRadius: 28))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Voice input")
    }
}

private struct Waveform: View {
    let levels: [Float]

    var body: some View {
        HStack(spacing: 3) {
            ForEach(levels.indices, id: \.self) { index in
                Capsule()
                    .fill(Color.tint)
                    .frame(width: 4, height: 6 + CGFloat(levels[index]) * 30)
            }
        }
        .frame(height: 36)
        .clipped()
        .animation(.linear(duration: 0.08), value: levels)
        .accessibilityHidden(true)
    }
}

// A food the assistant read from a web page or a label photo. The head names the source; nothing is
// saved until Save and log. A macro the source does not give shows as "unknown", never as zero. A label
// with values to check is saved from its form instead.
struct ProposalCard: View {
    let item: ChatProposal
    let today: IsoDate
    let saving: Bool
    let canAct: Bool
    let onMeal: (Meal) -> Void
    let onDate: (IsoDate) -> Void
    let onSave: () -> Void
    let onDismiss: () -> Void
    let onEdit: () -> Void
    @Environment(\.openURL) private var openURL
    @State private var choosingDate = false

    private var date: IsoDate { item.date ?? today }
    private var proposal: AssistantProposal { item.proposal }
    private var reading: LabelReading? { proposal.label?.reading }
    private var toCheck: Int { reading?.toCheck ?? 0 }

    private func needsCheck(_ key: NutrientKey) -> Bool {
        reading.map { $0.check.contains(key) || $0.notRead.contains(key) } ?? false
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if reading == nil { source } else { labelSource }
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(proposal.name)
                        .foregroundStyle(item.dismissed ? Color.secondary : Color.primary)
                        .lineLimit(2)
                    Text([proposal.brand, proposal.servingText].compactMap { $0 }.joined(separator: " · "))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                if let kcal = proposal.kcal {
                    ValueUnit(value: Format.kcal(kcal), unit: "kcal")
                        .foregroundStyle(
                            item.dismissed ? Color.secondary : needsCheck(.energyKcal) ? Color.over : Color.primary)
                } else {
                    Text("check").foregroundStyle(Color.over)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 6)
            .padding(.bottom, 10)
            .accessibilityElement(children: .combine)

            HStack(alignment: .top, spacing: 8) {
                macro("Protein", .proteinG, proposal.proteinG, color: .protein)
                macro("Carbs", .carbohydrateG, proposal.carbsG, color: .carbs)
                macro("Fat", .fatG, proposal.fatG, color: .fat)
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 12)

            if item.dismissed {
                Divider()
                Text("Not saved")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
            } else {
                Divider()
                mealRow
                Divider().padding(.leading, 16)
                dayRow
                Divider()
                buttons
                if let error = item.error {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Color.destructive)
                        .padding(.horizontal, 16)
                        .padding(.bottom, 12)
                }
            }
        }
        .background(Color.card, in: .rect(cornerRadius: 22))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("New food from \(proposal.sourceHost), not saved")
    }

    private var source: some View {
        Button {
            if let url = proposal.sourceUrl.flatMap(URL.init(string:)), url.scheme == "https" { openURL(url) }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.subheadline)
                    .foregroundStyle(Color.tint)
                Text(proposal.sourceHost)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.tint)
                    .lineLimit(1)
                badge
                Spacer(minLength: 8)
                Image(systemName: "arrow.up.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 4)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open \(proposal.sourceHost)")
        .accessibilityHint(proposal.sourceKind == .official ? "Official source" : "Not the official source")
    }

    private var labelSource: some View {
        HStack(spacing: 8) {
            Image(systemName: "list.bullet.rectangle.portrait")
                .font(.subheadline)
                .foregroundStyle(Color.tint)
            Text("Label photo").font(.subheadline.weight(.semibold))
            if toCheck > 0 { CheckBadge(text: Format.valuesToCheck(toCheck)) }
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 4)
        .accessibilityElement(children: .combine)
    }

    private var badge: some View {
        let official = proposal.sourceKind == .official
        let color = official ? Color.success : Color.over
        return Text(official ? "Official" : "Not official")
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(color.opacity(0.14), in: .capsule)
            .fixedSize()
    }

    private func macro(_ label: String, _ key: NutrientKey, _ value: Double?, color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                RoundedRectangle(cornerRadius: 2).fill(color).frame(width: 8, height: 8)
                Text(label).font(.footnote).foregroundStyle(.secondary)
            }
            if let value {
                ValueUnit(value: Format.quantity(value), unit: "g")
                    .foregroundStyle(needsCheck(key) ? Color.over : Color.primary)
            } else {
                Text(needsCheck(key) ? "check" : "unknown")
                    .font(.callout)
                    .foregroundStyle(needsCheck(key) ? Color.over : Color.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            (value.map { "\(label) \(Format.quantity($0)) grams" } ?? "\(label) unknown") + (needsCheck(key) ? ", check" : ""))
    }

    private var mealRow: some View {
        Menu {
            Picker("Meal", selection: Binding(get: { item.meal }, set: onMeal)) {
                ForEach(Meal.allCases) { meal in Text(meal.label).tag(meal) }
            }
        } label: {
            pickerLabel("Meal", value: item.meal.label)
        }
        .disabled(saving || !canAct)
        .accessibilityLabel("Meal: \(item.meal.label). Change meal")
    }

    private var dayRow: some View {
        let day = Dates.relativeText(date, today: today)
        return Button { choosingDate = true } label: { pickerLabel("Day", value: day) }
            .buttonStyle(.plain)
            .disabled(saving || !canAct)
            .accessibilityLabel("Day: \(day). Change day")
            .sheet(isPresented: $choosingDate) { DatePickerSheet(date: date, onPick: onDate) }
    }

    private func pickerLabel(_ title: String, value: String) -> some View {
        HStack {
            Text(title).foregroundStyle(Color.primary)
            Spacer()
            Text(value).foregroundStyle(Color.tint)
            Image(systemName: "chevron.up.chevron.down")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Color.tint)
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 52)
        .contentShape(.rect)
    }

    // A label read in full can be corrected from the card.
    private var edits: Bool { reading != nil && toCheck == 0 }

    private var buttons: some View {
        HStack(spacing: 8) {
            Button(action: edits ? onEdit : onDismiss) {
                Text(edits ? "Edit" : "Not this")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.primary)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .background(Color.track, in: .capsule)
            }
            .buttonStyle(.plain)
            .disabled(saving)
            Button(action: toCheck > 0 ? onEdit : onSave) {
                Group {
                    if saving {
                        ProgressView().tint(.white)
                    } else {
                        Text(toCheck > 0 ? "Check and save" : "Save and log").font(.subheadline.weight(.semibold))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(Color.tintFill, in: .capsule)
            }
            .buttonStyle(.plain)
            .disabled(saving || !canAct)
            .opacity(canAct ? 1 : 0.5)
            .accessibilityHint(
                toCheck > 0 ? "Opens the food to check its values" : "Saves the food to your foods and logs it")
        }
        .padding(8)
    }
}
