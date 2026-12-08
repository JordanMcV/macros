import AVFoundation
import SwiftUI
import VisionKit

// Native barcode scanning (Q9). One food for the barcode opens its serving sheet over the camera;
// none or several go back to Add food, which shows them as the web does after a scan.
struct ScanView: View {
    enum Outcome {
        case cancelled
        case logged
        case barcode(String, [Food])
    }

    let target: AddTarget
    let onFinish: (Outcome) -> Void
    let onLogged: () -> Void
    @Environment(DiaryStore.self) private var store
    @Environment(\.openURL) private var openURL
    @State private var scanning = true
    @State private var looking = false
    @State private var found: ListedFood?
    @State private var error: String?
    @State private var torch = false

    private var cameraState: CameraState {
        if !DataScannerViewController.isSupported { return .unsupported }
        if !DataScannerViewController.isAvailable { return .denied }
        return .ready
    }

    enum CameraState { case ready, denied, unsupported }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            switch cameraState {
            case .ready:
                BarcodeScanner(isScanning: scanning && found == nil, onCode: lookUp)
                    .ignoresSafeArea()
                Viewfinder()
            case .denied:
                message(
                    "macros cannot use the camera",
                    "Allow camera access for macros in Settings to scan barcodes.",
                    button: "Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
            case .unsupported:
                message("This device cannot scan barcodes", "Type the barcode in the search field instead.")
            }
            VStack {
                header
                Spacer()
                status
            }
        }
        .preferredColorScheme(.dark)
        .sheet(item: $found, onDismiss: { scanning = true }) { listed in
            FoodServingSheet(listed: listed, target: target) {
                onFinish(.logged)
                onLogged()
            }
        }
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
                Text("Scan a barcode").font(.headline).foregroundStyle(.white)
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

    @ViewBuilder private var status: some View {
        Group {
            if looking {
                ProgressView().tint(.white)
            } else if let error {
                Text(error)
            } else if cameraState == .ready {
                Text("Point the camera at the barcode")
            }
        }
        .font(.subheadline)
        .foregroundStyle(.white)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .glassEffect()
        .padding(.bottom, 40)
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
        guard !looking, found == nil else { return }
        scanning = false
        looking = true
        error = nil
        Task {
            defer { looking = false }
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

private struct Viewfinder: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 24)
            .strokeBorder(.white.opacity(0.9), lineWidth: 3)
            .frame(width: 280, height: 170)
            .accessibilityHidden(true)
    }
}

private struct BarcodeScanner: UIViewControllerRepresentable {
    let isScanning: Bool
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.ean13, .ean8, .upce, .code128, .itf14])],
            qualityLevel: .balanced, recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false,
            isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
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
