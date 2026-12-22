import { truncateHead } from "@earendil-works/pi-coding-agent";
import type { getModel, searchModels } from "./api.ts";
import type { DownloadedModel } from "./download.ts";

type Page = Awaited<ReturnType<typeof searchModels>>;

// Keep external model names and descriptions on one line and out of terminal controls.
export function plain(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

function modelTitle(model: { name: string; author: string }): string {
  return `${plain(model.name)} by @${plain(model.author)}`;
}

function modelText(model: Page["results"][number], compact = false): string {
  const title = modelTitle(model);
  if (compact) return `${title} · ${model.faceCount} faces · ${model.likeCount} likes`;
  return [
    `${title} · ${model.uid}`,
    `   ${model.likeCount} likes · ${model.viewCount} views · ${model.faceCount} faces · ${model.vertexCount} verts · ${model.animationCount} animations`,
    `   ${plain(model.viewerUrl)}`,
  ].join("\n");
}

type Preview = Omit<Awaited<ReturnType<typeof getModel>>, "thumbnails">;

export function formatPreview(model: Preview): string {
  const stats = [
    model.downloadCount != null && `${model.downloadCount} downloads`,
    model.materialCount != null && `${model.materialCount} materials`,
    model.textureCount != null && `${model.textureCount} textures`,
    model.pbrType && `PBR: ${plain(model.pbrType)}`,
  ].filter(Boolean);
  return truncateHead([
    modelText(model),
    stats.join(" · "),
    model.tags.length && `Tags: ${model.tags.map(plain).join(", ")}`,
    model.description && `Author description: ${plain(model.description)}`,
  ].filter(Boolean).join("\n")).content;
}

export function formatSearch(page: Page, compact = false): string {
  if (!page.results.length) return "No matching Sketchfab models.";
  const rows = page.results.map((model, index) => `${index + 1}. ${modelText(model, compact)}`);
  const result = truncateHead(rows.join("\n"), { maxBytes: 48_000 });
  const cursor = page.nextCursor ? `Next cursor: ${plain(page.nextCursor)}` : "End of results.";
  return [result.content, result.truncated ? "Results truncated; reduce count." : "", cursor].filter(Boolean).join("\n");
}

export function formatDownload(model: DownloadedModel, compact = false): string {
  const status = model.cached ? "cached" : "downloaded";
  const title = modelTitle(model);
  if (compact) return `${title} (${status}) · ${plain(model.modelPath)}`;
  return [
    `${title} · ${model.uid} (${status})`,
    `Model (${plain(model.format)}): ${plain(model.modelPath)}`,
    `Folder: ${plain(model.folder)}`,
    model.texturesDir
      ? `Textures (${model.textureCount}): ${plain(model.texturesDir)}`
      : `Textures: ${model.textureCount}`,
    `Source: ${plain(model.sourceUrl)}`,
  ].join("\n");
}
