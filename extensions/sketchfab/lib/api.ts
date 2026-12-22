const UID = /^[a-f0-9]{32}$/i;
const API = "https://api.sketchfab.com/v3";
export const sorts = ["relevance", "-likeCount", "-viewCount", "-publishedAt", "-processedAt"] as const;
export const pageSize = { minimum: 1, maximum: 24, default: 12 } as const;
export const thumbnailWidths = { small: 256, medium: 720, large: 1024 } as const;
export const defaultThumbnailSize = "medium";
const maxImageMiB = 1.5;
const maxImageBytes = maxImageMiB * 1024 * 1024;

export interface SearchOptions {
  query?: string;
  search_url?: string;
  downloadable?: boolean;
  sort_by?: typeof sorts[number];
  categories?: string;
  tags?: string[];
  animated?: boolean;
  staffpicked?: boolean;
  min_face_count?: number;
  max_face_count?: number;
  count?: number;
  cursor?: string;
}

interface Thumbnail {
  width: number;
  url: string;
  size?: number;
}

interface Model {
  uid: string;
  name: string;
  viewerUrl: string;
  user: { username: string; displayName?: string };
  likeCount: number;
  viewCount: number;
  faceCount: number;
  vertexCount: number;
  animationCount: number;
  downloadCount?: number;
  materialCount?: number;
  textureCount?: number;
  pbrType?: string;
  description?: string;
  tags?: { name: string }[];
  thumbnails?: { images: Thumbnail[] };
}

function sketchfabUrl(input: string): URL {
  const url = URL.parse(input);
  if (!url || !["https://sketchfab.com", "https://www.sketchfab.com"].includes(url.origin) ||
      url.username || url.password) {
    throw new Error("Expected an HTTPS URL on sketchfab.com.");
  }
  return url;
}

export function parseModelRef(input: string): string {
  const ref = input.trim();
  if (UID.test(ref)) return ref.toLowerCase();
  const { pathname } = sketchfabUrl(ref);
  const match = /^\/(?:3d-models\/(?:[^/]+-)?|models\/)([a-f0-9]{32})(?:\/embed)?\/?$/i.exec(pathname);
  if (!match) throw new Error("Expected a Sketchfab model URL or 32-character hex UID.");
  return match[1].toLowerCase();
}

// Translate only known filters. Never request a pasted URL or follow API-provided next links.
export function searchUrlToParams(input: string): URLSearchParams {
  const { pathname, searchParams: source } = sketchfabUrl(input);
  if (!/^\/search\/?$/.test(pathname) || (source.has("type") && source.get("type") !== "models")) {
    throw new Error("Expected a Sketchfab /search URL for models.");
  }
  const params = new URLSearchParams();
  for (const key of ["q", "sort_by", "min_face_count", "max_face_count", "cursor", "count"]) {
    const value = source.get(key);
    if (value) params.set(key, value);
  }
  for (const key of ["categories", "tags"]) {
    const value = source.getAll(key).join(",");
    if (value) params.set(key, value);
  }
  const features = source.getAll("features").flatMap(value => value.split(","));
  for (const key of ["animated", "downloadable", "staffpicked"]) {
    const value = source.get(key);
    if (value === "true" || value === "false") params.set(key, value);
    else if (features.includes(key)) params.set(key, "true");
  }
  return params;
}

export function buildSearchParams(options: SearchOptions): URLSearchParams {
  const params = options.search_url ? searchUrlToParams(options.search_url) : new URLSearchParams();
  params.set("type", "models");
  if (!params.has("count")) params.set("count", String(pageSize.default));
  const { search_url, query, tags, ...filters } = options;
  for (const [key, value] of Object.entries({ ...filters, q: query, tags: tags?.join(",") })) {
    if (value === undefined) continue;
    if (value === "") params.delete(key);
    else params.set(key, String(value));
  }
  const sort = params.get("sort_by");
  if (sort === "relevance") params.delete("sort_by");
  else if (sort && !sorts.some(s => s === sort)) throw new Error("Unsupported Sketchfab sort_by.");
  for (const key of ["count", "min_face_count", "max_face_count"]) {
    const raw = params.get(key);
    if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
      throw new Error(`${key} must be a non-negative integer.`);
    }
  }
  const count = Number(params.get("count"));
  if (count < pageSize.minimum || count > pageSize.maximum) {
    throw new Error(`count must be between ${pageSize.minimum} and ${pageSize.maximum}.`);
  }
  if (params.has("max_face_count") && Number(params.get("min_face_count")) > Number(params.get("max_face_count"))) {
    throw new Error("min_face_count cannot exceed max_face_count.");
  }
  return params;
}

