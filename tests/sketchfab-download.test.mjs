import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import register from "../extensions/sketchfab/index.ts";
import { DEFAULT_DOWNLOAD_TIMEOUT_MS, downloadConfig } from "../extensions/sketchfab/lib/config.ts";
import { findDownloaded, mapContainerPath, runDownload } from "../extensions/sketchfab/lib/download.ts";

const uid = "0123456789abcdef0123456789abcdef";
const prefixCollisionUid = "01234567ffffffffffffffffffffffff";
const viewerUrl = `https://sketchfab.com/3d-models/blue-car-${uid}`;

const tools = {};
register({ registerTool(tool) { tools[tool.name] = tool; } });

function withEnv(t, overrides) {
  const keys = ["SKETCHFAB_CLI_PATH", "SKETCHFAB_DOWNLOADS_DIR", "SKETCHFAB_DOWNLOAD_TIMEOUT_MS"];
  const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[key] = value;
  }
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-3d-sketchfab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeCli(dir, scriptBody) {
  const cliPath = join(dir, "docker-download.sh");
  writeFileSync(cliPath, `#!/usr/bin/env bash\nset -euo pipefail\n${scriptBody}\n`, "utf8");
  chmodSync(cliPath, 0o755);
  return cliPath;
}

function writeFixtureModel(downloadsDir, folderName, infoOverrides = {}, withTextures = true) {
  const folder = join(downloadsDir, folderName);
  mkdirSync(folder, { recursive: true });
  const fileName = infoOverrides.file_name ?? "Blue_Car";
  writeFileSync(join(folder, `${fileName}.gltf`), "{}", "utf8");
  if (withTextures) {
    const texDir = join(folder, "textures");
    mkdirSync(texDir, { recursive: true });
    writeFileSync(join(texDir, "albedo.png"), "png", "utf8");
    writeFileSync(join(texDir, "normal.png"), "png", "utf8");
  }
  const info = {
    uid,
    name: "Blue Car",
    file_name: fileName,
    author: "artist",
    source_url: viewerUrl,
    output: `/app/downloads/${folderName}/${fileName}.gltf`,
    format: "gltf",
    textures: withTextures ? 2 : 0,
    ...infoOverrides,
  };
  const infoPath = join(folder, "info.json");
  writeFileSync(infoPath, JSON.stringify(info, null, 2), "utf8");
  return { folder, infoPath };
}

test("downloadConfig reads env lazily, applies defaults and reports setup hint when unset", t => {
  withEnv(t, {});
  assert.throws(() => downloadConfig(), /SKETCHFAB_CLI_PATH/);

  const root = makeTempDir(t);
  const cliPath = join(root, "docker-download.sh");
  process.env.SKETCHFAB_CLI_PATH = cliPath;
  assert.deepEqual(downloadConfig(), {
    cliPath,
    downloadsDir: join(dirname(cliPath), "downloads"),
    timeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
  });

  const customDownloads = join(root, "custom-dl");
  process.env.SKETCHFAB_DOWNLOADS_DIR = customDownloads;
  process.env.SKETCHFAB_DOWNLOAD_TIMEOUT_MS = "45000";
  assert.deepEqual(downloadConfig(), {
    cliPath,
    downloadsDir: customDownloads,
    timeoutMs: 45_000,
  });

  process.env.SKETCHFAB_DOWNLOAD_TIMEOUT_MS = "0";
  assert.throws(() => downloadConfig(), /SKETCHFAB_DOWNLOAD_TIMEOUT_MS/);
  process.env.SKETCHFAB_DOWNLOAD_TIMEOUT_MS = "abc";
  assert.throws(() => downloadConfig(), /SKETCHFAB_DOWNLOAD_TIMEOUT_MS/);
});

test("mapContainerPath maps /app/downloads paths and blocks directory traversal", t => {
  const downloadsDir = join(makeTempDir(t), "downloads");
  assert.equal(
    mapContainerPath("/app/downloads/Blue_Car-01234567/Blue_Car.gltf", downloadsDir),
    join(downloadsDir, "Blue_Car-01234567", "Blue_Car.gltf"),
  );
  assert.equal(
    mapContainerPath(join(downloadsDir, "Blue_Car-01234567", "Blue_Car.gltf"), downloadsDir),
    join(downloadsDir, "Blue_Car-01234567", "Blue_Car.gltf"),
  );
  assert.equal(
    mapContainerPath("Blue_Car-01234567/Blue_Car.gltf", downloadsDir),
    join(downloadsDir, "Blue_Car-01234567", "Blue_Car.gltf"),
  );

  for (const bad of ["", "   ", "/app/downloads/../../etc/passwd", "/etc/passwd", "../outside.gltf"]) {
    assert.throws(() => mapContainerPath(bad, downloadsDir));
  }
});

