import Foundation

// The supplement routes (server/src/api/supplements.ts) and the supplement label reader
// (server/src/supplements/label.ts).

enum SupplementForm: String, Codable, CaseIterable, Identifiable, Sendable {
    case tablet, capsule, gummy, sachet, scoop, drop, spray, ml

    var id: String { rawValue }

    var name: String { self == .ml ? "Liquid (ml)" : rawValue.capitalized }

    // "1 tablet", "2 gummies", "5 ml"
    func text(_ count: Int) -> String {
        switch self {
        case .ml: "\(count) ml"
        case .gummy: count == 1 ? "1 gummy" : "\(count) gummies"
        default: count == 1 ? "1 \(rawValue)" : "\(count) \(rawValue)s"
        }
    }
}

enum SupplementUnit: String, Codable, CaseIterable, Identifiable, Sendable {
    case g, mg
    case ug = "µg"

    var id: String { rawValue }

    var grams: Double {
        switch self {
        case .g: 1
        case .mg: 1e-3
        case .ug: 1e-6
        }
    }
}

struct SupplementNutrient: Codable, Hashable, Sendable {
    // Set by the server for a vitamin or mineral it knows; nil for anything else.
    var key: String?
    var name: String
    var amount: Double
    var unit: SupplementUnit
    // As the label prints it; nil when it prints none.
    var nrvPercent: Double?
}

struct Supplement: Codable, Hashable, Identifiable, Sendable {
    var supplementId: String
    var name: String
    var brand: String?
    var form: SupplementForm
    var doseCount: Int
    var everyDay: Bool
    // The number of pieces the nutrient amounts are for.
    var labelCount: Int
    var nutrients: [SupplementNutrient]

    var id: String { supplementId }
}

// One logged dose, with the nutrients of the whole dose.
struct SupplementDose: Codable, Hashable, Identifiable, Sendable {
    var doseId: String
    var supplementId: String?
    var date: IsoDate
    // Nil for a dose logged for another day than the day of logging.
    var takenAt: String?
    var name: String
    var form: SupplementForm
    var doseCount: Int
    var nutrients: [SupplementNutrient]

    var id: String { doseId }

    var takenTime: Date? {
        takenAt.flatMap { try? Date($0, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }
    }
}

struct SupplementDay: Codable, Hashable, Sendable {
    var date: IsoDate
    var timeZone: String
    var supplements: [Supplement]
    var doses: [SupplementDose]
}

struct SupplementDoses: Decodable, Sendable {
    var doses: [SupplementDose]
}

struct SupplementResult: Decodable, Sendable {
    var supplement: Supplement
}

struct SupplementRequest: Encodable, Hashable, Sendable {
    struct Nutrient: Encodable, Hashable, Sendable {
        var name: String
        var amount: Double
        var unit: SupplementUnit
        var nrvPercent: Double?
    }

    var name: String
    var brand: String?
    var form: SupplementForm
    var doseCount: Int
    var everyDay: Bool
    var labelCount: Int
    var nutrients: [Nutrient]
}

struct SupplementReading: Codable, Hashable, Sendable {
    var name: String?
    var brand: String?
    var form: SupplementForm?
    var labelCount: Int
    var nutrients: [SupplementNutrient]
    // Rows of the label whose amount or unit the app cannot use.
    var notRead: [String]
}

// A label photo and what was read from it: nil when the photo shows no amounts.
struct SupplementScan: Hashable, Sendable {
    var photo: Data
    var reading: SupplementReading?
}

private struct SupplementLabelResult: Decodable, Sendable {
    var label: SupplementReading?
}

private struct TakeRequest: Encodable, Sendable {
    var supplementIds: [String]
}

private struct UntakeRequest: Encodable, Sendable {
    var doseIds: [String]
}

private struct NoContent: Codable, Sendable {}

// Every write here is safe to repeat: the app makes the supplement's id, and a day has at most one
// dose of a supplement.
extension LiveAPI {
    func supplementDay(_ date: IsoDate) async throws -> SupplementDay {
        try await call("GET", "/api/supplements/days/\(date)", body: Optional<NoContent>.none)
    }

    func supplementDoses(_ dates: [IsoDate]) async throws -> [SupplementDose] {
        let result: SupplementDoses = try await call(
            "GET", "/api/supplements/doses?dates=\(dates.joined(separator: ","))", body: Optional<NoContent>.none)
        return result.doses
    }

    func saveSupplement(_ id: String, _ body: SupplementRequest) async throws -> Supplement {
        let result: SupplementResult = try await call("PUT", "/api/supplements/\(id)", body: body)
        return result.supplement
    }

    func deleteSupplement(_ id: String) async throws {
        let _: NoContent = try await call("DELETE", "/api/supplements/\(id)", body: NoContent())
    }

    func takeSupplements(_ ids: [String], on date: IsoDate) async throws -> SupplementDay {
        try await call("POST", "/api/supplements/days/\(date)/take", body: TakeRequest(supplementIds: ids))
    }

    func untakeSupplements(_ doseIds: [String], on date: IsoDate) async throws -> SupplementDay {
        try await call("POST", "/api/supplements/days/\(date)/untake", body: UntakeRequest(doseIds: doseIds))
    }

    func readSupplementLabel(_ photo: Data) async throws -> SupplementReading? {
        let result: SupplementLabelResult = try await call(
            "POST", "/api/assistant/supplement-labels", body: LabelRequest(image: photo.base64EncodedString()),
            retries: false, timeout: 45, sharedLimit: false)
        return result.label
    }
}
