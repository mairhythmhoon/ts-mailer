// Developed By github.com/@mairhythmhoon
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import * as os from "os";
import { ZipArchive } from "@archiver/archiver";
import {
  info,
  error,
  loadTemplate,
  EMAIL_SHEET_DATA,
  recordWorkerRun,
  WORKER_RUN_SHEET_DATA,
  recordsOfEmailSended,
} from "./service";
import { appendToSheet, sendMail } from "./Module";

export const BASE_DIR = path.dirname(path.resolve(__dirname));

const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

let TEMPLATE_LOG: string | null = null;

function success(msg: string): void {
  console.log(`${GREEN}${msg}${RESET}`);
}

function initLogTemplate(): void {
  TEMPLATE_LOG = loadTemplate("log_template.html"); // INFERRED filename — VERIFY
  if (!TEMPLATE_LOG) {
    error("\n>> Log report HTML template is not loaded.");
  }
}

const LOG_FOLDER = path.join(BASE_DIR, "Logs");

function monthName(d: Date): string {
  return d.toLocaleString("en-US", { month: "long" });
}

function previousMonthName(d: Date = new Date()): string {
  const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return prev.toLocaleString("en-US", { month: "long" });
}

function zipFilePath(month: string): string {
  return path.join(os.tmpdir(), `Log_Report-${month}.zip`);
}

// ---------------------------------------------------------------------------
// Month detection from log file CONTENT (last N lines per file, majority vote)
// ---------------------------------------------------------------------------

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Read last N lines of a file without loading the whole file. */
async function readLastLines(filePath: string, n = 20): Promise<string[]> {
  const stat = await fsp.stat(filePath);
  if (stat.size === 0) return [];

  const maxBytes = 64 * 1024; // 64KB tail — usually enough for 20 lines
  const start = Math.max(0, stat.size - maxBytes);

  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(stat.size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/).filter(Boolean);
    return lines.slice(-n);
  } finally {
    await fh.close();
  }
}

/** Extract month name (and optional year) from a single log line. */
function extractMonthFromLine(
  line: string
): { month: string; year?: number } | null {
  // 1) ISO date: 2026-11-15
  const isoMatch = line.match(/\b(20\d{2})[-/](\d{2})[-/](\d{2})\b/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    if (m >= 1 && m <= 12) return { month: MONTHS[m - 1], year: y };
  }

  // 2) DMY: 15/11/2026 or 15-11-2026
  const dmyMatch = line.match(/\b(\d{2})[-/](\d{2})[-/](20\d{2})\b/);
  if (dmyMatch) {
    const m = Number(dmyMatch[2]);
    const y = Number(dmyMatch[3]);
    if (m >= 1 && m <= 12) return { month: MONTHS[m - 1], year: y };
  }

  // 3) Month name (full or 3-letter abbrev)
  const nameMatch = line.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b/i
  );
  if (nameMatch) {
    const raw = nameMatch[1].toLowerCase();
    const idx = MONTHS.findIndex((mn) =>
      mn.toLowerCase().startsWith(raw.slice(0, 3))
    );
    if (idx >= 0) return { month: MONTHS[idx] };
  }

  return null;
}

/**
 * Scan every *.log file under logFolder, read last `tailLines` lines of each,
 * and return the most-voted month name (majority vote). Returns null if none.
 */
export async function detectLogMonth(
  logFolder: string,
  tailLines = 20
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await fsp.readdir(logFolder, { recursive: true } as any);
  } catch {
    return null;
  }

  const counts = new Map<string, number>();

  for (const rel of entries) {
    const full = path.join(logFolder, String(rel));
    const st = await fsp.stat(full).catch(() => null);
    if (!st || !st.isFile() || !full.toLowerCase().endsWith(".log")) continue;
    if (st.size === 0) continue;

    let lines: string[];
    try {
      lines = await readLastLines(full, tailLines);
    } catch {
      continue;
    }

    for (const line of lines) {
      const hit = extractMonthFromLine(line);
      if (hit) counts.set(hit.month, (counts.get(hit.month) ?? 0) + 1);
    }
  }

  if (counts.size === 0) return null;

  // Most votes wins
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

async function zipLogs(month: string): Promise<string> {
  const zipPath = zipFilePath(month);

  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = new ZipArchive({ zlib: { level: 9 } });

    output.on("close", () => resolve());
    archive.on("error", (err: Error) => reject(err));

    archive.pipe(output);

    // Include ONLY *.log files, recursively, preserving relative paths.
    archive.directory(LOG_FOLDER, false, (entry) => {
      return entry.name && entry.name.toLowerCase().endsWith(".log")
        ? entry
        : false;
    });

    archive.finalize();
  });

  info(`Logs zipped at: ${zipPath}`);
  return zipPath;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

interface SendMailWithAttachmentArgs {
  to: string;
  subject: string;
  message: string;
  emailType: "html";
  replyTo?: string;
  attachments?: {
    filename: string;
    content: Buffer;
    contentType: string;
  }[];
}

interface SendMailResult {
  id?: string | null;
  threadId?: string | null;
  labelIds?: string[];
}

