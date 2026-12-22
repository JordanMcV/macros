import PhotosUI
import SwiftUI

// The Chat tab: log food or ask about today in words. Each diary write shows as a card with Undo.
struct ChatScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(ChatModel.self) private var chat
    @Environment(DiaryStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var text = ""
    @State private var photo: Data?
    @State private var takingPhoto = false
    @State private var choosingPhoto = false
    @State private var picked: PhotosPickerItem?
    @State private var photoError: String?
    @State private var correcting: Correction?
    @State private var dictation = Dictation()
    @State private var vocabulary: [String] = []
    @State private var editing: EditTarget?
    @State private var confirmingClear = false
    @FocusState private var focused: Bool
    @State private var handledFocusRequests = 0

    struct EditTarget: Identifiable {
        var entry: Entry
        var date: IsoDate
        var id: String { entry.entryId }
    }

    // A label food whose values the user opened.
    struct Correction: Identifiable {
        var id: UUID
        var proposal: AssistantProposal
        var meal: Meal
        var date: IsoDate
        var photo: Data?
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    // The clear layer is at least as tall as the visible area, so a tap on empty
                    // space below a short chat also closes the keyboard. Buttons in the cards
                    // still take their own taps.
                    ZStack(alignment: .bottom) {
                    Color.clear.containerRelativeFrame(.vertical)
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(chat.messages) { message in
                            MessageView(message: message, onEdit: edit, onCorrect: correct)
                        }
                        if chat.isSending {
                            WorkingIndicator(text: chat.isReadingPhoto ? "Reading the label" : "Looking up your foods")
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { focused = false }
                }
                .defaultScrollAnchor(.bottom)
                .scrollBounceBehavior(.always)
                .scrollDismissesKeyboard(.immediately)
                .onChange(of: chat.messages.count) { scrollToBottom(proxy) }
                .onChange(of: chat.isSending) { scrollToBottom(proxy) }
            }
            .overlay {
                if app.assistantOff, chat.messages.isEmpty { ChatOffNotice() }
            }
            .background(Color.appBackground)
            .safeAreaInset(edge: .bottom) {
                composer
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }
            .navigationTitle("Chat")
            .navigationSubtitle("Today, \(Dates.longText(chat.day))")
            .navigationBarTitleDisplayMode(.large)
            .itemSheet($editing) { target in
                EntryEditSheet(entry: target.entry, date: target.date)
            }
            .itemSheet($correcting) { target in
                CreateFoodSheet(
                    target: AddTarget(date: target.date, meal: target.meal),
                    label: LabelScan(photo: target.photo ?? Data(), reading: target.proposal.label?.reading),
                    name: target.proposal.name, brand: target.proposal.brand,
                    onSave: { food in try await chat.confirmProposal(target.id, food: food) })
            }
            .fullScreenCover(isPresented: $takingPhoto) {
                ScanView(purpose: .takePhoto) { result in
                    takingPhoto = false
                    if case .photo(let data) = result { attach(data) }
                }
            }
            .photosPicker(isPresented: $choosingPhoto, selection: $picked, matching: .images)
            .onChange(of: picked) { _, item in
                guard let item else { return }
                picked = nil
                Task {
                    if let data = try? await item.loadTransferable(type: Data.self).flatMap(LabelPhoto.jpeg(from:)) {
                        attach(data)
                    } else {
                        photoError = "The photo could not be used."
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("New chat", systemImage: "square.and.pencil") { confirmingClear = true }
                        .disabled(chat.isSending || chat.messages.isEmpty)
                        .confirmationDialog("Start a new chat?", isPresented: $confirmingClear, titleVisibility: .visible) {
                            Button("Clear chat", role: .destructive) { chat.clear() }
                        }
                }
            }
        }
        .task {
            chat.startNewDayIfNeeded()
            takeFocusRequest()
            await loadVocabulary()
            #if DEBUG
            if SampleScreen.current == .chatLabelPhoto { photo = SampleLabel.photo }
            if SampleScreen.current == .chatVoice {
                dictation.showSample("Chicken curry with boiled rice for dinner, about a medium portion")
            }
            #endif
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { chat.startNewDayIfNeeded() }
            if phase == .background { Task { await dictation.cancel() } }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
            chat.startNewDayIfNeeded()
        }
        .onChange(of: chat.focusRequests) { takeFocusRequest() }
        .onDisappear { Task { await dictation.cancel() } }
    }

    private func takeFocusRequest() {
        guard chat.focusRequests != handledFocusRequests else { return }
        handledFocusRequests = chat.focusRequests
        if !dictation.isActive, !app.assistantOff { focused = true }
    }

    @ViewBuilder private var composer: some View {
        if dictation.isActive {
            VoiceComposer(dictation: dictation, canSend: !chat.isSending, onStop: stopDictation, onSend: sendDictation)
        } else {
            VStack(alignment: .trailing, spacing: 6) {
                if case .failed(let message) = dictation.phase {
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(Color.destructive)
                        .padding(.horizontal, 8)
                        .onTapGesture { dictation.dismissError() }
                }
                if let photoError {
                    Text(photoError)
                        .font(.footnote)
                        .foregroundStyle(Color.destructive)
                        .padding(.horizontal, 8)
                        .onTapGesture { self.photoError = nil }
                }
                ChatComposer(
                    text: $text, focused: $focused, photo: $photo, canSend: !chat.isSending, isOff: app.assistantOff,
                    onSend: sendText, onSpeak: startDictation, onTakePhoto: { takingPhoto = true },
                    onChoosePhoto: { choosingPhoto = true })
            }
        }
    }

    private func sendText() {
        let message = text
        let photo = photo
        guard !chat.isSending, photo != nil || !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        text = ""
        self.photo = nil
        Task { await chat.send(message, photo: photo) }
    }

    private func attach(_ data: Data) {
        photoError = nil
        photo = data
        focused = true
    }

    private func correct(_ id: UUID, _ item: ChatProposal) {
        correcting = Correction(
            id: id, proposal: item.proposal, meal: item.meal, date: item.date ?? chat.day, photo: chat.labelPhoto(for: id))
    }

    private func startDictation() {
        focused = false
        Task { await dictation.start(vocabulary: vocabulary) }
    }

    // The words go into the text field, so the user can correct them before sending.
    private func stopDictation() {
        Task {
            await dictation.stop()
            text = Dictation.join(text, dictation.transcript)
        }
    }

    private func sendDictation() {
        Task {
            await dictation.stop()
            text = Dictation.join(text, dictation.transcript)
            sendText()
        }
    }

    private func edit(_ entry: Entry, _ card: ChatCard) {
        editing = EditTarget(entry: chat.latestEntry(entry, in: card), date: card.result.date)
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo("bottom", anchor: .bottom) }
    }

    // The names of recent foods, so dictation spells them as the diary does.
    private func loadVocabulary() async {
        guard vocabulary.isEmpty, let recent = try? await store.api.recentFoods() else { return }
        var seen = Set<String>()
        vocabulary = recent.flatMap { [$0.food.name, $0.food.brand].compactMap { $0 } }
            .filter { seen.insert($0.lowercased()).inserted }
            .prefix(100)
            .map { $0 }
    }
}

