import AVFoundation
import Foundation
import Observation
import Speech

// The audio side of one dictation, ready to record. `start` turns the microphone on; `finish`
// stops it and waits for the last words; `cancel` stops it and drops them.
@MainActor
protocol DictationRecording: AnyObject {
    func start() throws
    func finish() async
    func cancel() async
}

// Dictation for the chat composer: SpeechAnalyzer with SpeechTranscriber, on this iPhone. The audio
// never leaves the device. Food names from the recent foods go in as contextual strings.
@MainActor
@Observable
final class Dictation {
    enum Phase: Equatable {
        case idle
        case starting
        case listening
        case stopping
        case failed(String)
    }

    typealias Prepare = @MainActor (
        _ vocabulary: [String], _ onResult: @escaping @MainActor (String, Bool) -> Void,
        _ onLevel: @escaping @Sendable (Float) -> Void
    ) async throws -> any DictationRecording

    private(set) var phase: Phase = .idle
    private(set) var finalized = ""
    private(set) var volatile = ""
    // The microphone level of the last buffers, 0...1, oldest first, for the waveform.
    private(set) var levels: [Float] = Array(repeating: 0, count: 16)

    var transcript: String { Self.join(finalized, volatile).trimmingCharacters(in: .whitespaces) }
    var isActive: Bool { phase == .starting || phase == .listening }

    @ObservationIgnored private let requestPermission: @MainActor () async -> Bool
    @ObservationIgnored private let prepare: Prepare
    @ObservationIgnored private var recording: (any DictationRecording)?
    @ObservationIgnored private var startTask: Task<Void, Never>?
    @ObservationIgnored private var interruptions: (any NSObjectProtocol)?
    // Each start, stop and cancel moves it on. Start-up work that resumes under an older value
    // stops there and never turns the microphone on.
    @ObservationIgnored private var generation = 0

    init(
        requestPermission: @escaping @MainActor () async -> Bool = { await AVAudioApplication.requestRecordPermission() },
        prepare: @escaping Prepare = SpeechRecording.prepare
    ) {
        self.requestPermission = requestPermission
        self.prepare = prepare
    }

    func start(vocabulary: [String]) async {
        switch phase {
        case .idle, .failed: break
        default: return
        }
        generation += 1
        let current = generation
        finalized = ""
        volatile = ""
        levels = levels.map { _ in 0 }
        phase = .starting
        let task = Task { await startUp(current, vocabulary: vocabulary) }
        startTask = task
        await task.value
    }

    private func startUp(_ current: Int, vocabulary: [String]) async {
        var prepared: (any DictationRecording)?
        do {
            guard await requestPermission() else {
                throw DictationError("Allow the microphone for macros in Settings to speak a message.")
            }
            guard current == generation else { return }
            let recording = try await prepare(
                vocabulary,
                { [weak self] text, isFinal in self?.received(text, isFinal: isFinal, current) },
                { [weak self] level in Task { @MainActor in self?.push(level, current) } })
            prepared = recording
            guard current == generation, !Task.isCancelled else {
                await recording.cancel()
                return
            }
            try recording.start()
            self.recording = recording
            startTask = nil
            observeInterruptions()
            phase = .listening
        } catch {
            await prepared?.cancel()
            guard current == generation else { return }
            startTask = nil
            phase = .failed((error as? DictationError)?.message ?? "Dictation did not start. \(error.localizedDescription)")
        }
    }

    // Stops listening and keeps the text heard so far. A second call while it stops does nothing.
    func stop() async {
        switch phase {
        case .starting:
            generation += 1
            startTask?.cancel()
            startTask = nil
            phase = .idle
        case .listening:
            let current = generation
            phase = .stopping
            stopObservingInterruptions()
            await recording?.finish()
            guard current == generation else { return }
            generation += 1
            recording = nil
            finalized = transcript
            volatile = ""
            phase = .idle
        default:
            return
        }
    }

    // Stops at once and drops the text: the screen closed or the app went to the background.
    func cancel() async {
        generation += 1
        startTask?.cancel()
        startTask = nil
        stopObservingInterruptions()
        let recording = self.recording
        self.recording = nil
        finalized = ""
        volatile = ""
        phase = .idle
        await recording?.cancel()
    }

    func dismissError() {
        if case .failed = phase { phase = .idle }
    }

    private func received(_ text: String, isFinal: Bool, _ current: Int) {
        guard current == generation else { return }
        if isFinal {
            finalized = Self.join(finalized, text)
            volatile = ""
        } else {
            volatile = text
        }
    }