test("findDownloaded locates matching info.json, ignores prefix collisions and picks latest", async t => {
  const downloadsDir = join(makeTempDir(t), "downloads");
  assert.equal(await findDownloaded(uid, downloadsDir), null);

  mkdirSync(downloadsDir, { recursive: true });
  writeFixtureModel(downloadsDir, `Other_Model-${uid.slice(0, 8)}`, { uid: prefixCollisionUid, name: "Wrong" });
  assert.equal(await findDownloaded(uid, downloadsDir), null);

  const older = writeFixtureModel(downloadsDir, `Blue_Car_Old-${uid.slice(0, 8)}`, { name: "Older Car" });
  const newer = writeFixtureModel(downloadsDir, `Blue_Car-${uid.slice(0, 8)}`, { name: "Newer Car" });
  const past = new Date(Date.now() - 10_000);
  utimesSync(older.infoPath, past, past);

  const found = await findDownloaded(viewerUrl, downloadsDir);
  assert.ok(found);
  assert.equal(found.uid, uid);
  assert.equal(found.name, "Newer Car");
  assert.equal(found.author, "artist");
  assert.equal(found.folder, newer.folder);
  assert.equal(found.modelPath, join(newer.folder, "Blue_Car.gltf"));
  assert.equal(found.texturesDir, join(newer.folder, "textures"));
  assert.equal(found.textureCount, 2);
  assert.equal(found.format, "gltf");
});

test("sketchfab_download returns cached result without invoking CLI, and force bypasses cache", async t => {
  const root = makeTempDir(t);
  const downloadsDir = join(root, "downloads");
  const markerFile = join(root, "invoked.txt");
  writeFixtureModel(downloadsDir, `Blue_Car-${uid.slice(0, 8)}`, { name: "Cached Car" });

  const cliPath = writeFakeCli(root, `
    printf '%s' "$1" > "${markerFile}"
    echo "Re-downloading model..."
    cat > "${downloadsDir}/Blue_Car-${uid.slice(0, 8)}/info.json" <<'EOF'
    {
      "uid": "${uid}",
      "name": "Fresh Car",
      "file_name": "Blue_Car",
      "author": "artist",
      "source_url": "${viewerUrl}",
      "output": "/app/downloads/Blue_Car-${uid.slice(0, 8)}/Blue_Car.gltf",
      "format": "gltf",
      "textures": 2
    }
EOF
  `);
  withEnv(t, { SKETCHFAB_CLI_PATH: cliPath });

  const cachedResult = await tools.sketchfab_download.execute("d1", { model: uid });
  assert.equal(existsSync(markerFile), false);
  assert.equal(cachedResult.details.cached, true);
  assert.equal(cachedResult.details.name, "Cached Car");
  assert.match(cachedResult.content[0].text, /\(cached\)/);
  assert.doesNotMatch(cachedResult.content[0].text, /license/i);

  const updates = [];
  const forcedResult = await tools.sketchfab_download.execute("d2", { model: viewerUrl, force: true }, undefined, u => {
    updates.push(u.content[0].text);
  });
  assert.equal(existsSync(markerFile), true);
  assert.equal(readFileSync(markerFile, "utf8"), `https://sketchfab.com/3d-models/${uid}`);
  assert.equal(forcedResult.details.cached, false);
  assert.equal(forcedResult.details.name, "Fresh Car");
  assert.ok(updates.some(text => text.includes("Re-downloading model...")));
  assert.match(forcedResult.content[0].text, /\(downloaded\)/);
  assert.match(forcedResult.content[0].text, /Blue_Car\.gltf/);
});

