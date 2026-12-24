import AVFoundation
import PhotosUI
import SwiftUI
import VisionKit

// The camera for barcodes (Q9) and nutrition labels. One food for the barcode opens its serving sheet
// over the camera; none or several go back to Add food, which shows them as the web does after a scan.
// A label photo is read by the server and goes back with its values.
struct ScanView: View {
    enum Outcome {
        case cancelled
        case logged
        case barcode(String, [Food])
        case label(LabelScan)
        case photo(Data)
        case supplement(SupplementScan)
    }

    enum Mode: String, CaseIterable, Identifiable {
        case barcode, label
        var id: String { rawValue }
        var name: String { self == .barcode ? "Barcode" : "Label" }
    }

    enum Purpose {
        // Barcode and label, with the switch between them.
        case addFood(AddTarget)
        case readLabel
        case readSupplement
        // The photo only, for a chat message.
        case takePhoto
    }

    let purpose: Purpose
    let onFinish: (Outcome) -> Void
    let onLogged: () -> Void
    @Environment(AppModel.self) private var app
    @Environment(DiaryStore.self) private var store
    @Environment(\.openURL) private var openURL
    @State private var mode: Mode
    @State private var scanning = true
    @State private var busy = false
    @State private var found: ListedFood?
    @State private var error: String?
    @State private var torch = false
    @State private var camera = ScannerHandle()
    @State private var frame = CGRect.zero
    @State private var screen = CGSize.zero
    @State private var picked: PhotosPickerItem?
    @State private var work: Task<Void, Never>?

    init(
        purpose: Purpose, mode: Mode = .label, onFinish: @escaping (Outcome) -> Void, onLogged: @escaping () -> Void = {}
    ) {
        self.purpose = purpose
        self.onFinish = onFinish
        self.onLogged = onLogged
        _mode = State(initialValue: mode)
    }

    private var cameraState: CameraState {
        if !DataScannerViewController.isSupported { return .unsupported }
        if !DataScannerViewController.isAvailable { return .denied }
        return .ready
    }

    enum CameraState { case ready, denied, unsupported }

    private var switches: Bool {
        // With no OpenRouter key the server reads no label: the barcode camera has no switch.
        if case .addFood = purpose { return !app.assistantOff }
        return false
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if cameraState == .ready {
                BarcodeScanner(handle: camera, isScanning: scanning && found == nil) { code in
                    if mode == .barcode { lookUp(code) }
                }
                .ignoresSafeArea()
                if mode == .label { dimming }
            }
            VStack(spacing: 20) {
                header
                Spacer(minLength: 0)
                switch cameraState {
                case .ready: viewfinder
                case .denied:
                    message(
                        "macros cannot use the camera",
                        "Allow camera access for macros in Settings\(mode == .barcode ? " to scan barcodes" : ", or choose a photo").",
                        button: "Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
                case .unsupported:
                    if mode == .barcode {
                        message("This device cannot scan barcodes", "Type the barcode in the search field instead.")
                    } else {
                        message("This device has no camera for labels", "Choose a photo of the label instead.")
                    }
                }
                status
                Spacer(minLength: 0)
                if switches { modeSwitch }
                if mode == .label { shutterRow }
            }
            .padding(.bottom, 24)
        }
        .onGeometryChange(for: CGSize.self) { proxy in
            CGSize(
                width: proxy.size.width + proxy.safeAreaInsets.leading + proxy.safeAreaInsets.trailing,
                height: proxy.size.height + proxy.safeAreaInsets.top + proxy.safeAreaInsets.bottom)
        } action: { screen = $0 }
        .preferredColorScheme(.dark)
        .itemSheet($found, onDismiss: { scanning = true }) { listed in
            if case .addFood(let target) = purpose {
                FoodServingSheet(listed: listed, target: target) {
                    onFinish(.logged)
                    onLogged()
                }
            }
        }
        .onChange(of: picked) { _, item in
            if let item { pick(item) }
        }
        .onChange(of: mode) { error = nil }
        .onDisappear { work?.cancel() }
    }

    private var header: some View {
        GlassEffectContainer {
            HStack {
                Button("Close", systemImage: "xmark") { onFinish(.cancelled) }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.glass)
                    .buttonBorderShape(.circle)
                    .controlSize(.large)
                Spacer()
                Text(mode == .barcode ? "Scan a barcode" : "Scan a label").font(.headline).foregroundStyle(.white)
                Spacer()
                Button(torch ? "Torch off" : "Torch on", systemImage: torch ? "flashlight.on.fill" : "flashlight.off.fill") {
                    torch.toggle()
                    setTorch(torch)
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .controlSize(.large)
                .disabled(cameraState != .ready)
            }
            .padding(.horizontal, 16)
        }
    }

