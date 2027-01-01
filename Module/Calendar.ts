// Developed By github.com/@mairhythmhoon
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";

dotenv.config({ path: "Secure/.env" });

interface FestivalEvent {
    date: string;          // DD-MM-YYYY
    festival_name: string;
}

const CURRENT_YEAR = new Date().getFullYear();

// ---- Date helpers ----
function formatDate(d: Date): string {
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    return `${dd}-${mm}-${d.getFullYear()}`;
}

function parseDate(d: string): number {
    const [day, month, year] = d.split("-").map(Number);
    return new Date(year, month - 1, day).getTime();
}

// ---- RRULE expansion — ONLY within CURRENT_YEAR ----
function expandRRuleCurrentYear(start: Date, rrule: string): Date[] {
    const parts: Record<string, string> = {};
    for (const p of rrule.split(";")) {
        const [k, v] = p.split("=");
        if (k && v) parts[k.toUpperCase()] = v.toUpperCase();
    }

    const freq = parts["FREQ"];
    const count = parts["COUNT"] ? parseInt(parts["COUNT"], 10) : Infinity;
    const interval = parts["INTERVAL"] ? parseInt(parts["INTERVAL"], 10) : 1;

    // Hard boundary: end of the current year
    const yearEnd = new Date(CURRENT_YEAR, 11, 31, 23, 59, 59);

    // Optional UNTIL from rule
    let ruleUntil = yearEnd;
    if (parts["UNTIL"]) {
        const m = parts["UNTIL"].match(/^(\d{4})(\d{2})(\d{2})/);
        if (m) {
            const u = new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59);
            if (u.getTime() < ruleUntil.getTime()) ruleUntil = u;
        }
    }

    const out: Date[] = [];
    let cur = new Date(start.getTime());
    let n = 0;
    const MAX_OCCURRENCES = 500;

    while (cur.getTime() <= ruleUntil.getTime() && n < count && out.length < MAX_OCCURRENCES) {
        if (cur.getFullYear() === CURRENT_YEAR) {
            out.push(new Date(cur.getTime()));
        }
        n++;

        switch (freq) {
            case "YEARLY":  cur.setFullYear(cur.getFullYear() + interval); break;
            case "MONTHLY": cur.setMonth(cur.getMonth() + interval); break;
            case "WEEKLY":  cur.setDate(cur.getDate() + 7 * interval); break;
            case "DAILY":   cur.setDate(cur.getDate() + interval); break;
            default:
                // Unsupported FREQ → just the start date, if in current year
                return start.getFullYear() === CURRENT_YEAR
                    ? [new Date(start.getTime())]
                    : [];
        }
    }

    return out;
}

// ---- ICS parser ----
function parseIcs(icsText: string): FestivalEvent[] {
    // Unfold folded lines
    const unfolded = icsText.replace(/\r?\n[ \t]/g, "");
    const lines = unfolded.split(/\r?\n/);

    const events: FestivalEvent[] = [];
    let ev: {
        date?: string;
        festival_name?: string;
        rrule?: string;
        exdates?: Set<string>;
    } = {};

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;

        if (line === "BEGIN:VEVENT") { ev = {}; continue; }

        if (line === "END:VEVENT") {
            if (ev.date && ev.festival_name) {
                const [dd, mm, yyyy] = ev.date.split("-").map(Number);
                const start = new Date(yyyy, mm - 1, dd);

                if (ev.rrule) {
                    // Expand but keep only occurrences in CURRENT_YEAR
                    for (const occ of expandRRuleCurrentYear(start, ev.rrule)) {
                        const key = formatDate(occ);
                        if (ev.exdates && ev.exdates.has(key)) continue;
                        events.push({
                            date: key,
                            festival_name: ev.festival_name,
                        });
                    }
                } else if (yyyy === CURRENT_YEAR) {
                    // Non-recurring: keep only if in current year
                    events.push({
                        date: ev.date,
                        festival_name: ev.festival_name,
                    });
                }
            }
            ev = {};
            continue;
        }

        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const key = line.slice(0, colon).split(";")[0].toUpperCase();
        const value = line.slice(colon + 1);

        if (key === "DTSTART") {
            const m = value.match(/^(\d{4})(\d{2})(\d{2})/);
            if (m) ev.date = `${m[3]}-${m[2]}-${m[1]}`;
        } else if (key === "SUMMARY") {
            ev.festival_name = value;
        } else if (key === "RRULE") {
            ev.rrule = value;
        } else if (key === "EXDATE") {
            if (!ev.exdates) ev.exdates = new Set();
            for (const part of value.split(",")) {
                const m = part.match(/^(\d{4})(\d{2})(\d{2})/);
                if (m) ev.exdates.add(`${m[3]}-${m[2]}-${m[1]}`);
            }
        }
    }

    return events;
}

async function main_(): Promise<void> {
    const CALENDAR_URL = process.env.CALENDAR_URL;
    if (!CALENDAR_URL) {
        console.error("Missing CALENDAR_URL in .env file");
        process.exit(1);
    }

    const OUTPUT_FILE = path.join("Data", "festivals.json");

    try {
        const response = await fetch(CALENDAR_URL, {
            signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        const text = await response.text();
        const allEvents = parseIcs(text);

        // Deduplicate (same name + date)
        const seen = new Set<string>();
        const unique: FestivalEvent[] = [];
        for (const e of allEvents) {
            const k = `${e.date}|${e.festival_name}`;
            if (!seen.has(k)) {
                seen.add(k);
                unique.push(e);
            }
        }

        const sorted = unique.sort(
            (a, b) => parseDate(a.date) - parseDate(b.date)
        );

        fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });
        fs.writeFileSync(OUTPUT_FILE, JSON.stringify(sorted, null, 4), {
            encoding: "utf-8",
        });

        console.log(`Wrote ${sorted.length} events to ${OUTPUT_FILE} (year ${CURRENT_YEAR})`);
    } catch (e) {
        console.error("Failed to fetch or write calendar:", e);
    }
}

if (require.main === module) {
    main_();
}

export { main_ };