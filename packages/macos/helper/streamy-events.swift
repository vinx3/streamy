// streamy-events: print calendar events from the macOS calendar store (EventKit) as JSON.
//
//   streamy-events --from <ISO 8601> --to <ISO 8601> [--calendars "Work,Personal"]
//
// stdout: { "status": "ok" | "denied" | "restricted" | "error", "message"?: string,
//           "events": [{ id, title, start, end, allDay, calendar, calendarColor,
//                        location?, url?, notes? }] }
// The exit code is 0 whenever JSON was printed, including "denied". The Info.plist that carries
// the usage descriptions is linked into this binary (see the daemon's helper build).
import AppKit
import EventKit
import Foundation

func emit(_ status: String, _ message: String? = nil, _ events: [[String: Any]] = []) -> Never {
  var out: [String: Any] = ["status": status, "events": events]
  if let message = message { out["message"] = message }
  let data =
    (try? JSONSerialization.data(withJSONObject: out, options: [.withoutEscapingSlashes]))
    ?? Data("{\"status\":\"error\",\"message\":\"encode failed\",\"events\":[]}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(0)
}

func argValue(_ name: String) -> String? {
  let args = CommandLine.arguments
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}

let plainFormatter = ISO8601DateFormatter()
plainFormatter.formatOptions = [.withInternetDateTime]
let fractionalFormatter = ISO8601DateFormatter()
fractionalFormatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

func parseDate(_ s: String) -> Date? {
  return plainFormatter.date(from: s) ?? fractionalFormatter.date(from: s)
}

guard let fromText = argValue("--from"), let toText = argValue("--to"),
  let from = parseDate(fromText), let to = parseDate(toText), from < to
else {
  emit("error", "usage: streamy-events --from <ISO 8601> --to <ISO 8601> [--calendars a,b]")
}
let wanted: Set<String>? = argValue("--calendars").map {
  Set($0.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
}

let store = EKEventStore()

func currentStatus() -> String {
  switch EKEventStore.authorizationStatus(for: .event) {
  case .notDetermined: return "undetermined"
  case .restricted: return "restricted"
  case .denied: return "denied"
  case .writeOnly: return "denied"
  default: return "granted"  // .fullAccess (macOS 14+) and the legacy .authorized
  }
}

var status = currentStatus()
if status == "undetermined" {
  let done = DispatchSemaphore(value: 0)
  let handler: EKEventStoreRequestAccessCompletionHandler = { _, _ in done.signal() }
  if #available(macOS 14.0, *) {
    store.requestFullAccessToEvents(completion: handler)
  } else {
    store.requestAccess(to: .event, completion: handler)
  }
  // The permission prompt waits for a click; give up eventually instead of hanging forever.
  if done.wait(timeout: .now() + 120) == .timedOut {
    emit("error", "timed out waiting for the calendar permission prompt")
  }
  status = currentStatus()
  if status == "undetermined" { status = "denied" }
}
if status == "denied" { emit("denied", "calendar access denied") }
if status == "restricted" { emit("restricted", "calendar access restricted") }

var calendars: [EKCalendar]? = nil
if let wanted = wanted {
  calendars = store.calendars(for: .event).filter { wanted.contains($0.title) }
  if calendars!.isEmpty { emit("ok", "no calendar matches the filter", []) }
}

func hex(_ cg: CGColor?) -> String {
  guard let cg = cg, let c = NSColor(cgColor: cg)?.usingColorSpace(.sRGB) else { return "#8E8E93" }
  func b(_ v: CGFloat) -> Int { return max(0, min(255, Int((v * 255).rounded()))) }
  return String(format: "#%02X%02X%02X", b(c.redComponent), b(c.greenComponent), b(c.blueComponent))
}

let predicate = store.predicateForEvents(withStart: from, end: to, calendars: calendars)
var rows: [[String: Any]] = []
for e in store.events(matching: predicate).sorted(by: { $0.startDate < $1.startDate }) {
  if e.status == .canceled { continue }
  if let me = e.attendees?.first(where: { $0.isCurrentUser }), me.participantStatus == .declined {
    continue
  }
  var row: [String: Any] = [
    "id": e.eventIdentifier ?? UUID().uuidString,
    "title": e.title ?? "(no title)",
    "start": plainFormatter.string(from: e.startDate),
    "end": plainFormatter.string(from: e.endDate),
    "allDay": e.isAllDay,
    "calendar": e.calendar.title,
    "calendarColor": hex(e.calendar.cgColor),
  ]
  if let v = e.location, !v.isEmpty { row["location"] = v }
  if let v = e.url?.absoluteString, !v.isEmpty { row["url"] = v }
  if let v = e.notes, !v.isEmpty { row["notes"] = v }
  rows.append(row)
}
emit("ok", nil, rows)
