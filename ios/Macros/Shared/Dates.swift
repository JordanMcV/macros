import Foundation

// ISO dates are calendar dates. They are parsed and formatted in UTC, so the day stays as written.
enum Dates {
    private static let utc = TimeZone(identifier: "UTC")!

    private static func formatter(_ format: String, timeZone: TimeZone = utc) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = timeZone
        formatter.dateFormat = format
        return formatter
    }

    private static let iso = formatter("yyyy-MM-dd")
    private static let weekday = formatter("EEEE")
    private static let dayMonth = formatter("d MMMM")
    private static let weekdayDayMonth = formatter("EEEE d MMMM")
    private static let shortDay = formatter("EEE d MMM")

    static func date(_ iso: IsoDate) -> Date? { Self.iso.date(from: iso) }

    static func iso(_ date: Date) -> IsoDate { Self.iso.string(from: date) }

    // The calendar date of an instant in a time zone, as the server resolves "today".
    static func isoDate(of instant: Date, in timeZone: TimeZone) -> IsoDate {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let parts = calendar.dateComponents([.year, .month, .day], from: instant)
        return String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
    }

    static func addDays(_ iso: IsoDate, _ days: Int) -> IsoDate {
        guard let date = date(iso) else { return iso }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = utc
        return Self.iso(calendar.date(byAdding: .day, value: days, to: date)!)
    }

    static func days(from start: IsoDate, to end: IsoDate) -> [IsoDate] {
        var result: [IsoDate] = []
        var day = start
        while day <= end {
            result.append(day)
            day = addDays(day, 1)
        }
        return result
    }

    // "Wednesday"
    static func weekdayName(_ iso: IsoDate) -> String { date(iso).map(weekday.string) ?? iso }
    // "11 November"
    static func dayMonthText(_ iso: IsoDate) -> String { date(iso).map(dayMonth.string) ?? iso }
    // "Wednesday 11 November"
    static func longText(_ iso: IsoDate) -> String { date(iso).map(weekdayDayMonth.string) ?? iso }
    // "Wed 11 Nov"
    static func shortText(_ iso: IsoDate) -> String { date(iso).map(shortDay.string) ?? iso }

    // "Today", "Tomorrow", "Yesterday", or "Wed 11 Nov"
    static func relativeText(_ iso: IsoDate, today: IsoDate) -> String {
        switch iso {
        case today: "Today"
        case addDays(today, 1): "Tomorrow"
        case addDays(today, -1): "Yesterday"
        default: shortText(iso)
        }
    }

    // A date picker gives a local instant; its calendar day in the device zone is the ISO date.
    static func isoFromPicker(_ date: Date) -> IsoDate { isoDate(of: date, in: .current) }

    static func pickerDate(_ iso: IsoDate) -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let parts = iso.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return .now }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)) ?? .now
    }
}