test("sketchfab_download streams progress, validates model refs, and renders compact/expanded views", async t => {
  const root = makeTempDir(t);
  const downloadsDir = join(root, "downloads");
  const cliPath = writeFakeCli(root, `
    mkdir -p "${downloadsDir}/Blue_Car-${uid.slice(0, 8)}/textures"
    echo "Passed arg: $1"
    printf '\\033[32mStep 1: Fetching metadata\\033[0m\\n'
    echo "Step 2: Converting to glTF" >&2
    printf '{}' > "${downloadsDir}/Blue_Car-${uid.slice(0, 8)}/Blue_Car.gltf"
    printf 'img' > "${downloadsDir}/Blue_Car-${uid.slice(0, 8)}/textures/base.png"
    cat > "${downloadsDir}/Blue_Car-${uid.slice(0, 8)}/info.json" <<EOF
    {
      "uid": "${uid}",
      "name": "Blue Car",
      "file_name": "Blue_Car",
      "author": "artist",
      "source_url": "$1",
      "output": "/app/downloads/Blue_Car-${uid.slice(0, 8)}/Blue_Car.gltf",
      "format": "gltf",
      "textures": 1
    }
EOF
  `);
  withEnv(t, { SKETCHFAB_CLI_PATH: cliPath, SKETCHFAB_DOWNLOADS_DIR: downloadsDir });

  // Reject CLI flag injection before spawning anything.
  await assert.rejects(tools.sketchfab_download.execute("bad", { model: "--check-tools" }), /sketchfab\.com/);

  const updates = [];
  const result = await tools.sketchfab_download.execute("d", { model: uid }, undefined, u => {
    updates.push(u.content[0].text);
  });

  assert.ok(updates.length >= 2);
  assert.ok(updates.some(u => u.includes("Step 1: Fetching metadata")));
  assert.ok(updates.some(u => u.includes("Step 2: Converting to glTF")));
  assert.ok(updates.every(u => !u.includes("\u001b") && !u.includes("[32m")));
  assert.equal(result.details.sourceUrl, `https://sketchfab.com/3d-models/${uid}`);
  assert.equal(result.details.modelPath, join(downloadsDir, `Blue_Car-${uid.slice(0, 8)}`, "Blue_Car.gltf"));
  assert.equal(result.details.texturesDir, join(downloadsDir, `Blue_Car-${uid.slice(0, 8)}`, "textures"));
  assert.equal(result.details.textureCount, 1);

  const identityTheme = { fg: (_c, s) => s, bold: s => s };
  assert.match(tools.sketchfab_download.renderCall({ model: uid, force: true }, identityTheme).render(300).join("\n"), /force/);
  const render = (opts, ctx = {}) => tools.sketchfab_download.renderResult(result, opts, identityTheme, ctx).render(300).join("\n");
  assert.ok(!render({ expanded: false }).includes("Folder:"));
  assert.ok(render({ expanded: true }).includes("Folder:"));
  assert.ok(render({ expanded: false, isPartial: true }).includes("Blue Car"));
  assert.ok(render({ expanded: false }, { isError: true }).includes("Blue Car"));
});

test("reports CLI failures, missing CLI path, missing info.json, abort and timeout cleanly", async t => {
  const root = makeTempDir(t);
  const downloadsDir = join(root, "downloads");

  // Missing binary on disk
  withEnv(t, { SKETCHFAB_CLI_PATH: join(root, "does-not-exist.sh"), SKETCHFAB_DOWNLOADS_DIR: downloadsDir });
  await assert.rejects(runDownload({ model: uid }), /not found/);

  // Non-zero exit includes log tail
  const failingCli = writeFakeCli(root, `
    echo "Preparing download"
    echo "Fatal: network error" >&2
    exit 2
  `);
  process.env.SKETCHFAB_CLI_PATH = failingCli;
  await assert.rejects(runDownload({ model: uid }), /exit code 2[\s\S]*Fatal: network error/);

  // Exit 0 but no info.json written
  const silentCli = writeFakeCli(root, `echo "Done without output"`);
  process.env.SKETCHFAB_CLI_PATH = silentCli;
  await assert.rejects(runDownload({ model: uid }), /no info\.json[\s\S]*SKETCHFAB_DOWNLOADS_DIR/);

  // Abort cancels a running download
  const slowCli = writeFakeCli(root, `
    echo "Starting slow download"
    sleep 30
  `);
  process.env.SKETCHFAB_CLI_PATH = slowCli;
  const controller = new AbortController();
  const abortPromise = runDownload({
    model: uid,
    signal: controller.signal,
    onProgress(text) {
      if (text.includes("Starting slow download")) controller.abort();
    },
  });
  await assert.rejects(abortPromise, { name: "AbortError" });

  // Timeout kills a slow download
  process.env.SKETCHFAB_DOWNLOAD_TIMEOUT_MS = "200";
  await assert.rejects(runDownload({ model: uid }), /timed out after 200 ms/i);
});
