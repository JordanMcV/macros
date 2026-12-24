import Foundation

enum JSON {
    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }()
}

enum APIError: Error, Equatable, Sendable {
    // No answer: Tailscale off, no network, or a timeout. The write may have reached the server.
    case offline
    case unauthenticated
    case server(status: Int, code: String, currentVersion: Int?)
    // 429: wait this many seconds before the next request.
    case rateLimited(retryAfter: Int)
    case decoding(String)

    var code: String? {
        switch self {
        case .server(_, let code, _): code
        case .rateLimited: "rate_limited"
        default: nil
        }
    }

    // The write may have committed, so the screen reloads the day.
    var isAmbiguous: Bool {
        switch self {
        case .offline: true
        case .server(let status, _, _): status >= 500
        default: false
        }
    }

    var isRetryable: Bool {
        switch self {
        case .offline: true
        case .server(let status, _, _): status == 503
        default: false
        }
    }
}

// Everything the screens and the Health sync ask of the server. LiveAPI talks to the server;
// SampleAPI (DEBUG) serves sample data for previews and screenshots.
protocol MacrosAPI: Sendable {
    func me() async throws -> AppMe
    func revokeToken() async throws

    func day(_ date: IsoDate) async throws -> Day
    func changes(since: String?) async throws -> DiaryChanges
    func putHealthDay(_ date: IsoDate, _ body: HealthDayRequest) async throws

    func report(from: IsoDate, to: IsoDate) async throws -> Report
    func goals() async throws -> Goals
    func goalImpact(_ effectiveFrom: IsoDate) async throws -> GoalImpact
    func setGoal(_ body: SetGoalRequest) async throws -> Goals

    func logFoods(_ body: LogFoodsRequest) async throws -> DiaryWriteResult
    func quickAdd(_ body: QuickAddRequest) async throws -> DiaryWriteResult
    func updateEntry(_ body: UpdateEntryRequest) async throws -> DiaryWriteResult
    func deleteEntries(_ body: DeleteEntriesRequest) async throws -> DiaryWriteResult
    func copyMeal(_ body: CopyMealRequest) async throws -> DiaryWriteResult
    func setDay(_ body: SetDayRequest) async throws -> SetDayResult
    func undo(_ body: UndoRequest) async throws -> DiaryWriteResult
    func logSavedMeal(_ body: LogSavedMealRequest) async throws -> DiaryWriteResult
    func createSavedMeal(_ body: CreateSavedMealRequest) async throws -> CreateSavedMealResult

    func assistantTurn(_ body: AssistantTurnRequest) async throws -> AssistantTurn
    func confirmProposal(_ id: String, _ body: ProposalConfirmRequest) async throws -> ProposalConfirmResult
    func readLabel(_ photo: Data) async throws -> LabelReading?

    func searchFoods(_ text: String) async throws -> [Food]
    func recentFoods() async throws -> [RecentFood]
    func frequentFoods() async throws -> [RecentFood]
    func foodPairings(foodId: String, date: IsoDate, meal: Meal) async throws -> FoodPairings
    func myFoods() async throws -> [Food]
    func savedMeals() async throws -> [SavedMeal]

    // Create and manage foods and saved meals (LiveAPI+Foods.swift).
    func createFood(_ body: CreateFoodRequest) async throws -> CreateFoodResult
    func customFood(_ id: String) async throws -> CustomFoodDetail
    func editFood(_ id: String, _ body: EditFoodRequest) async throws -> CustomFoodDetail
    func deleteFood(_ id: String) async throws -> DeleteFoodResult
    func savedMeal(_ id: String) async throws -> SavedMealDetail
    func createSavedMeal(items body: CreateSavedMealFromItemsRequest) async throws -> CreateSavedMealResult
    func editSavedMeal(_ id: String, _ body: EditSavedMealRequest) async throws -> SavedMeal
    func deleteSavedMeal(_ id: String, _ body: DeleteSavedMealRequest) async throws -> DeleteSavedMealResult

    // Supplements (SupplementModels.swift).
    func supplementDay(_ date: IsoDate) async throws -> SupplementDay
    func supplementDoses(_ dates: [IsoDate]) async throws -> [SupplementDose]
    func saveSupplement(_ id: String, _ body: SupplementRequest) async throws -> Supplement
    func deleteSupplement(_ id: String) async throws
    func takeSupplements(_ ids: [String], on date: IsoDate) async throws -> SupplementDay
    func untakeSupplements(_ doseIds: [String], on date: IsoDate) async throws -> SupplementDay
    func readSupplementLabel(_ photo: Data) async throws -> SupplementReading?
}

