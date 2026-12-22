# pi-3d-extension

Find, preview and download 3D assets from [Sketchfab](https://sketchfab.com/) in Pi. Search returns a ranked text list; preview sends one thumbnail to the agent for visual comparison; download fetches a glTF model via your local Sketchfab Docker CLI and returns host paths.

## Quick start

With [Pi](https://pi.dev/) installed, run these commands from the repository root (Node.js 24 and npm):

```sh
npm ci
SKETCHFAB_CLI_PATH=/path/to/sketchfab-cli/docker-download.sh pi -e .
```

For persistent installation, run `pi install "$PWD"` instead of `pi -e .`. The package registers three agent tools and the [sketchfab skill](skills/sketchfab/SKILL.md). Search and preview work without `SKETCHFAB_CLI_PATH`, Docker or login.

Try asking Pi:

> Find six Sketchfab cars under 10,000 faces, sorted by likes. Preview the top two, compare their silhouettes and download the better fit.

Or paste a search URL:

> https://sketchfab.com/search?sort_by=-likeCount&type=models — preview #1 and inspect its geometry counts.

You can also start a request with `/skill:sketchfab`. Use an image-capable model for visual analysis.

## Tools

### `sketchfab_search`

```json
{ "query": "car", "max_face_count": 10000, "sort_by": "-likeCount", "count": 6 }
```

- Use `query`, a Sketchfab `search_url`, or neither to browse. Explicit fields override the supported URL filters. Tracking parameters are ignored.
- Searches all models by default. Optional filters: `downloadable`, `categories` (slug), `tags` (array), `animated`, `staffpicked`, `min_face_count` and `max_face_count`.
- `sort_by` accepts `relevance` (default), `-likeCount`, `-viewCount`, `-publishedAt` or `-processedAt`.
- `count` defaults to 12 (1–24). For the next page, repeat the search with the returned `cursor`. Each page is numbered independently.

Each result includes a UID, viewer link, author, counts for faces, vertices and animations, likes and views. Search does not fetch thumbnails.

### `sketchfab_preview`

```json
{ "model": "95baa20ebc5d4d2e869f0b549be838fe", "thumbnail_size": "medium" }
```

Pass a model URL or 32-character hex UID, not a result number. The tool returns metadata plus the closest JPEG to `small` (256 px), `medium` (720 px, default) or `large` (1024 px). If the image is missing, invalid or over 1.5 MiB, the tool can still return metadata with a warning. A thumbnail is not a 3D viewer or proof that a model is suitable for a particular use.

### `sketchfab_download`

```json
{ "model": "95baa20ebc5d4d2e869f0b549be838fe", "force": false }
```

Pass any public model URL or 32-character hex UID. If a matching `info.json` already exists in the CLI downloads directory and `force` is not `true`, the cached host paths are returned immediately. Otherwise the tool runs `SKETCHFAB_CLI_PATH`, streams progress, maps the container `/app/downloads/...` path to the host path and returns the folder, `.gltf` path, `textures/` directory and count, author and source link. Downloaded files stay in the CLI downloads directory and are not copied. The first Docker run builds the image and may take several minutes.

## Configuration and privacy

| Environment variable | Required | Default | Purpose |
|---|---|---|---|
| `SKETCHFAB_CLI_PATH` | For download only | — | Path to `docker-download.sh` |
| `SKETCHFAB_DOWNLOADS_DIR` | No | `<dirname(CLI)>/downloads` | Host directory containing downloaded model folders |
| `SKETCHFAB_DOWNLOAD_TIMEOUT_MS` | No | `1800000` (30 min) | Timeout for a download run (covers first Docker image build) |

Environment variables are read on each tool call. Search terms and UIDs go to Sketchfab; selected previews appear in Pi's conversation context.

If Sketchfab returns HTTP 429, wait before retrying.

## Development

`npm run ci` runs TypeScript checks and the offline Node test suite. See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks.
