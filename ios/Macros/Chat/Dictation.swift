import AVFoundation
import Foundation
import Observation
import Speech

// Dictation for the chat composer: SpeechAnalyzer with SpeechTranscriber, on this iPhone. The audio
// never leaves the device. Food names from the recent foods go in as contextual strings.
@MainActor
@Observable
final class Dictation {
    enum Phase: Equatable {
        case idle
        case starting
        case listening
        case failed(String)
    }

    private(set) var phase: Phase = .idle
    private(set) var finalized = ""
    private(set) var volatile = ""
    // The microphone level of the last buffers, 0...1, oldest first, for the waveform.
    private(set) var levels: [Float] = Array(repeating: 0, count: 16)

    var transcript: String { Self.join(finalized, volatile).trimmingCharacters(in: .whitespaces) }
    var isActive: Bool { phase == .starting || phase == .listening }

    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var analyzer: SpeechAnalyzer?
    @ObservationIgnored private var input: AsyncStream<AnalyzerInput>.Continuation?
    @ObservationIgnored private var resultsTask: Task<Void, Never>?

    func start(vocabulary: [String]) async {
        guard !isActive else { return }
        finalized = ""
        volatile = ""
        levels = levels.map { _ in 0 }
        phase = .starting
        do {
            guard await AVAudioApplication.requestRecordPermission() else {
                throw DictationError("Allow the microphone for macros in Settings to speak a message.")
            }
            try await begin(vocabulary: vocabulary)
            if phase == .starting { phase = .listening }
        } catch {
            await tearDown()
            phase = .failed((error as? DictationError)?.message ?? "Dictation did not start. \(error.localizedDescription)")
        }
    }

    // Stops listening and keeps the text heard so far.
    func stop() async {
        guard isActive else { return }
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        input?.finish()
        try? await analyzer?.finalizeAndFinishThroughEndOfInput()
        await resultsTask?.value
        await tearDown()
        finalized = transcript
        volatile = ""
        phase = .idle
    }

    func cancel() async {
        await analyzer?.cancelAndFinishNow()
        await tearDown()
        finalized = ""
        volatile = ""
        phase = .idle
    }

    func dismissError() {
        if case .failed = phase { phase = .idle }
    }

    private func begin(vocabulary: [String]) async throws {
        guard SpeechTranscriber.isAvailable,
            let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current)
        else { throw DictationError("Speech recognition is not available on this iPhone.") }
        let transcriber = SpeechTranscriber(
            locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
        if let install = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await install.downloadAndInstall()
        }

        let analyzer = SpeechAnalyzer(modules: [transcriber])
        if !vocabulary.isEmpty {
            let context = AnalysisContext()
            context.contextualStrings[.general] = vocabulary
            try await analyzer.setContext(context)
        }
        let converter = try await AnalyzerInputConverter.converter(compatibleWith: [transcriber])
        try await analyzer.prepareToAnalyze(in: await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]))

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try session.setActive(true, options: .notifyOthersOnDeactivation)

        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        try await analyzer.start(inputSequence: stream)
        self.analyzer = analyzer
        input = continuation

        resultsTask = Task { [weak self] in
            do {
                for try await result in transcriber.results {
                    let text = String(result.text.characters)
                    guard let self else { return }
                    if result.isFinal {
                        self.finalized = Self.join(self.finalized, text)
                        self.volatile = ""
                    } else {
                        self.volatile = text
                    }
                }
            } catch {}
        }

        let engine = AVAudioEngine()
        let node = engine.inputNode
        let feed = AudioFeed(converter: converter, continuation: continuation) { [weak self] level in
            Task { @MainActor in self?.push(level) }
        }
        node.installTap(onBus: 0, bufferSize: 2048, format: node.outputFormat(forBus: 0)) { buffer, time in
            feed.send(buffer, at: time)
        }
        engine.prepare()
        try engine.start()
        self.engine = engine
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

    private func push(_ level: Float) {
        levels.removeFirst()
        levels.append(level)
    }

    private func tearDown() async {
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        input?.finish()
        input = nil
        analyzer = nil
        resultsTask = nil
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