    private var viewfinder: some View {
        RoundedRectangle(cornerRadius: 24)
            .strokeBorder(.white.opacity(0.9), lineWidth: 3)
            .frame(maxWidth: mode == .barcode ? 280 : .infinity, maxHeight: mode == .barcode ? 170 : 340)
            .padding(.horizontal, mode == .barcode ? 0 : 20)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                frame = $0.insetBy(dx: mode == .barcode ? 0 : 20, dy: 0)
            }
            .accessibilityHidden(true)
    }

    private var dimming: some View {
        GeometryReader { proxy in
            Path { path in
                path.addRect(CGRect(origin: .zero, size: proxy.size))
                path.addRoundedRect(in: frame, cornerSize: CGSize(width: 24, height: 24))
            }
            .fill(.black.opacity(0.42), style: FillStyle(eoFill: true))
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }

    private var statusText: String? {
        if let error { return error }
        if busy { return mode == .barcode ? "Looking up the barcode" : purposeReads ? "Reading the label" : "Taking the photo" }
        guard cameraState == .ready else { return nil }
        return mode == .barcode ? "Point the camera at the barcode" : "Fit the whole table in the frame"
    }

    private var purposeReads: Bool {
        if case .takePhoto = purpose { return false }
        return true
    }

    @ViewBuilder private var status: some View {
        if let statusText {
            HStack(spacing: 10) {
                if busy { ProgressView().tint(.white) }
                Text(statusText).multilineTextAlignment(.center)
            }
            .font(.subheadline)
            .foregroundStyle(.white)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .glassEffect()
            .padding(.horizontal, 16)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.updatesFrequently)
        }
    }

    private var modeSwitch: some View {
        Picker("Scan", selection: $mode) {
            ForEach(Mode.allCases) { Text($0.name).tag($0) }
        }
        .pickerStyle(.segmented)
        .controlSize(.large)
        .frame(width: 240)
        .disabled(busy)
    }

    private var shutterRow: some View {
        HStack {
            PhotosPicker(selection: $picked, matching: .images) {
                Image(systemName: "photo.on.rectangle")
                    .font(.title3)
                    .foregroundStyle(.white)
                    .frame(width: 56, height: 56)
                    .glassEffect(.regular.interactive(), in: .circle)
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .accessibilityLabel("Choose a photo")
            Spacer()
            Button(action: capture) {
                Circle()
                    .fill(.white)
                    .padding(4)
                    .overlay { Circle().strokeBorder(.white, lineWidth: 4).padding(-4) }
                    .frame(width: 72, height: 72)
            }
            .buttonStyle(.plain)
            .disabled(busy || cameraState != .ready)
            .opacity(busy || cameraState != .ready ? 0.35 : 1)
            .accessibilityLabel("Take photo")
            Spacer()
            Color.clear.frame(width: 56, height: 56)
        }
        .padding(.horizontal, 36)
    }

    // MARK: Label

    private func capture() {
        run {
            let image = try await camera.capture()
            let crop = LabelPhoto.crop(frame: frame, view: screen, photo: LabelPhoto.pixelSize(image))
            return LabelPhoto.jpeg(from: image, crop: crop)
        }
    }

    private func pick(_ item: PhotosPickerItem) {
        picked = nil
        run { try await item.loadTransferable(type: Data.self).flatMap(LabelPhoto.jpeg(from:)) }
    }

    private func run(_ photo: @escaping @MainActor () async throws -> Data?) {
        guard !busy else { return }
        busy = true
        error = nil
        work = Task {
            defer { busy = false }
            let data = try? await photo()
            guard !Task.isCancelled else { return }
            guard let data else {
                error = "The photo could not be used. Try again."
                return
            }
            guard purposeReads else { return onFinish(.photo(data)) }
            do {
                let outcome: Outcome =
                    if case .readSupplement = purpose {
                        .supplement(SupplementScan(photo: data, reading: try await store.api.readSupplementLabel(data)))
                    } else {
                        .label(LabelScan(photo: data, reading: try await store.api.readLabel(data)))
                    }
                if !Task.isCancelled { onFinish(outcome) }
            } catch {
                if !Task.isCancelled { self.error = ErrorText.describe(error) }
            }
        }
    }

    private func message(_ title: String, _ text: String, button: String? = nil, action: @escaping () -> Void = {}) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "barcode.viewfinder").font(.system(size: 48)).foregroundStyle(.secondary)
            Text(title).font(.title3.bold())
            Text(text).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
            if let button {
                Button(button, action: action).buttonStyle(.glassProminent)
            }
        }
        .foregroundStyle(.white)
        .padding(32)
    }

    private func lookUp(_ code: String) {
        guard !busy, found == nil else { return }
        scanning = false
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let foods = try await store.api.searchFoods(code)
                if foods.count == 1, let food = foods.first {
                    found = ListedFood(food: food, barcodeMatch: true)
                } else {
                    onFinish(.barcode(code, foods))
                }
            } catch {
                self.error = ErrorText.describe(error)
                scanning = true
            }
        }
    }

    private func setTorch(_ on: Bool) {
        guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
        try? device.lockForConfiguration()
        device.torchMode = on ? .on : .off
        device.unlockForConfiguration()
    }
}

// The running scanner, for taking a photo with it.
@MainActor
final class ScannerHandle {
    fileprivate weak var scanner: DataScannerViewController?

    func capture() async throws -> UIImage {
        guard let scanner else { throw CancellationError() }
        return try await scanner.capturePhoto()
    }
}

private struct BarcodeScanner: UIViewControllerRepresentable {
    let handle: ScannerHandle
    let isScanning: Bool
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.ean13, .ean8, .upce, .code128, .itf14])],
            qualityLevel: .balanced, recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false,
            isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        handle.scanner = scanner
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        context.coordinator.onCode = onCode
        if isScanning, !scanner.isScanning {
            try? scanner.startScanning()
        } else if !isScanning, scanner.isScanning {
            scanner.stopScanning()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var onCode: (String) -> Void

        init(onCode: @escaping (String) -> Void) {
            self.onCode = onCode
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in addedItems {
                if case .barcode(let barcode) = item, let code = barcode.payloadStringValue,
                    code.allSatisfy(\.isNumber), (8...14).contains(code.count)
                {
                    onCode(code)
                    return
                }
            }
        }
    }
}
