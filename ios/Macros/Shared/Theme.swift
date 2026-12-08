import SwiftUI

extension Color {
    static let tint = Color("Tint")
    static let tintFill = Color("TintFill")
    static let protein = Color("Protein")
    static let carbs = Color("Carbs")
    static let fat = Color("Fat")
    static let over = Color("Over")
    static let destructive = Color("Destructive")
    static let success = Color("Success")
    static let track = Color("Track")
    static let appBackground = Color("Background")
    static let card = Color("Card")
}

extension Font {
    // SF Mono for secondary numbers, the counterpart of the web's mono figures.
    static func figure(_ style: Font.TextStyle = .body, weight: Font.Weight = .regular) -> Font {
        .system(style, design: .monospaced).weight(weight)
    }
}

// "192 kcal": the value, then the unit in the secondary colour.
struct ValueUnit: View {
    let value: String
    let unit: String
    var font: Font = .figure(.callout)

    var body: some View {
        (Text(value) + Text(" \(unit)").foregroundStyle(.secondary))
            .font(font)
            .monospacedDigit()
            .lineLimit(1)
    }
}
