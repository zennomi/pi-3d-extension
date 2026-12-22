import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { discoverAndLoadExtensions, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import register from "../extensions/sketchfab/index.ts";
import {
  buildSearchParams, fetchThumbnail, getModel, parseModelRef, searchModels, SketchfabError,
} from "../extensions/sketchfab/lib/api.ts";

const uid = "0123456789abcdef0123456789abcdef";
const viewerUrl = `https://sketchfab.com/3d-models/a-blue-car-${uid}`;
const searchUrl = "https://sketchfab.com/search?features=downloadable&sort_by=-likeCount&type=models";
const images = [256, 1024, 720].map(width => ({ width, url: `https://media.sketchfab.com/${width}.jpeg` }));
const model = {
  uid, viewerUrl, name: "Blue Car", user: { username: "artist" },
  likeCount: 20, viewCount: 500, faceCount: 1500, vertexCount: 800,
  animationCount: 1, materialCount: 0, tags: [{ name: "car" }], description: "a".repeat(2000),
  thumbnails: { images },
};
const tools = {};
register({ registerTool(tool) { tools[tool.name] = tool; } });

function jpeg(bytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])) {
  return new Response(bytes, { headers: { "Content-Type": "image/jpeg" } });
}

test("Pi discovers the manifest's tools and skill without loading local agent settings", async () => {
  const { pi } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  const result = await discoverAndLoadExtensions(pi.extensions, process.cwd(), resolve("tests/empty-agent"));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.extensions.flatMap(e => [...e.tools.keys()]), ["sketchfab_search", "sketchfab_preview", "sketchfab_download"]);
  const { skills, diagnostics } = loadSkillsFromDir({ dir: resolve(pi.skills[0]), source: "test" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(s => s.name), ["sketchfab"]);
});

test("UIDs, viewer links and embed links resolve to the same UID", () => {
  for (const ref of [uid, ` ${uid.toUpperCase()} `, viewerUrl + "?x=1#top", `https://www.sketchfab.com/models/${uid}/embed`]) {
    assert.equal(parseModelRef(ref), uid);
  }
  for (const ref of [uid.slice(1), "--help", viewerUrl + "/junk", searchUrl + "&q=" + uid,
    `https://sketchfab.com.example/3d-models/${uid}`, `https://x@sketchfab.com/models/${uid}`]) {
    assert.throws(() => parseModelRef(ref));
  }
});

test("search defaults to all models, and search URLs map known filters with no tracking fields", () => {
  const params = buildSearchParams({ search_url: searchUrl + "&utm_source=example&token=ignored&licenses=cc0" });
  assert.deepEqual(Object.fromEntries(params), {
    type: "models", downloadable: "true", sort_by: "-likeCount", count: "12",
  });
  assert.deepEqual(Object.fromEntries(buildSearchParams({})), { type: "models", count: "12" });
});

test("explicit search filters override URL values, including false and zero", () => {
  const params = buildSearchParams({
    search_url: searchUrl + "&features=animated,staffpicked&tags=old&categories=cars-vehicles&q=old&cursor=1",
    query: "cars & trucks", sort_by: "relevance", downloadable: false, animated: false,
    min_face_count: 0, max_face_count: 5000, tags: ["car", "lowpoly"], cursor: "a+b=", count: 24,
  });
  assert.deepEqual(Object.fromEntries(new URLSearchParams(params.toString())), {
    type: "models", q: "cars & trucks", downloadable: "false", animated: "false", staffpicked: "true",
    tags: "car,lowpoly", categories: "cars-vehicles", min_face_count: "0", max_face_count: "5000",
    cursor: "a+b=", count: "24",
  });
});

test("rejects foreign links, invalid filters and out-of-range URL values before fetching", () => {
  for (const search_url of [viewerUrl, "https://example.org/search", "https://sketchfab.com/search?type=users",
    searchUrl + "&count=25", searchUrl + "&max_face_count=-3", "https://sketchfab.com/search?sort_by=unknown"]) {
    assert.throws(() => buildSearchParams({ search_url }));
  }
  assert.throws(() => buildSearchParams({ min_face_count: 20, max_face_count: 10 }), /min_face_count/);
  assert.throws(() => buildSearchParams({ count: 0 }), /count/);
});

