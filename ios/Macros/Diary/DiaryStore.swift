import Foundation
import Observation
import WidgetKit

// What the Add food sheet logs to.
struct AddTarget: Identifiable, Hashable {
    var date: IsoDate
    var meal: Meal

    var id: String { "\(date)-\(meal.rawValue)" }
}

// The diary screens' shared state: the days loaded so far, the selected date, and every write.
// Each write shows its result in the undo bar, reloads the days it touched, and tells the Health
// sync which dates changed.
@MainActor
@Observable
final class DiaryStore {
    private(set) var days: [IsoDate: Day] = [:]
    private(set) var loadErrors: [IsoDate: Error] = [:]
    private(set) var supplementDays: [IsoDate: SupplementDay] = [:]
    private(set) var supplementErrors: [IsoDate: Error] = [:]
    var selectedDate: IsoDate {
        didSet { if !settingDefault { userPickedDate = true } }
    }
    @ObservationIgnored private var userPickedDate = false
    @ObservationIgnored private var settingDefault = false
    var addTarget: AddTarget?
    // Notes the user wrote that the server does not have yet, by date.
    private(set) var unsavedNotes: [IsoDate: String] = [:]
    private(set) var failedNotes: Set<IsoDate> = []
    private var notesInFlight: Set<IsoDate> = []
    // Counts the changes that screens summarising many days (Reports, Goals) reload for: writes in
    // this app, a return to the foreground, and Health activity uploads.
    private(set) var revision = 0

    let api: any MacrosAPI
    let toasts: ToastCenter
    private let today: () -> IsoDate
    private let timeZone: () -> TimeZone
    var onDatesChanged: ([IsoDate]) -> Void = { _ in }
    // The date, and whether a dose was added: the first dose asks for the Apple Health types.
    var onDosesChanged: (IsoDate, Bool) -> Void = { _, _ in }
    var onReachability: (Bool) -> Void = { _ in }
    var onTimeZone: (String) -> Void = { _ in }

    init(
        api: any MacrosAPI, toasts: ToastCenter, timeZone: @escaping () -> TimeZone = { .current },
        today: @escaping () -> IsoDate
    ) {
        self.api = api
        self.toasts = toasts
        self.timeZone = timeZone
        self.today = today
        selectedDate = today()
    }

    var todayDate: IsoDate { today() }

    // The store starts before the profile, so its first "today" is the phone's. Once the profile
    // time zone is known, today moves to the profile's date, unless the user picked a date.
    func profileLoaded() {
        guard !userPickedDate else { return }
        settingDefault = true
        selectedDate = today()
        settingDefault = false
    }

    func load(_ date: IsoDate) async {
        do {
            let day = try await api.day(date)
            onTimeZone(day.timeZone)
            // The widgets show today; a change here refreshes them from the server.
            if date == today(), days[date] != day { WidgetCenter.shared.reloadAllTimelines() }
            days[date] = day
            loadErrors[date] = nil
            onReachability(true)
        } catch {
            loadErrors[date] = error
            report(error)
        }
    }

    func reload(_ dates: [IsoDate]) async {
        for date in Set(dates) where days[date] != nil || date == selectedDate {
            await load(date)
        }
    }

    // The meal the glass "+" button and the Foods tab add to, by the time of day in the profile zone,
    // the zone of the date they add to.
    func defaultMeal(at date: Date = .now) -> Meal {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone()
        let hour = calendar.component(.hour, from: date)
        switch hour {
        case ..<11: return .breakfast
        case ..<15: return .lunch
        case ..<17: return .snacks
        case ..<21: return .dinner
        default: return .snacks
        }
    }

    // MARK: Writes

    // Runs a write. On success it shows `message` with Undo (when undoable), reloads the touched
    // dates and returns nil. On failure it returns the error text for the form, after reloading the
    // day when the answer means the day changed or the write may have gone through.
    @discardableResult
    func write(
        _ dates: [IsoDate],
        undoable: Bool = true,
        message: @escaping (DiaryWriteResult) -> String?,
        _ send: @escaping () async throws -> DiaryWriteResult
    ) async -> String? {
        do {
            let result = try await send()
            onReachability(true)
            if let text = message(result) {
                toasts.show(text, action: undoable ? .undo(operationId: result.operationId) : nil)
            }
            let touched = dates + [result.date] + result.days.map(\.date)
            await reload(touched)
            changed(Array(Set(touched)))
            return nil
        } catch {
            report(error)
            if let apiError = error as? APIError, apiError.isAmbiguous || ErrorText.isStale(error) {
                await reload(dates)
            }
            return ErrorText.describe(error)
        }
    }

    @discardableResult
    func setDay(_ body: SetDayRequest, message: String?) async -> String? {
        do {
            _ = try await api.setDay(body)
            onReachability(true)
            if let message { toasts.show(message) }
            await load(body.date)
            changed([body.date])
            return nil
        } catch {
            report(error)
            if (error as? APIError)?.isAmbiguous == true { await load(body.date) }
            let text = ErrorText.describe(error)
            toasts.show(text, isError: true)
            return text
        }
    }

