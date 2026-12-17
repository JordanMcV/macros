import Foundation
import Testing
import UIKit
@testable import Macros

// A reading as the server sends it, with the keys the app must leave out when they are null.
private let readingJSON = """
    {"name": null, "brand": "Brennans", "values_per": "100g", "serving": {"label": "1 slice", "size": 45, "unit": "g"},
     "nutrients": {"energy_kcal": 1221, "fat_g": 2.6, "saturates_g": 0.5, "carbohydrate_g": 38.4, "sugars_g": 3.1,
                   "fibre_g": 5.9, "protein_g": 8.2, "salt_g": null},
     "check": ["fibre_g"], "not_read": ["salt_g"]}
    """

private func reading() throws -> LabelReading {
    try JSON.decoder.decode(LabelReading.self, from: Data(readingJSON.utf8))
}

private func solidImage(_ size: CGSize) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
        UIColor.red.setFill()
        context.fill(CGRect(origin: .zero, size: size))
    }
}

struct LabelTests {
    @Test func aReadingDecodesAndGoesBackWithTheServersNames() throws {
        let reading = try reading()
        #expect(reading.check == [.fibreG])
        #expect(reading.notRead == [.saltG])
        #expect(reading.toCheck == 2)
        let object = try JSONSerialization.jsonObject(with: JSON.encoder.encode(reading)) as? [String: Any]
        #expect(object?["values_per"] as? String == "100g")
        #expect(object?["check"] as? [String] == ["fibre_g"])
        #expect((object?["nutrients"] as? [String: Double])?["energy_kcal"] == 1221)
        #expect(try JSONDecoder().decode(LabelReading.self, from: JSONEncoder().encode(reading)) == reading)
    }

    @Test func theFormTakesTheLabelsValuesAndFlagsTheUnclearOnes() throws {
        var form = CreateFoodForm()
        form.name = "Soda bread"
        form.barcode = "5014067009451"
        form.values[.saltG] = "9"
        form.fill(from: try reading())

        #expect(form.name == "Soda bread")
        #expect(form.brand == "Brennans")
        #expect(form.barcode == "5014067009451")
        #expect(form.values[.energyKcal] == "1221")
        #expect(form.values[.fatG] == "2.6")
        #expect(form.values[.saltG] == nil)
        #expect(form.servingLabel == "1 slice")
        #expect(form.servingSize == "45")
        #expect(form.flags == [.fibreG: .check, .saltG: .notRead])
        #expect(form.problem == nil)
        #expect(form.request().servings == [ServingInput(label: "1 slice", grams: 45)])
    }

    @Test func typingAValueClearsItsFlagAndFocusAloneDoesNot() throws {
        var form = CreateFoodForm()
        form.fill(from: try reading())
        form.type("5.9", for: .fibreG)
        form.type("", for: .saltG)
        #expect(form.flags.count == 2)
        form.type("0.97", for: .saltG)
        #expect(form.flags == [.fibreG: .check])
    }

    // A 3:4 photo fills a tall screen, so its sides are hidden.
    @Test func theCropIsTheFrameWithAMargin() {
        let crop = LabelPhoto.crop(
            frame: CGRect(x: 100, y: 300, width: 200, height: 200), view: CGSize(width: 400, height: 800),
            photo: CGSize(width: 3000, height: 4000))
        // One point of the screen is 5 pixels, and 100 points are hidden on each side.
        #expect(crop == CGRect(x: 800, y: 1300, width: 1400, height: 1400))
        let full = CGRect(x: 0, y: 0, width: 300, height: 400)
        #expect(LabelPhoto.crop(frame: .zero, view: .zero, photo: full.size) == full)
    }

    @Test func aPhotoIsScaledToTheReadersSize() throws {
        let cropped = try #require(
            LabelPhoto.jpeg(from: solidImage(CGSize(width: 3000, height: 4000)), crop: CGRect(x: 0, y: 0, width: 3000, height: 2000)))
        let image = try #require(UIImage(data: cropped))
        #expect(LabelPhoto.pixelSize(image) == CGSize(width: 1600, height: 1067))

        let png = try #require(solidImage(CGSize(width: 2000, height: 1000)).pngData())
        let picked = try #require(LabelPhoto.jpeg(from: png))
        #expect(picked.starts(with: [0xFF, 0xD8, 0xFF]))
        #expect(LabelPhoto.pixelSize(try #require(UIImage(data: picked))) == CGSize(width: 1600, height: 800))
        #expect(LabelPhoto.jpeg(from: Data("not a photo".utf8)) == nil)
    }
}
