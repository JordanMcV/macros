import Foundation

// POST /api/assistant/labels (server/src/assistant/label.ts): the values read from a photo of a
// nutrition label. A nil value is one the label does not print or that could not be read.
struct LabelReading: Codable, Hashable, Sendable {
    struct PrintedServing: Codable, Hashable, Sendable {
        var label: String
        var size: Double
        var unit: String
    }

    var name: String?
    var brand: String?
    var valuesPer: ValuesPer
    var serving: PrintedServing?
    var nutrients: Nutrients
    // Read, but the value disagrees with the others.
    var check: [NutrientKey]
    var notRead: [NutrientKey]

    var toCheck: Int { check.count + notRead.count }
}

// A label photo and what was read from it: nil when the photo shows no nutrition table.
struct LabelScan: Hashable, Sendable {
    var photo: Data
    var reading: LabelReading?
}

struct LabelRequest: Encodable, Hashable, Sendable {
    var image: String
}

struct LabelResult: Decodable, Sendable {
    var label: LabelReading?
}

// The server's names, as in "energy_kcal".
extension NutrientKey: Codable {
    var serverName: String {
        switch self {
        case .energyKcal: "energy_kcal"
        case .energyKj: "energy_kj"
        case .fatG: "fat_g"
        case .saturatesG: "saturates_g"
        case .carbohydrateG: "carbohydrate_g"
        case .sugarsG: "sugars_g"
        case .fibreG: "fibre_g"
        case .proteinG: "protein_g"
        case .saltG: "salt_g"
        }
    }

    init(from decoder: Decoder) throws {
        let name = try decoder.singleValueContainer().decode(String.self)
        guard let key = Self.allCases.first(where: { $0.serverName == name }) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown nutrient \(name)"))
        }
        self = key
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(serverName)
    }
}

extension LiveAPI {
    // The server asks the model at most twice, 20 seconds each.
    func readLabel(_ photo: Data) async throws -> LabelReading? {
        let result: LabelResult = try await call(
            "POST", "/api/assistant/labels", body: LabelRequest(image: photo.base64EncodedString()), retries: false,
            timeout: 45, sharedLimit: false)
        return result.label
    }
}