    // One notes save per date at a time. Text typed while one is on the way goes in the next save.
    // A failed save keeps the text, and the next save sends it again.
    func saveNotes(_ text: String, date: IsoDate) async {
        unsavedNotes[date] = text
        failedNotes.remove(date)
        guard !notesInFlight.contains(date) else { return }
        notesInFlight.insert(date)
        defer { notesInFlight.remove(date) }
        while let wanted = unsavedNotes[date] {
            let trimmed = wanted.trimmingCharacters(in: .whitespacesAndNewlines)
            let next: String? = trimmed.isEmpty ? nil : String(wanted.prefix(2000))
            if let day = days[date], day.notes == next {
                unsavedNotes[date] = nil
                return
            }
            let failed = await setDay(SetDayRequest(date: date, notes: next.map { .set($0) } ?? .clear), message: "Notes saved.")
            if failed != nil {
                failedNotes.insert(date)
                return
            }
            if unsavedNotes[date] == wanted { unsavedNotes[date] = nil }
        }
    }

    // MARK: Supplements

    func loadSupplements(_ date: IsoDate) async {
        do {
            supplementDays[date] = try await api.supplementDay(date)
            supplementErrors[date] = nil
            onReachability(true)
        } catch is CancellationError {
        } catch {
            supplementErrors[date] = error
            report(error)
        }
    }

    func takeSupplements(_ ids: [String], date: IsoDate) async {
        await changeDoses(date, added: true) { try await $0.takeSupplements(ids, on: date) }
    }

    func untakeSupplement(_ dose: SupplementDose, date: IsoDate) async {
        await changeDoses(date, added: false) { try await $0.untakeSupplements([dose.id], on: date) }
    }

    private func changeDoses(
        _ date: IsoDate, added: Bool, _ send: (any MacrosAPI) async throws -> SupplementDay
    ) async {
        do {
            supplementDays[date] = try await send(api)
            onReachability(true)
            onDosesChanged(date, added)
        } catch {
            report(error)
            toasts.show(ErrorText.describe(error), isError: true)
            await loadSupplements(date)
            // The write may have gone through, and a removed dose is not in the server's changes.
            if (error as? APIError)?.isAmbiguous == true { onDosesChanged(date, added) }
        }
    }

    func saveSupplement(_ id: String, _ body: SupplementRequest, date: IsoDate) async throws {
        try await changeSupplement(date) { _ = try await $0.saveSupplement(id, body) }
    }

    func deleteSupplement(_ id: String, date: IsoDate) async throws {
        try await changeSupplement(date) { try await $0.deleteSupplement(id) }
    }

    // The other days show the supplement too, so they load again when they open.
    private func changeSupplement(_ date: IsoDate, _ send: (any MacrosAPI) async throws -> Void) async throws {
        do {
            try await send(api)
        } catch {
            report(error)
            throw error
        }
        supplementDays = supplementDays.filter { $0.key == date }
        await loadSupplements(date)
    }

    func perform(_ action: ToastCenter.Toast.Action) async {
        let operationId: String
        let isRedo: Bool
        switch action {
        case .undo(let id): (operationId, isRedo) = (id, false)
        case .redo(let id): (operationId, isRedo) = (id, true)
        }
        do {
            let result = try await api.undo(UndoRequest(operationId: operationId))
            toasts.show(isRedo ? "Redone." : "Undone.", action: isRedo ? nil : .redo(operationId: result.operationId))
            let touched = [result.date] + result.days.map(\.date)
            await reload(touched)
            changed(touched)
        } catch {
            report(error)
            toasts.show(ErrorText.describe(error), isError: true)
            if ErrorText.isStale(error) { await reload([selectedDate]) }
        }
    }

    // Writes the chat assistant made on the server: reload the days they touched, as after a write here.
    func applied(_ results: [DiaryWriteResult]) async {
        let touched = Array(Set(results.flatMap { [$0.date] + $0.days.map(\.date) }))
        guard !touched.isEmpty else { return }
        onReachability(true)
        await reload(touched)
        changed(touched)
    }

    // The chat turn got no clear answer, so the assistant may have written: to today, or to a date
    // the conversation touched before.
    func mayHaveWritten(_ dates: [IsoDate] = []) async {
        await reload([todayDate, selectedDate] + dates)
        serverMayHaveChanged()
    }

    // Undo for a chat card. The card shows the result, so the undo bar stays closed.
    func undoWithoutToast(_ operationId: String, date: IsoDate) async throws -> DiaryWriteResult {
        do {
            let result = try await api.undo(UndoRequest(operationId: operationId))
            onReachability(true)
            await applied([result])
            return result
        } catch {
            report(error)
            if ErrorText.isStale(error) || (error as? APIError)?.isAmbiguous == true { await reload([date, todayDate]) }
            throw error
        }
    }

    // A new goal changes the remaining values of the days from its start, and the reports.
    func goalChanged() async {
        revision += 1
        await reload([selectedDate])
    }

    // The server may hold changes made elsewhere: through Claude, the web, or a Health upload.
    func serverMayHaveChanged() {
        revision += 1
    }

    private func changed(_ dates: [IsoDate]) {
        revision += 1
        onDatesChanged(dates)
    }

    private func report(_ error: Error) {
        switch error as? APIError {
        case .offline: onReachability(false)
        default: break
        }
    }
}