private struct MessageView: View {
    let message: ChatMessage
    let onEdit: (Entry, ChatCard) -> Void
    let onCorrect: (UUID, ChatProposal) -> Void
    @Environment(ChatModel.self) private var chat

    var body: some View {
        switch message.kind {
        case .user(let text):
            UserBubble(message: message, text: text, isSending: chat.isSending) {
                Task { await chat.retry(message.id) }
            }
        case .reply(let text):
            VStack(alignment: .leading, spacing: 10) {
                Text(Self.markdown(text))
                    .font(.body)
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .padding(.horizontal, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                choices
            }
        case .card(let card):
            WriteCard(
                card: card, today: chat.day, undoing: chat.undoing.contains(message.id),
                onUndo: { Task { await chat.undo(message.id) } },
                onEdit: { onEdit($0, card) })
        case .proposal(let item):
            ProposalCard(
                item: item, today: chat.day, saving: chat.saving.contains(message.id), canAct: !chat.isSending,
                onMeal: { chat.setProposalMeal(message.id, $0) },
                onDate: { chat.setProposalDate(message.id, $0) },
                onSave: { Task { await chat.saveProposal(message.id) } },
                onDismiss: { chat.dismissProposal(message.id) },
                onEdit: { onCorrect(message.id, item) })
        case .notice(let text):
            VStack(spacing: 10) {
                SystemLine(text: text)
                choices
            }
        }
    }

    @ViewBuilder private var choices: some View {
        if let choices = message.choices {
            ChoiceCard(choices: choices, canChoose: !chat.isSending) { option in
                Task { await chat.choose(option, from: message.id) }
            }
        }
    }

    private static func markdown(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
    }
}

private struct UserBubble: View {
    let message: ChatMessage
    let text: String
    let isSending: Bool
    let onRetry: () -> Void
    @Environment(ChatModel.self) private var chat

    private var failure: SendFailure? { message.failure }

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if message.hasPhoto == true {
                PhotoThumbnail(id: message.id, label: "Photo you sent") { chat.photo(of: message) }
                    .frame(width: 196, height: 132)
                    .clipShape(.rect(cornerRadius: 20))
                    .opacity(failure == nil ? 1 : 0.6)
            }
            if !text.isEmpty { bubble }
            if let failure {
                failureLine(failure)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var bubble: some View {
        HStack {
            Spacer(minLength: 64)
            Text(text)
                .font(.body)
                .foregroundStyle(.white)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    Color.tintFill,
                    in: UnevenRoundedRectangle(
                        topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20))
                .opacity(failure == nil ? 1 : 0.6)
                .textSelection(.enabled)
        }
    }

    @ViewBuilder private func failureLine(_ failure: SendFailure) -> some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            HStack(spacing: 8) {
                Text(failure.text(at: context.date))
                    .font(.footnote)
                    .foregroundStyle(Color.destructive)
                    .monospacedDigit()
                if failure.retryable {
                    Button("Retry", action: onRetry)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.tint)
                        .buttonStyle(.borderless)
                        .disabled(isSending || !failure.canRetry(at: context.date))
                }
            }
        }
        .padding(.horizontal, 4)
        if let notice = failure.notice {
            SystemLine(text: notice).padding(.top, 6)
        }
    }
}

private struct SystemLine: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
    }
}

private struct WorkingIndicator: View {
    let text: String

    var body: some View {
        HStack(spacing: 10) {
            PulsingDots()
            Text(text)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color.card, in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

private struct PulsingDots: View {
    var body: some View {
        TimelineView(.animation(minimumInterval: 0.2)) { context in
            let step = Int(context.date.timeIntervalSinceReferenceDate * 3)
            HStack(spacing: 4) {
                ForEach(0..<3) { index in
                    Circle()
                        .fill(Color(.tertiaryLabel))
                        .frame(width: 7, height: 7)
                        .opacity((step - index) % 3 == 0 ? 1 : 0.4)
                }
            }
            .animation(.easeInOut(duration: 0.3), value: step)
        }
        .accessibilityHidden(true)
    }
}