async function sendLogReportEmail(html: string, month: string): Promise<boolean> {
  const zipPath = zipFilePath(month);
  const subject = `Monthly Log Files Report From System - ${month}`;

  try {
    const zipBuffer = await fsp.readFile(zipPath);

    const receiver = process.env.RESPONS_MAILE;
    if (!receiver) {
      throw new Error(
        "RESPONS_MAILE environment variable is not set — cannot determine report recipient"
      );
    }

    const result = await (sendMail as unknown as (
      args: SendMailWithAttachmentArgs
    ) => Promise<SendMailResult>)({
      to: `Admin <${receiver}>`,
      subject,
      message: html,
      emailType: "html",
      attachments: [
        {
          filename: `Log_Report-${month}.zip`,
          content: zipBuffer,
          contentType: "application/zip",
        },
      ],
    });

    recordsOfEmailSended(receiver, subject, result.id ?? "");
    info(`\n>> Email sent to ${receiver} | Subject: ${subject}\n`);
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    error(`ERROR while sending log report email: ${msg}`);
    return false;
  }
}

async function cleanup(month: string): Promise<void> {
  const zipPath = zipFilePath(month);
  try {
    await fsp.unlink(zipPath);
    info("Temporary zip file deleted.");
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      error(`Failed to delete temporary zip file: ${e}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function runEntrypoint(): Promise<void> {
  console.log("");
  info("███████╗███╗   ███╗ █████╗ ██╗██╗         ███████╗███╗   ██╗ ██████╗ ██╗███╗   ██╗███████╗");
  info("██╔════╝████╗ ████║██╔══██╗██║██║         ██╔════╝████╗  ██║██╔════╝ ██║████╗  ██║██╔════╝");
  info("█████╗  ██╔████╔██║███████║██║██║         █████╗  ██╔██╗ ██║██║  ███╗██║██╔██╗ ██║█████╗  ");
  info("██╔══╝  ██║╚██╔╝██║██╔══██║██║██║         ██╔══╝  ██║╚██╗██║██║   ██║██║██║╚██╗██║██╔══╝  ");
  info("███████╗██║ ╚═╝ ██║██║  ██║██║███████╗    ███████╗██║ ╚████║╚██████╔╝██║██║ ╚████║███████╗");
  info("╚══════╝╚═╝     ╚═╝╚═╝  ╚═╝╚═╝╚══════╝    ╚══════╝╚═╝  ╚═══╝ ╚═════╝ ╚═╝╚═╝  ╚═══╝╚══════╝");
  console.log("");

  initLogTemplate();

  // === Detect month from actual log content (last 20 lines per file) ===
  const detected = await detectLogMonth(LOG_FOLDER, 20);
  const month = detected ?? previousMonthName(new Date());

  if (detected) {
    info(`Detected log month from file contents: ${detected}`);
  } else {
    info(`No month found in log contents — falling back to previous month: ${month}`);
  }

  try {
    await zipLogs(month);

    if (TEMPLATE_LOG) {
      if (!TEMPLATE_LOG.includes("{month}")) {
        throw new Error("Missing placeholder in log HTML template");
      }
      const html = TEMPLATE_LOG.replaceAll("{month}", month);
      await sendLogReportEmail(html, month);
    }
  } catch (e) {
    error(`ERROR in main execution: ${e}`);
    process.exitCode = 1;
  } finally {
    await cleanup(month);

    try {
      recordWorkerRun("WORKER 3");
      await appendToSheet("Sheet-02", WORKER_RUN_SHEET_DATA);
    } catch (e) {
      error(`\n>> Module Level Error in 'Google_Sheet.ts'...${e}`);
    }
    try {
      await appendToSheet("Sheet-03", EMAIL_SHEET_DATA);
    } catch (e) {
      error(`\n>> Module Level Error in 'Google_Sheet.ts'...${e}`);
    }
    info("███████╗███╗   ██╗██████╗      ██████╗ ███████╗    ██████╗ ██████╗  ██████╗  ██████╗ ██████╗  █████╗ ███╗   ███╗");
    info("██╔════╝████╗  ██║██╔══██╗    ██╔═══██╗██╔════╝    ██╔══██╗██╔══██╗██╔═══██╗██╔════╝ ██╔══██╗██╔══██╗████╗ ████║");
    info("█████╗  ██╔██╗ ██║██║  ██║    ██║   ██║█████╗      ██████╔╝██████╔╝██║   ██║██║  ███╗██████╔╝███████║██╔████╔██║");
    info("██╔══╝  ██║╚██╗██║██║  ██║    ██║   ██║██╔══╝      ██╔═══╝ ██╔══██╗██║   ██║██║   ██║██╔══██╗██╔══██║██║╚██╔╝██║");
    info("███████╗██║ ╚████║██████╔╝    ╚██████╔╝██║         ██║     ██║  ██║╚██████╔╝╚██████╔╝██║  ██║██║  ██║██║ ╚═╝ ██║");
    info("╚══════╝╚═╝  ╚═══╝╚═════╝      ╚═════╝ ╚═╝         ╚═╝     ╚═╝  ╚═╝ ╚═════╝  ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝");
  }
}

if (require.main === module) {
  runEntrypoint();
}
export { runEntrypoint, zipLogs, cleanup, detectLogMonth };