export class SketchfabError extends Error {
  readonly status: number;

  constructor(response: Response) {
    const retry = response.headers.get("retry-after");
    const hint = response.status === 429 ? `Rate limited. Retry later${retry ? ` (Retry-After: ${retry})` : ""}.`
      : response.status === 404 ? "Model not found or not accessible."
      : response.statusText;
    super(`Sketchfab HTTP ${response.status}: ${hint}`);
    this.status = response.status;
  }
}

async function request(url: string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch(url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SketchfabError(response);
  }
  return response;
}

// Keep search history compact: exclude descriptions, full profiles and image galleries.
function summarize(model: Model) {
  if (!UID.test(model.uid) || !model.name || !model.viewerUrl) throw new Error("Invalid Sketchfab model data.");
  return {
    uid: model.uid, name: model.name, viewerUrl: model.viewerUrl,
    author: model.user?.username || model.user?.displayName || "unknown",
    likeCount: model.likeCount, viewCount: model.viewCount, faceCount: model.faceCount,
    vertexCount: model.vertexCount, animationCount: model.animationCount,
  };
}

export async function searchModels(options: SearchOptions, signal?: AbortSignal) {
  const response = await request(`${API}/search?${buildSearchParams(options)}`, signal);
  const page: { results: Model[]; cursors?: { next?: string }; next?: string } = await response.json();
  if (!Array.isArray(page.results)) throw new Error("Invalid Sketchfab search response.");
  const nextCursor = page.cursors?.next ?? (page.next ? URL.parse(page.next)?.searchParams.get("cursor") : null);
  return { results: page.results.map(summarize), nextCursor: nextCursor ?? null };
}

export async function getModel(ref: string, signal?: AbortSignal) {
  const uid = parseModelRef(ref);
  const response = await request(`${API}/models/${uid}`, signal);
  const model: Model = await response.json();
  if (model.uid !== uid) throw new Error("Sketchfab returned a different model UID.");
  return {
    ...summarize(model), description: model.description?.slice(0, 1200),
    tags: model.tags?.slice(0, 30).map(tag => tag.name) ?? [],
    downloadCount: model.downloadCount, materialCount: model.materialCount,
    textureCount: model.textureCount, pbrType: model.pbrType,
    thumbnails: model.thumbnails?.images ?? [],
  };
}

export async function fetchThumbnail(images: Thumbnail[], size: keyof typeof thumbnailWidths = defaultThumbnailSize, signal?: AbortSignal) {
  const distance = (image: Thumbnail) => Math.abs(image.width - thumbnailWidths[size]);
  const best = images.filter(image => (image.size ?? 0) <= maxImageBytes &&
    URL.parse(image.url)?.origin === "https://media.sketchfab.com").sort((a, b) => distance(a) - distance(b))[0];
  if (!best) throw new Error("No suitable Sketchfab thumbnail.");
  const response = await request(best.url, signal);
  const mimeType = response.headers.get("content-type")?.split(";")[0];
  if (mimeType !== "image/jpeg" || !response.body) {
    await response.body?.cancel();
    throw new Error("Expected a JPEG thumbnail.");
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maxImageBytes) throw new Error(`Sketchfab thumbnail exceeds ${maxImageMiB} MiB.`);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("Invalid JPEG thumbnail.");
  return { type: "image" as const, mimeType, data: bytes.toString("base64") };
}
