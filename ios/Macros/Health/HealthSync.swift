import Foundation
import HealthKit
import Observation
import os

private let logger = Logger(subsystem: "dev.macros.app", category: "Health")

// Runs the Health sync: on launch, on return to the foreground, after each diary write in the app,
// and from background refresh. Each run plans per batch of 30 days, oldest first, and keeps the
// dates still to do, so an interrupted backfill resumes. A run is idempotent.
@MainActor
@Observable
final class HealthSync {
    private(set) var running = false
    private(set) var waiting = false
    private(set) var lastSync: Date?
    private(set) var progress: (done: Int, total: Int)?
    private(set) var lastError: String?
    private(set) var access = HealthWriteAccess.none
    private(set) var enabled: Bool

    let store: any HealthStoring
    private let api: any MacrosAPI
    private let defaults: UserDefaults
    private let timeZone: () -> TimeZone
    private let today: () -> IsoDate
    private let pause: (Duration) async throws -> Void
    private var queued: Set<IsoDate> = []
    private var fullSync: Task<Void, Never>?
    private var fullSyncAgain = false
    var onTimeZone: ((String) -> Void)?
    var onActivityUploaded: () -> Void = {}

    private enum Key {
        static let enabled = "health.enabled"
        static let onboarded = "health.onboarded"
        static let changesNow = "health.changesNow"
        static let pending = "health.pendingDates"
        static let lastSync = "health.lastSync"
        static let uploaded = "health.uploadedActivity"
    }

    init(
        api: any MacrosAPI, store: any HealthStoring, defaults: UserDefaults = .standard,
        timeZone: @escaping () -> TimeZone, today: @escaping () -> IsoDate,
        pause: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.pause = pause
        self.api = api
        self.store = store
        self.defaults = defaults
        self.timeZone = timeZone
        self.today = today
        enabled = defaults.bool(forKey: Key.enabled)
        lastSync = defaults.object(forKey: Key.lastSync) as? Date
    }

    // The onboarding screen shows once, after the first sign-in.
    var needsOnboarding: Bool { store.isAvailable && !defaults.bool(forKey: Key.onboarded) }

    var pendingDates: [IsoDate] { defaults.stringArray(forKey: Key.pending) ?? [] }

    func finishOnboarding(connect: Bool) async {
        defaults.set(true, forKey: Key.onboarded)
        guard connect else { return }
        await connectHealth()
    }

    func connectHealth() async {
        do {
            try await store.requestAuthorization()
            enabled = true
            defaults.set(true, forKey: Key.enabled)
            await refreshAccess()
            await syncAll()
        } catch {
            lastError = "Apple Health did not answer. Try again."
        }
    }

    func requestSupplementAccess() async {
        guard enabled, store.isAvailable else { return }
        try? await store.requestSupplementAuthorization()
    }

    func refreshAccess() async {
        access = await store.writeAccess()
    }

    // Every date the server reports as changed since the last run, plus the last 14 days. The first
    // run has no `since`, so the server lists every date with entries: the backfill. It also takes
    // every date that has this app's samples in Health, so a day whose entries were all deleted
    // while the app was gone loses its stale samples.
    // One full sync at a time: a call while one runs waits for it, then the loop goes round once
    // more, so the second caller's changes are seen with the cursor the first one stored.
    func syncAll() async {
        guard enabled, store.isAvailable else { return }
        if let current = fullSync {
            fullSyncAgain = true
            await Self.wait(for: current)
            return
        }
        let task = Task { @MainActor in
            repeat {
                fullSyncAgain = false
                await syncAllOnce()
            } while fullSyncAgain && !Task.isCancelled
            fullSync = nil
        }
        fullSync = task
        await Self.wait(for: task)
    }