final class LiveAPI: MacrosAPI {
    private let baseURL: URL
    private let session: URLSession
    private let token: @Sendable () -> String?
    private let gate: RequestGate
    private let onUnauthenticated: @Sendable () -> Void

    // No cookie store: a request with both a session cookie and a bearer token is refused.
    static let cookielessSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        return URLSession(configuration: configuration)
    }()

    init(
        baseURL: URL = AppConfig.serverURL, session: URLSession = LiveAPI.cookielessSession, gate: RequestGate = RequestGate(),
        onUnauthenticated: @escaping @Sendable () -> Void = {}, token: @escaping @Sendable () -> String?
    ) {
        self.baseURL = baseURL
        self.session = session
        self.gate = gate
        self.onUnauthenticated = onUnauthenticated
        self.token = token
    }

    // MARK: Sign-in

    // No bearer token yet: the code and the PKCE verifier prove the link.
    static func exchange(
        code: String, verifier: String, baseURL: URL = AppConfig.serverURL, session: URLSession = cookielessSession
    ) async throws -> TokenResponse {
        let request = try makeRequest(
            baseURL: baseURL, method: "POST", path: "/api/app/token",
            body: TokenRequest(code: code, verifier: verifier, deviceName: AppConfig.clientName), token: nil)
        return try await send(request, session: session)
    }

    // Revokes a token this app no longer holds as its own: the one kept after a sign-out that
    // could not reach the server.
    static func revoke(
        token: String, baseURL: URL = AppConfig.serverURL, session: URLSession = cookielessSession
    ) async throws {
        struct Empty: Codable {}
        let request = try makeRequest(baseURL: baseURL, method: "POST", path: "/api/app/token/revoke", body: Empty(), token: token)
        let _: Empty = try await send(request, session: session)
    }

    func me() async throws -> AppMe { try await get("/api/app/me") }

    func revokeToken() async throws {
        let _: Empty = try await post("/api/app/token/revoke", Empty())
    }

    // MARK: Diary

    func day(_ date: IsoDate) async throws -> Day { try await get("/api/diary/days/\(date)") }

    func changes(since: String?) async throws -> DiaryChanges {
        var path = "/api/diary/changes"
        if let since { path += "?" + query(["since": since]) }
        return try await get(path)
    }

    func putHealthDay(_ date: IsoDate, _ body: HealthDayRequest) async throws {
        let _: Empty = try await call("PUT", "/api/health/days/\(date)", body: body)
    }

    func logFoods(_ body: LogFoodsRequest) async throws -> DiaryWriteResult { try await post("/api/diary/log-foods", body) }
    func quickAdd(_ body: QuickAddRequest) async throws -> DiaryWriteResult { try await post("/api/diary/quick-add", body) }
    func updateEntry(_ body: UpdateEntryRequest) async throws -> DiaryWriteResult {
        try await post("/api/diary/update-entry", body)
    }
    func deleteEntries(_ body: DeleteEntriesRequest) async throws -> DiaryWriteResult {
        try await post("/api/diary/delete-entries", body)
    }
    func copyMeal(_ body: CopyMealRequest) async throws -> DiaryWriteResult { try await post("/api/diary/copy-meal", body) }
    func setDay(_ body: SetDayRequest) async throws -> SetDayResult { try await post("/api/diary/set-day", body) }
    func undo(_ body: UndoRequest) async throws -> DiaryWriteResult { try await post("/api/diary/undo", body) }
    func logSavedMeal(_ body: LogSavedMealRequest) async throws -> DiaryWriteResult {
        try await post("/api/diary/log-saved-meal", body)
    }
    func createSavedMeal(_ body: CreateSavedMealRequest) async throws -> CreateSavedMealResult {
        try await post("/api/saved-meals", body)
    }

    // MARK: Foods

    func searchFoods(_ text: String) async throws -> [Food] {
        let isBarcode = text.range(of: #"^\d{8,14}$"#, options: .regularExpression) != nil
        let params = isBarcode ? ["barcode": text, "limit": "20"] : ["q": text, "limit": "20"]
        let result: FoodSearchResult = try await get("/api/foods/search?" + query(params))
        return result.foods
    }

    func recentFoods() async throws -> [RecentFood] {
        let result: RecentFoods = try await get("/api/foods/recent?limit=100")
        return result.foods
    }

    func frequentFoods() async throws -> [RecentFood] {
        let result: RecentFoods = try await get("/api/foods/frequent?limit=30")
        return result.foods
    }

    func foodPairings(foodId: String, date: IsoDate, meal: Meal) async throws -> FoodPairings {
        try await get("/api/foods/pairings?food_id=\(foodId)&date=\(date)&meal=\(meal.rawValue)")
    }

    func myFoods() async throws -> [Food] {
        let result: FoodSearchResult = try await get("/api/foods/mine")
        return result.foods
    }

    func savedMeals() async throws -> [SavedMeal] {
        // 20 a page; a user has at most 100.
        var meals: [SavedMeal] = []
        repeat {
            let page: SavedMealList = try await get("/api/saved-meals?" + query(["offset": String(meals.count)]))
            meals += page.savedMeals
            if page.savedMeals.isEmpty || meals.count >= page.total { break }
        } while true
        return meals
    }

    // MARK: Reports and goals

    func report(from: IsoDate, to: IsoDate) async throws -> Report {
        try await get("/api/reports?" + query(["from": from, "to": to]))
    }

    func goals() async throws -> Goals { try await get("/api/goals") }

    func goalImpact(_ effectiveFrom: IsoDate) async throws -> GoalImpact {
        try await get("/api/goals/impact?" + query(["effective_from": effectiveFrom]))
    }

    func setGoal(_ body: SetGoalRequest) async throws -> Goals { try await post("/api/goals", body) }

    // MARK: Transport

    private struct Empty: Codable {}

    private func get<T: Decodable>(_ path: String) async throws -> T {
        try await call("GET", path, body: Optional<Empty>.none)
    }

    private func post<B: Encodable, T: Decodable>(_ path: String, _ body: B) async throws -> T {
        try await call("POST", path, body: body)
    }

    // A write retries once on an answer that the same request may fix; the idempotency key in the
    // body makes the retry safe. A write without a key passes `retries: false`. A route with its own
    // rate limit passes `sharedLimit: false`, so its 429 does not hold every other request.
    func call<B: Encodable, T: Decodable>(
        _ method: String, _ path: String, body: B?, retries: Bool = true, timeout: TimeInterval = 20, sharedLimit: Bool = true
    ) async throws -> T {
        let request = try Self.makeRequest(
            baseURL: baseURL, method: method, path: path, body: body, token: token(), timeout: timeout)
        do {
            try gate.check()
            do {
                return try await Self.send(request, session: session)
            } catch let error as APIError where error.isRetryable && retries {
                return try await Self.send(request, session: session)
            }
        } catch APIError.rateLimited(let seconds) {
            if sharedLimit { gate.hold(seconds: seconds) }
            throw APIError.rateLimited(retryAfter: seconds)
        } catch APIError.unauthenticated {
            onUnauthenticated()
            throw APIError.unauthenticated
        }
    }

    private func query(_ values: [String: String]) -> String {
        var components = URLComponents()
        components.queryItems = values.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return components.percentEncodedQuery ?? ""
    }

    static func makeRequest<B: Encodable>(
        baseURL: URL, method: String, path: String, body: B?, token: String?, timeout: TimeInterval = 20
    ) throws -> URLRequest {
        guard let url = URL(string: path, relativeTo: baseURL) else { throw APIError.decoding("bad path \(path)") }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = try JSON.encoder.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        request.httpShouldHandleCookies = false
        return request
    }

    static func send<T: Decodable>(_ request: URLRequest, session: URLSession) async throws -> T {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            // A cancelled task (an expiring background refresh) stops; it is not a lost network.
            if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled {
                throw CancellationError()
            }
            throw APIError.offline
        }
        guard let http = response as? HTTPURLResponse else { throw APIError.offline }
        guard (200..<300).contains(http.statusCode) else {
            throw mapError(status: http.statusCode, data: data, retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
        }
        if http.statusCode == 204 || data.isEmpty {
            if let empty = Empty() as? T { return empty }
            return try decode(T.self, from: Data("{}".utf8))
        }
        return try decode(T.self, from: data)
    }

    static func mapError(status: Int, data: Data, retryAfter: String? = nil) -> APIError {
        let body = try? JSON.decoder.decode(APIErrorBody.self, from: data)
        if status == 401 { return .unauthenticated }
        if status == 429 { return .rateLimited(retryAfter: retryAfter.flatMap { Int($0) }.map { max(1, $0) } ?? 60) }
        return .server(status: status, code: body?.error ?? "http_\(status)", currentVersion: body?.currentVersion)
    }

    private static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSON.decoder.decode(type, from: data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }
}
