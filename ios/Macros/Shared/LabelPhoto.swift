import ImageIO
import SwiftUI
import UIKit

// Prepares a photo for the label reader: upright, at most 1600 pixels on its long side, as JPEG.
enum LabelPhoto {
    static let maxPixels: CGFloat = 1600
    // The server takes 2.8 million base64 characters.
    static let maxBytes = 1_900_000

    static func jpeg(from data: Data) -> Data? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
            let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        else { return nil }
        return encode(UIImage(cgImage: image))
    }

    // `crop` is in the pixels of the upright photo.
    static func jpeg(from image: UIImage, crop: CGRect) -> Data? {
        let crop = crop.integral
        guard crop.width > 0, crop.height > 0 else { return nil }
        let scale = min(1, maxPixels / max(crop.width, crop.height))
        let size = CGSize(width: crop.width * scale, height: crop.height * scale)
        let pixels = pixelSize(image)
        let cropped = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            image.draw(
                in: CGRect(
                    x: -crop.minX * scale, y: -crop.minY * scale, width: pixels.width * scale, height: pixels.height * scale))
        }
        return encode(cropped)
    }

    static func pixelSize(_ image: UIImage) -> CGSize {
        CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
    }

    // The part of the photo behind the camera's frame. The preview fills the view, so the photo is
    // wider or taller than what shows. The margin keeps the table whole when the two do not line up.
    static func crop(frame: CGRect, view: CGSize, photo: CGSize) -> CGRect {
        let full = CGRect(origin: .zero, size: photo)
        guard frame.width > 0, view.width > 0, view.height > 0, photo.width > 0, photo.height > 0 else { return full }
        let scale = max(view.width / photo.width, view.height / photo.height)
        let hidden = CGPoint(x: (photo.width * scale - view.width) / 2, y: (photo.height * scale - view.height) / 2)
        let wide = frame.insetBy(dx: -frame.width * 0.2, dy: -frame.height * 0.2).offsetBy(dx: hidden.x, dy: hidden.y)
        let part = CGRect(x: wide.minX / scale, y: wide.minY / scale, width: wide.width / scale, height: wide.height / scale)
            .intersection(full)
        return part.isEmpty ? full : part
    }

    private static var format: UIGraphicsImageRendererFormat {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return format
    }

    private static func encode(_ image: UIImage) -> Data? {
        for quality in [0.8, 0.6, 0.4] {
            guard let data = image.jpegData(compressionQuality: quality) else { return nil }
            if data.count <= maxBytes { return data }
        }
        return nil
    }
}

// A photo that fills its space, and opens on the whole screen when tapped.
struct PhotoThumbnail<ID: Hashable>: View {
    let id: ID
    let label: String
    let load: () -> Data?
    @State private var image: UIImage?
    @State private var enlarged = false

    var body: some View {
        Button { enlarged = true } label: {
            Color.track
                .overlay {
                    if let image {
                        Image(uiImage: image).resizable().scaledToFill()
                    }
                }
                .clipped()
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(image == nil)
        .accessibilityLabel(label)
        .accessibilityHint("Shows the photo on the whole screen")
        .task(id: id) { image = load().flatMap(UIImage.init(data:)) }
        .fullScreenCover(isPresented: $enlarged) {
            if let image { PhotoViewer(image: image) }
        }
    }
}

private struct PhotoViewer: View {
    let image: UIImage
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack(alignment: .topLeading) {
            Color.black.ignoresSafeArea()
            ZoomableImage(image: image).ignoresSafeArea()
            Button("Close", systemImage: "xmark") { dismiss() }
                .labelStyle(.iconOnly)
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .controlSize(.large)
                .padding(.horizontal, 16)
        }
        .preferredColorScheme(.dark)
    }
}

private struct ZoomableImage: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.maximumZoomScale = 5
        scroll.delegate = context.coordinator
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        let view = context.coordinator.view
        view.image = image
        view.contentMode = .scaleAspectFit
        view.frame = scroll.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        scroll.addSubview(view)
        return scroll
    }

    func updateUIView(_ scroll: UIScrollView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor
    final class Coordinator: NSObject, UIScrollViewDelegate {
        let view = UIImageView()
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { view }
    }
}

// The amber tag of a value the user must look at.
struct CheckBadge: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(Color.over)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(Color.over.opacity(0.14), in: .capsule)
            .fixedSize()
    }
}

extension Format {
    static func valuesToCheck(_ count: Int) -> String { "\(count) \(count == 1 ? "value" : "values") to check" }
}