    // A cancelled caller (an expiring background task) cancels the shared run.
    private static func wait(for task: Task<Void, Never>) async {
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func syncAllOnce() async {
        do {
            let since = defaults.string(forKey: Key.changesNow)
            let changes = try await api.changes(since: since)
            addPending(HealthSyncPlanner.window(changed: changes.dates, today: today()))
            if since == nil {
                addPending(try await store.ownDates())
            }
            if await run() {
                defaults.set(changes.now, forKey: Key.changesNow)
                lastSync = .now
                defaults.set(lastSync, forKey: Key.lastSync)
            }
            await uploadActivity()
        } catch {
            fail(error)
        }
    }

    // After a write in the app: only the dates it touched.
    func sync(dates: [IsoDate]) async {
        guard enabled, store.isAvailable, !dates.isEmpty else { return }
        addPending(dates)
        if await run() {
            lastSync = .now
            defaults.set(lastSync, forKey: Key.lastSync)
        }
    }

    // MARK: Runs

    // A date added while a run is going is also queued: the run does not drop it with its batch,
    // and goes round once more for it.
    private func addPending(_ dates: [IsoDate]) {
        let all = Set(pendingDates).union(dates)
        defaults.set(all.sorted(), forKey: Key.pending)
        if running { queued.formUnion(dates) }
    }

    // Returns true when every pending date synced.
    @discardableResult
    private func run() async -> Bool {
        if running { return false }
        running = true
        defer {
            running = false
            progress = nil
        }
        var ok = true
        repeat {
            queued = []
            let batches = HealthSyncPlanner.batches(pendingDates)
            let total = batches.reduce(0) { $0 + $1.count }
            var done = 0
            progress = total > HealthSyncPlanner.recentDays ? (0, total) : nil
            for batch in batches {
                do {
                    try Task.checkCancellation()
                    try await syncPacing(batch: batch)
                    done += batch.count
                    if progress != nil { progress = (done, total) }
                    let finished = Set(batch).subtracting(queued)
                    defaults.set(Array(Set(pendingDates).subtracting(finished)).sorted(), forKey: Key.pending)
                    lastError = nil
                } catch {
                    fail(error)
                    ok = false
                    break
                }
            }
        } while ok && !queued.isEmpty
        return ok
    }

    // The server allows an app token 300 requests a minute, and a backfill reads one day per
    // request. On 429 the run waits for Retry-After and goes on with the days it has not read yet.
    // A wait longer than `longestPause` ends the run quietly; the next run resumes the pending dates.
    static let longestPause = 120

    private func syncPacing(batch: [IsoDate]) async throws {
        var read: [IsoDate: ServerDay] = [:]
        while true {
            do {
                try await sync(batch: batch, read: &read)
                return
            } catch APIError.rateLimited(let seconds) where seconds <= Self.longestPause {
                waiting = true
                defer { waiting = false }
                try await pause(.seconds(seconds))
            }
        }
    }

    private func sync(batch: [IsoDate], read: inout [IsoDate: ServerDay]) async throws {
        var days: [ServerDay] = []
        for date in batch {
            if read[date] == nil {
                let day = try await api.day(date)
                onTimeZone?(day.timeZone)
                read[date] = ServerDay(day)
            }
            days.append(read[date]!)
        }
        let doses = Dictionary(grouping: try await api.supplementDoses(batch), by: \.date)
        for index in days.indices { days[index].doses = doses[days[index].date] ?? [] }
        let entryIds = days.flatMap { $0.entries.map(\.entryId) }
        let records = try await store.records(dates: batch, entryIds: entryIds)
        let supplements = try await store.doseRecords(dates: batch)
        let actions =
            HealthSyncPlanner.plan(days: days, food: records.food, water: records.water)
            + HealthSyncPlanner.planDoses(days: days, records: supplements.doses, writable: supplements.writable)
        if !actions.isEmpty {
            try await store.apply(actions)
        }
    }

    // MARK: Reads (B8)

    static let activityDays = 7

    // Uploads the last 7 days of active energy, resting energy, steps and weight. A day goes up
    // again only when its values changed since the last upload.
    func uploadActivity() async {
        guard enabled, store.isAvailable else { return }
        var uploaded = defaults.dictionary(forKey: Key.uploaded) as? [String: String] ?? [:]
        var sent = false
        defer { if sent { onActivityUploaded() } }
        let zone = timeZone()
        for offset in 0..<Self.activityDays where !Task.isCancelled {
            let date = Dates.addDays(today(), -offset)
            do {
                let values = try await store.activity(date: date, timeZone: zone)
                let fingerprint = Self.fingerprint(values)
                guard uploaded[date] != fingerprint else { continue }
                try await api.putHealthDay(date, values)
                uploaded[date] = fingerprint
                sent = true
            } catch {
                fail(error)
                break
            }
        }
        let oldest = Dates.addDays(today(), -Self.activityDays)
        defaults.set(uploaded.filter { $0.key > oldest }, forKey: Key.uploaded)
    }

    private func fail(_ error: Error) {
        if error is CancellationError { return }
        if case .rateLimited = error as? APIError { return }
        // Health is encrypted while the iPhone is locked, so a background refresh often stops here.
        // The dates stay pending, and the sync on return to the foreground writes them.
        if (error as? HKError)?.code == .errorDatabaseInaccessible { return }
        logger.error("[Health Sync] Sync failed: \(String(describing: error), privacy: .public)")
        lastError = ErrorText.describe(error)
    }

    static func fingerprint(_ values: HealthDayRequest) -> String {
        [values.activeKcal, values.basalKcal, values.steps, values.weightKg]
            .map { $0.map { String(format: "%.1f", $0) } ?? "-" }
            .joined(separator: "|")
    }
}