    // A call or Siri takes the microphone: stop, as with the Stop button, and keep the words.
    private func observeInterruptions() {
        interruptions = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            guard raw == AVAudioSession.InterruptionType.began.rawValue else { return }
            Task { @MainActor in await self?.stop() }
        }
    }

    private func stopObservingInterruptions() {
        if let interruptions { NotificationCenter.default.removeObserver(interruptions) }
        interruptions = nil
    }

    // Results are segments; they may or may not start with a space.
    static func join(_ first: String, _ second: String) -> String {
        guard let last = first.last, let next = second.first, !last.isWhitespace, !next.isWhitespace else {
            return first + second
        }
        return first + " " + second
    }

    #if DEBUG
    // Sample mode: the listening composer with a fixed transcript, for screenshots.
    func showSample(_ text: String) {
        finalized = text
        levels = (0..<levels.count).map { Float(abs(sin(Double($0) * 0.9))) * 0.9 + 0.1 }
        phase = .listening
    }
    #endif

    private func push(_ level: Float, _ current: Int) {
        guard current == generation else { return }
        levels.removeFirst()
        levels.append(level)
    }
}

// The analyzer is prepared and running before the microphone turns on, so `start` has no await
// between the last check and the engine.
@MainActor
final class SpeechRecording: DictationRecording {
    private let analyzer: SpeechAnalyzer
    private let converter: AnalyzerInputConverter
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let results: Task<Void, Never>
    private let onLevel: @Sendable (Float) -> Void
    private var engine: AVAudioEngine?
    private var sessionActive = false

    private init(
        analyzer: SpeechAnalyzer, converter: AnalyzerInputConverter, input: AsyncStream<AnalyzerInput>.Continuation,
        results: Task<Void, Never>, onLevel: @escaping @Sendable (Float) -> Void
    ) {
        self.analyzer = analyzer
        self.converter = converter
        self.input = input
        self.results = results
        self.onLevel = onLevel
    }

    static func prepare(
        vocabulary: [String], onResult: @escaping @MainActor (String, Bool) -> Void,
        onLevel: @escaping @Sendable (Float) -> Void
    ) async throws -> any DictationRecording {
        guard SpeechTranscriber.isAvailable,
            let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current)
        else { throw DictationError("Speech recognition is not available on this iPhone.") }
        let transcriber = SpeechTranscriber(
            locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
        if let install = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await install.downloadAndInstall()
        }
        try Task.checkCancellation()

        let analyzer = SpeechAnalyzer(modules: [transcriber])
        if !vocabulary.isEmpty {
            let context = AnalysisContext()
            context.contextualStrings[.general] = vocabulary
            try await analyzer.setContext(context)
        }
        let converter = try await AnalyzerInputConverter.converter(compatibleWith: [transcriber])
        try await analyzer.prepareToAnalyze(in: await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]))
        try Task.checkCancellation()

        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        do {
            try await analyzer.start(inputSequence: stream)
        } catch {
            continuation.finish()
            throw error
        }
        let results = Task { @MainActor in
            do {
                for try await result in transcriber.results {
                    onResult(String(result.text.characters), result.isFinal)
                }
            } catch {}
        }
        return SpeechRecording(analyzer: analyzer, converter: converter, input: continuation, results: results, onLevel: onLevel)
    }

    func start() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement)
        try session.setActive(true)
        sessionActive = true

        let engine = AVAudioEngine()
        let node = engine.inputNode
        let feed = AudioFeed(converter: converter, continuation: input, onLevel: onLevel)
        node.installTap(onBus: 0, bufferSize: 2048, format: node.outputFormat(forBus: 0), block: feed.tapBlock())
        self.engine = engine
        engine.prepare()
        try engine.start()
    }

    func finish() async {
        stopAudio()
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        await results.value
        deactivate()
    }

    func cancel() async {
        stopAudio()
        results.cancel()
        await analyzer.cancelAndFinishNow()
        deactivate()
    }

    private func stopAudio() {
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        input.finish()
    }

    private func deactivate() {
        guard sessionActive else { return }
        sessionActive = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

private struct DictationError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

// Runs on the audio thread: converts each microphone buffer for the analyzer and measures its level.
private final class AudioFeed: @unchecked Sendable {
    private let converter: AnalyzerInputConverter
    private let continuation: AsyncStream<AnalyzerInput>.Continuation
    private let onLevel: @Sendable (Float) -> Void

    init(
        converter: AnalyzerInputConverter, continuation: AsyncStream<AnalyzerInput>.Continuation,
        onLevel: @escaping @Sendable (Float) -> Void
    ) {
        self.converter = converter
        self.continuation = continuation
        self.onLevel = onLevel
    }

    // Built outside the main actor: a closure written in `start()` would inherit its isolation,
    // and the runtime check traps when the audio thread calls it.
    nonisolated func tapBlock() -> AVAudioNodeTapBlock {
        { [self] buffer, time in send(buffer, at: time) }
    }

    func send(_ buffer: AVAudioPCMBuffer, at time: AVAudioTime) {
        if let inputs = try? converter.convert(buffer, at: time) {
            for input in inputs { continuation.yield(input) }
        }
        onLevel(Self.level(of: buffer))
    }

    private static func level(of buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
        let rms = (sum / Float(buffer.frameLength)).squareRoot()
        return min(1, rms * 12)
    }
}
