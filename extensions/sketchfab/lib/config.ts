import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 1_800_000;

export interface DownloadConfig {
  cliPath: string;
  downloadsDir: string;
  timeoutMs: number;
}

function expandPath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return resolve(value);
}

// Read download CLI settings lazily so environment updates take effect without restart.
export function downloadConfig(): DownloadConfig {
  const rawCli = process.env.SKETCHFAB_CLI_PATH?.trim();
  if (!rawCli) {
    throw new Error(
      "SKETCHFAB_CLI_PATH is not set. Point it to your sketchfab-cli docker-download.sh script " +
        "(e.g. SKETCHFAB_CLI_PATH=/path/to/sketchfab-cli/docker-download.sh). " +
        "Search and preview work without it.",
    );
  }
  const cliPath = expandPath(rawCli);
  const rawDownloads = process.env.SKETCHFAB_DOWNLOADS_DIR?.trim();
  const downloadsDir = rawDownloads ? expandPath(rawDownloads) : join(dirname(cliPath), "downloads");

  const rawTimeout = process.env.SKETCHFAB_DOWNLOAD_TIMEOUT_MS?.trim();
  let timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS;
  if (rawTimeout) {
    const parsed = Number(rawTimeout);
    if (!/^\d+$/.test(rawTimeout) || !Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error("SKETCHFAB_DOWNLOAD_TIMEOUT_MS must be a positive integer (milliseconds).");
    }
    timeoutMs = parsed;
  }

  return { cliPath, downloadsDir, timeoutMs };
}
