import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "./api.ts";
import { type DownloadConfig, downloadConfig } from "./config.ts";
import { plain } from "./format.ts";

const CONTAINER_DOWNLOADS_DIR = "/app/downloads";
const MAX_CAPTURED_BYTES = 256 * 1024;
const PROGRESS_LINES = 6;
const KILL_GRACE_MS = 1_500;
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

export interface DownloadedModel {
  uid: string;
  name: string;
  author: string;
  sourceUrl: string;
  folder: string;
  modelPath: string;
  format: string;
  texturesDir: string | null;
  textureCount: number;
  cached: boolean;
  note?: string;
}

export interface DownloadOptions {
  model: string;
  force?: boolean;
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
}

interface InfoJson {
  uid?: unknown;
  name?: unknown;
  file_name?: unknown;
  author?: unknown;
  source_url?: unknown;
  output?: unknown;
  format?: unknown;
  textures?: unknown;
  note?: unknown;
}

function assertWithin(baseDir: string, targetPath: string): string {
  const root = resolve(baseDir);
  const resolved = resolve(targetPath);
  const rel = relative(root, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Downloaded output path escapes downloads directory: ${targetPath}`);
  }
  return resolved;
}

export function mapContainerPath(outputPath: string, downloadsDir: string): string {
  const root = resolve(downloadsDir);
  const normalized = outputPath.trim();
  if (!normalized) throw new Error("Empty output path in info.json.");
  if (normalized === CONTAINER_DOWNLOADS_DIR || normalized.startsWith(`${CONTAINER_DOWNLOADS_DIR}/`)) {
    const sub = normalized.slice(CONTAINER_DOWNLOADS_DIR.length).replace(/^\/+/, "");
    return assertWithin(root, join(root, sub));
  }
  if (isAbsolute(normalized)) {
    return assertWithin(root, normalized);
  }
  return assertWithin(root, join(root, normalized));
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function modelUrl(uid: string): string {
  return `https://sketchfab.com/3d-models/${uid}`;
}

async function readCandidate(folder: string, uid: string, downloadsDir: string): Promise<{ model: DownloadedModel; mtimeMs: number } | null> {
  const infoPath = join(folder, "info.json");
  let infoStat;
  let info: InfoJson;
  try {
    let raw: string;
    [infoStat, raw] = await Promise.all([stat(infoPath), readFile(infoPath, "utf8")]);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    info = parsed as InfoJson;
  } catch {
    return null;
  }

  if (typeof info.uid !== "string" || info.uid.toLowerCase() !== uid) return null;

  const output = nonBlank(info.output);
  let modelPath: string;
  if (output) {
    modelPath = mapContainerPath(output, downloadsDir);
  } else {
    const entries = await readdir(folder);
    const fallback = entries.find(name => /\.(?:gltf|glb)$/i.test(name));
    if (!fallback) return null;
    modelPath = join(folder, fallback);
  }

  const candidateTexturesDir = join(folder, "textures");
  let texturesDir: string | null = null;
  let textureEntries = 0;
  try {
    const texStat = await stat(candidateTexturesDir);
    if (texStat.isDirectory()) {
      texturesDir = candidateTexturesDir;
      textureEntries = (await readdir(candidateTexturesDir)).length;
    }
  } catch {
    // Textures directory is optional.
  }

  const textureCount = typeof info.textures === "number" && Number.isInteger(info.textures) && info.textures >= 0
    ? info.textures
    : textureEntries;
  const format = nonBlank(info.format)?.trim() || modelPath.split(".").pop()?.toLowerCase() || "unknown";

  return {
    mtimeMs: infoStat.mtimeMs,
    model: {
      uid,
      name: nonBlank(info.name) ?? nonBlank(info.file_name) ?? uid,
      author: nonBlank(info.author) ?? "unknown",
      sourceUrl: nonBlank(info.source_url) ?? modelUrl(uid),
      folder,
      modelPath,
      format,
      texturesDir,
      textureCount,
      cached: false,
      note: nonBlank(info.note),
    },
  };
}

export async function findDownloaded(modelRef: string, downloadsDir: string): Promise<DownloadedModel | null> {
  const uid = parseModelRef(modelRef);
  const root = resolve(downloadsDir);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }

  const suffix = `-${uid.slice(0, 8)}`;
  const preferred: string[] = [];
  const other: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const group = entry.name.toLowerCase().endsWith(suffix) ? preferred : other;
    group.push(join(root, entry.name));
  }

  for (const group of [preferred, other]) {
    const matches = (await Promise.all(
      group.map(folder => readCandidate(folder, uid, root)),
    )).filter((item): item is NonNullable<typeof item> => item !== null);
    if (matches.length > 0) {
      matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return matches[0].model;
    }
  }
  return null;
}

function cleanLine(value: string): string {
  return plain(value.replace(ANSI, ""));
}