test("search emits numbered text, compact details and the next cursor, never a thumbnail", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    results: [model, { ...model, name: "Car\n\u001b[0mTwo" }],
    next: "https://api.sketchfab.com/v3/search?cursor=offset%2B2",
  }));
  const result = await tools.sketchfab_search.execute("s", { search_url: searchUrl });
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(fetch.mock.calls[0].arguments[0], /^https:\/\/api\.sketchfab\.com\/v3\/search\?/);
  assert.deepEqual(result.content.map(c => c.type), ["text"]);
  const text = result.content[0].text;
  assert.match(text, /1\. Blue Car by @artist/);
  assert.match(text, /2\. Car/);
  assert.doesNotMatch(text, /\u001b/);
  assert.match(text, /Next cursor: offset\+2/);
  assert.equal(result.details.results[0].uid, uid);
  assert.equal(result.details.results[0].thumbnails, undefined);
  assert.equal(result.details.results[0].description, undefined);
  const render = expanded => tools.sketchfab_search.renderResult(result, { expanded }, {}, {}).render(300).join("\n");
  assert.ok(!render(false).includes(viewerUrl));
  assert.ok(render(true).includes(viewerUrl));
});

test("empty pages, server cursors and API errors are distinguishable", async t => {
  const responses = [
    Response.json({ results: [] }), Response.json({ results: [model], cursors: { next: "12" } }),
    new Response(null, { status: 429, headers: { "retry-after": "30" } }),
    new Response(null, { status: 404 }),
    Response.json({ ...model, uid: "f".repeat(32) }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  assert.match((await tools.sketchfab_search.execute("s", {})).content[0].text, /No matching/);
  assert.equal((await searchModels({})).nextCursor, "12");
  await assert.rejects(searchModels({}), e => e instanceof SketchfabError && e.status === 429 && /Retry-After: 30/.test(e.message));
  await assert.rejects(getModel(uid), /404/);
  await assert.rejects(getModel(uid), /different model UID/);
});

test("preview returns one inline JPEG and makes anonymous requests", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (...args) => {
    const request = new Request(...args);
    requests.push(request);
    return request.url.includes("/v3/") ? Response.json(model) : jpeg();
  });
  const result = await tools.sketchfab_preview.execute("p", { model: viewerUrl });
  assert.deepEqual(requests.map(request => request.url), [
    `https://api.sketchfab.com/v3/models/${uid}`, "https://media.sketchfab.com/720.jpeg",
  ]);
  for (const request of requests) assert.deepEqual([...request.headers], []);
  assert.equal(requests[1].redirect, "error");
  assert.match(result.content[0].text, /0 materials/);
  assert.match(result.content[0].text, /Tags: car/);
  assert.equal(result.details.description.length, 1200);
  assert.deepEqual(result.content[1], { type: "image", mimeType: "image/jpeg", data: "/9j/2Q==" });
  const details = JSON.stringify(result.details);
  assert.ok(!details.includes("base64"));
  assert.ok(!details.includes(result.content[1].data));
});

test("selects the nearest safe width and enforces the byte limit even with no Content-Length", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => jpeg());
  const candidates = [...images, { width: 1024, url: "https://example.com/bad.jpg" }];
  await fetchThumbnail(candidates, "small");
  await fetchThumbnail(candidates, "large");
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), [images[0].url, images[1].url]);
  await assert.rejects(fetchThumbnail([candidates.at(-1)]), /No suitable/);
  fetch.mock.mockImplementation(async () => jpeg(new Uint8Array(1.5 * 1024 * 1024 + 1)));
  await assert.rejects(fetchThumbnail(images), /exceeds/);
  fetch.mock.mockImplementation(async () => jpeg(new Uint8Array(2)));
  await assert.rejects(fetchThumbnail(images), /Invalid JPEG/);
});

test("unavailable image preserves metadata, but user cancellation is not swallowed", async t => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async url => url.includes("/v3/") ? Response.json(model) : new Response("not an image"));
  const result = await tools.sketchfab_preview.execute("p", { model: uid });
  assert.equal(result.content.length, 1);
  assert.match(result.content[0].text, /Blue Car.*Thumbnail unavailable/s);
  fetch.mock.mockImplementation(async (url, options) => {
    if (url.includes("/v3/")) return Response.json(model);
    controller.abort();
    options.signal.throwIfAborted();
  });
  await assert.rejects(tools.sketchfab_preview.execute("p", { model: uid }, controller.signal), { name: "AbortError" });
});
