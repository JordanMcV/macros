#if DEBUG
import UIKit

// A drawn nutrition label and what the server would read from it.
enum SampleLabel {
    static let reading = LabelReading(
        valuesPer: .per100g, serving: .init(label: "1 slice", size: 45, unit: "g"),
        nutrients: Nutrients(
            energyKcal: 221, fatG: 2.6, saturatesG: 0.5, carbohydrateG: 38.4, sugarsG: 3.1, fibreG: 5.9, proteinG: 8.2,
            saltG: 0.97),
        check: [], notRead: [])

    static var unclear: LabelReading {
        var unclear = reading
        unclear.nutrients.fatG = nil
        unclear.check = [.fibreG]
        unclear.notRead = [.fatG]
        return unclear
    }

    static var photo: Data {
        let rows = [
            ("Nutrition", "Per 100 g", "Per slice (45 g)"), ("Energy", "934 kJ / 221 kcal", "420 kJ / 99 kcal"),
            ("Fat", "2.6 g", "1.2 g"), ("  of which saturates", "0.5 g", "0.2 g"), ("Carbohydrate", "38.4 g", "17.3 g"),
            ("  of which sugars", "3.1 g", "1.4 g"), ("Fibre", "5.9 g", "2.7 g"), ("Protein", "8.2 g", "3.7 g"),
            ("Salt", "0.97 g", "0.44 g"),
        ]
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 720), format: format).jpegData(withCompressionQuality: 0.8) { context in
            UIColor(red: 0.66, green: 0.51, blue: 0.31, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 1200, height: 720))
            UIColor(red: 0.96, green: 0.94, blue: 0.89, alpha: 1).setFill()
            context.fill(CGRect(x: 40, y: 36, width: 1120, height: 648))
            UIColor.black.setFill()
            for (index, row) in rows.enumerated() {
                let y = 60 + CGFloat(index) * 68
                let attributes: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 32, weight: index == 0 ? .bold : .regular), .foregroundColor: UIColor.black,
                ]
                for (column, text) in [row.0, row.1, row.2].enumerated() {
                    let width = (text as NSString).size(withAttributes: attributes).width
                    let x: CGFloat = column == 0 ? 70 : column == 1 ? 780 - width : 1130 - width
                    (text as NSString).draw(at: CGPoint(x: x, y: y), withAttributes: attributes)
                }
                if index > 0 { context.fill(CGRect(x: 70, y: y - 14, width: 1060, height: 2)) }
            }
        }
    }
}
#endif