function cleanLogLines(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n").map(cleanLine).filter(Boolean);
  return truncateTail(lines.join("\n"), { maxLines: 40, maxBytes: 8_000 }).content;
}

function createCliLog(uid: string, options: Pick<DownloadOptions, "onProgress">) {
  const header = `Downloading ${uid} via Sketchfab CLI (first run may build the Docker image)...`;
  options.onProgress?.(header);

  const chunks: string[] = [];
  let capturedBytes = 0;
  const recentLines: string[] = [];
  let lineCarry = "";

  const pushText = (text: string) => {
    if (!text) return;
    chunks.push(text);
    capturedBytes += Buffer.byteLength(text);
    while (capturedBytes > MAX_CAPTURED_BYTES && chunks.length > 1) {
      const removed = chunks.shift()!;
      capturedBytes -= Buffer.byteLength(removed);
    }

    const combined = lineCarry + text;
    const parts = combined.split(/[\r\n]+/);
    lineCarry = parts.pop() ?? "";
    let changed = false;
    for (const part of parts) {
      const cleaned = cleanLine(part);
      if (!cleaned) continue;
      recentLines.push(cleaned);
      if (recentLines.length > PROGRESS_LINES) recentLines.shift();
      changed = true;
    }
    if (changed) {
      options.onProgress?.([header, ...recentLines].join("\n"));
    }
  };

  return { pushText, tail: () => cleanLogLines(chunks.join("")) };
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("Sketchfab download aborted.");
  err.name = "AbortError";
  return err;
}

export async function runDownload(options: DownloadOptions): Promise<DownloadedModel> {
  const uid = parseModelRef(options.model);
  if (options.signal?.aborted) throw abortError(options.signal);

  const config = downloadConfig();
  if (!options.force) {
    const cached = await findDownloaded(uid, config.downloadsDir);
    if (cached) return { ...cached, cached: true };
  }
  if (options.signal?.aborted) throw abortError(options.signal);

  const output = await runCli(uid, config, options);
  const downloaded = await findDownloaded(uid, config.downloadsDir);
  if (!downloaded) {
    throw new Error(
      `Sketchfab CLI exited 0, but no info.json for ${uid} was found in ${config.downloadsDir} ` +
        `(check SKETCHFAB_DOWNLOADS_DIR).` +
        (output ? `\n${output}` : ""),
    );
  }
  return downloaded;
}

function runCli(uid: string, config: DownloadConfig, options: Pick<DownloadOptions, "signal" | "onProgress">): Promise<string> {
  const log = createCliLog(uid, options);

  return new Promise<string>((resolveOutput, rejectOutput) => {
    const detached = process.platform !== "win32";
    const child = spawn(config.cliPath, [modelUrl(uid)], {
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    });

    const stdoutDecoder = new TextDecoder();
    const stderrDecoder = new TextDecoder();

    let settled = false;
    let aborted = false;
    let timedOut = false;
    let terminated = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      return true;
    };

    const terminate = () => {
      if (terminated) return;
      terminated = true;
      const pid = child.pid;
      const send = (sig: NodeJS.Signals) => {
        try {
          if (pid && detached) process.kill(-pid, sig);
          else child.kill(sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // Process already exited.
          }
        }
      };
      send("SIGTERM");
      killTimer = setTimeout(() => send("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, config.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (data: Buffer) => log.pushText(stdoutDecoder.decode(data, { stream: true })));
    child.stderr?.on("data", (data: Buffer) => log.pushText(stderrDecoder.decode(data, { stream: true })));

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (!finish()) return;
      if (error.code === "ENOENT") {
        rejectOutput(new Error(`SKETCHFAB_CLI_PATH not found: ${config.cliPath}`));
      } else if (error.code === "EACCES") {
        rejectOutput(new Error(`SKETCHFAB_CLI_PATH is not executable: ${config.cliPath} (try chmod +x).`));
      } else {
        rejectOutput(new Error(`Failed to start Sketchfab CLI (${config.cliPath}): ${error.message}`));
      }
    });

    child.on("close", (code, exitSignal) => {
      if (!finish()) return;
      log.pushText(stdoutDecoder.decode() + stderrDecoder.decode());
      const tail = log.tail();

      if (aborted) {
        rejectOutput(abortError(options.signal));
        return;
      }
      if (timedOut) {
        rejectOutput(
          new Error(
            `Sketchfab download timed out after ${config.timeoutMs} ms ` +
              `(set SKETCHFAB_DOWNLOAD_TIMEOUT_MS if building the Docker image for the first time).` +
              (tail ? `\n${tail}` : ""),
          ),
        );
        return;
      }
      if (code !== 0) {
        const reason = code !== null ? `exit code ${code}` : `signal ${exitSignal ?? "unknown"}`;
        rejectOutput(new Error(`Sketchfab CLI failed (${reason}).${tail ? `\n${tail}` : ""}`));
        return;
      }
      resolveOutput(tail);
    });
  });
}
