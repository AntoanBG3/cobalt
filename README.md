# cobalt (wizard fork)

Self-hosted media downloader API and lightweight Windows 98 web client, forked from upstream `imputnet/cobalt` with bug fixes, extractor repairs, new audio/clip modes, and rate-limit hardening.

[![wizard images](https://github.com/AntoanBG3/wizard-cobalt/actions/workflows/wizard.yml/badge.svg)](https://github.com/AntoanBG3/wizard-cobalt/actions/workflows/wizard.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

This is a maintained public fork of [imputnet/cobalt](https://github.com/imputnet/cobalt). The `main` branch automatically merges upstream `main` weekly, runs 80 offline API and FFmpeg regression tests alongside Playwright Chromium and WebKit smoke tests, and publishes verified Docker images to GitHub Container Registry.

## Quickstart

### Docker Compose

Save this as `docker-compose.yml` to run the API and lightweight Windows 98 page together. Docker builds both images from this repository:

```yaml
services:
  cobalt-api:
    image: wizard-cobalt-api
    build:
      context: https://github.com/AntoanBG3/wizard-cobalt.git#main
      args:
        BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1"
    container_name: cobalt-api
    init: true
    read_only: true
    restart: unless-stopped
    environment:
      API_URL: https://dl-api.example.com/
      CORS_WILDCARD: "0"
      CORS_URL: https://dl.example.com
      TURNSTILE_SITEKEY: ${TURNSTILE_SITEKEY}
      TURNSTILE_SECRET: ${TURNSTILE_SECRET}
      JWT_SECRET: ${JWT_SECRET}
      JWT_EXPIRY: "900"
      RATELIMIT_WINDOW: "60"
      RATELIMIT_MAX: "8"
      SESSION_RATELIMIT_WINDOW: "60"
      SESSION_RATELIMIT_MAX: "4"
      TUNNEL_RATELIMIT_WINDOW: "60"
      TUNNEL_RATELIMIT_MAX: "30"
      GLOBAL_RATELIMIT_WINDOW: "60"
      GLOBAL_RATELIMIT_MAX: "20"
      GLOBAL_TUNNEL_RATELIMIT_WINDOW: "60"
      GLOBAL_TUNNEL_RATELIMIT_MAX: "60"
      MAX_CONCURRENT_TRANSCODES: "4"
      ACCESS_LOG: "1"
    ports:
      - "127.0.0.1:9000:9000"

  cobalt-page:
    image: wizard-cobalt-page
    build:
      context: https://github.com/AntoanBG3/wizard-cobalt.git#main
      dockerfile: wizard/page.Dockerfile
    container_name: cobalt-page
    restart: unless-stopped
    environment:
      API_URL: https://dl-api.example.com/
    depends_on:
      - cobalt-api
    ports:
      - "127.0.0.1:8080:80"
```

```bash
docker compose up -d
```

The first start builds the images, which takes a few minutes. To update later, run `docker compose build --pull && docker compose up -d`.

For local-only testing without Cloudflare Turnstile, omit `TURNSTILE_SITEKEY`, `TURNSTILE_SECRET`, and `JWT_SECRET`, set `CORS_WILDCARD: "1"`, and set `API_URL` to `http://localhost:9000/` in both services. The page is then at `http://localhost:8080/`.

## What This Fork Adds

### Extractor Fixes and Additional Sources

- **Reddit**: Stops sending an invalid `Authorization: undefined` header when unauthenticated, forwards `dispatcher` to `fetch`, unwraps crossposts, adds `DASH_AUDIO_64.mp4` audio fallback, and supports single images and multi-image galleries (`picker`).
- **Instagram**: Falls back to web/GraphQL endpoints when the mobile API rejects cookie sessions, resolves business-account story IDs from profile HTML when `web_profile_info` fails, selects maximum-resolution photo candidates (`width * height`), supports Highlights (`/stories/highlights/:id`), and downloads profile pictures (`/:username`, `/_u/:username`) upgraded to full HD via user info API when authenticated with HTML fallbacks when logged out.
- **Threads**: Supports `threads.com` and `threads.net` videos, photos, GIFs, and carousels.
- **TikTok**: Supports `tt.site` short links, allowlists `"tiktok"` in `cookies.json` for age-restricted posts on self-hosted instances, and selects the highest-bitrate matching stream.
- **Twitch**: Adds Twitch VOD and Highlight (`/videos/:id`) HLS extraction (respecting `DURATION_LIMIT`) and parameterizes GraphQL clip queries.
- **YouTube**: Adds YouTube Clips (`/clip/:clipId`), standalone transcripts (`txt`/`srt`), thumbnail downloads, and opt-in `CUSTOM_INNERTUBE_CLIENT=VISIONOS`.
- **Vimeo**: Falls back to `player.vimeo.com/video/:id/config`, selects HLS CDN hosts dynamically, and guards empty stream arrays.
- **Pinterest**: Ranks `/originals/` URLs ahead of lower-resolution thumbnails and guards null responses.
- **Dailymotion**: Rejects audio-only requests on silent video-only HLS streams instead of returning 0-byte files.
- **Facebook, Tumblr, Bluesky, SoundCloud, Loom**: Supports Facebook photo permalinks and null-quality link handling, Tumblr carousels via `picker`, silent Bluesky videos, AAC-only SoundCloud tracks streamed as M4A, and Loom audio downloads.

### Audio Formats, Modes, and Trimming

- **Lossless Opus remuxing**: `audioFormat: "opus"` on YouTube remuxes native WebM Opus (such as itag 251) into an Ogg Opus container (`-c:a copy -f opus`) without re-encoding or serving raw `.webm` files.
- **Native M4A and lossless FLAC**: Adds `audioFormat: "m4a"` (copying native AAC without re-encoding on YouTube) and `audioFormat: "flac"` (lossless FLAC output).
- **YouTube transcripts and thumbnails**: Adds `downloadMode: "captions"` (`captionFormat: "txt" | "srt"`, optional `captionLanguage`) and `downloadMode: "thumbnail"` (highest-resolution available thumbnail).
- **Universal timestamp trimming**: Accepts optional `clipStart` and `clipEnd` (seconds, `0`–`86400`) on `POST /` to trim audio or video server-side with FFmpeg.

### Security Hardening and Streaming Reliability

- **Rate-limit and auth fixes**: Stringifies session rate-limit `Buffer` keys so each IP gets its own counter in the in-memory store, parses `JWT_EXPIRY` strictly as integer seconds (rejecting string `exp`), and normalizes IPv4-mapped IPv6 addresses (`::ffff:x.x.x.x`) in API-key IP allowlists.
- **Global capacity protection**: Adds optional global API and tunnel rate limits (`GLOBAL_RATELIMIT_*`, `GLOBAL_TUNNEL_RATELIMIT_*`), a server-wide FFmpeg concurrency limit (`MAX_CONCURRENT_TRANSCODES`, returning `503`), and privacy-preserving HMAC-hashed IP access logs (`ACCESS_LOG=1`).
- **Faster, safer tunnels**: Bounds HLS size probes to 1-byte ranges, starts FFmpeg output streaming before slow probes finish, reports empty media tunnels as errors, and cleans up subtitle tunnel handles on completion or disconnect.

### Lightweight Win98 Web Client (`cobalt-page`)

The `wizard-cobalt-page` image serves a static [98.css](https://github.com/jdan/98.css) downloader page on Nginx as a lightweight alternative to the Svelte frontend. At container startup, `40-wizard-config.sh` writes `API_URL` into `config.js` and generates a strict `Content-Security-Policy` header locked to that API origin and Cloudflare Turnstile.

## API Extensions

This fork extends the standard cobalt `POST /` schema (documented in [docs/api.md](docs/api.md)) with the following options:

| Field | Values / Type | Default | Description |
|---|---|---|---|
| `audioFormat` | `best \| mp3 \| ogg \| wav \| opus \| m4a \| flac` | `"mp3"` | Adds native `m4a` and lossless `flac` (plus lossless WebM->Ogg `opus` remux on YouTube) |
| `downloadMode` | `auto \| audio \| mute \| captions \| thumbnail` | `"auto"` | Adds YouTube transcript (`captions`) and thumbnail (`thumbnail`) modes |
| `captionFormat` | `txt \| srt` | `"txt"` | Output format when `downloadMode` is `"captions"` |
| `captionLanguage` | ISO 639-1 string | auto | Preferred YouTube caption track language |
| `clipStart` | `number` (`0`–`86400`) | — | Start timestamp in seconds for FFmpeg trimming |
| `clipEnd` | `number` (`0`–`86400`) | — | End timestamp in seconds (`clipEnd > clipStart`) |

### Examples

Download a trimmed 30-second FLAC clip from YouTube:

```bash
curl -X POST https://dl-api.example.com/ \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "downloadMode": "audio",
    "audioFormat": "flac",
    "clipStart": 42,
    "clipEnd": 72
  }'
```

Download an SRT transcript or the highest-resolution YouTube thumbnail:

```bash
# Transcript (.srt)
curl -X POST https://dl-api.example.com/ \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "downloadMode": "captions",
    "captionFormat": "srt",
    "captionLanguage": "en"
  }'

# Thumbnail (.jpg)
curl -X POST https://dl-api.example.com/ \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "downloadMode": "thumbnail"
  }'
```

## Additional Environment Variables

In addition to upstream variables in [docs/api-env-variables.md](docs/api-env-variables.md), this fork's API image supports:

| Variable | Default | Description |
|---|---|---|
| `GLOBAL_RATELIMIT_WINDOW` | `60` | Global `POST /` rate-limit window in seconds |
| `GLOBAL_RATELIMIT_MAX` | `0` (disabled) | Max total non-API-key `POST /` requests across all IPs per window |
| `GLOBAL_TUNNEL_RATELIMIT_WINDOW` | `60` | Global `GET /tunnel` rate-limit window in seconds |
| `GLOBAL_TUNNEL_RATELIMIT_MAX` | `0` (disabled) | Max total `GET /tunnel` requests across all IPs per window |
| `MAX_CONCURRENT_TRANSCODES` | `0` (unlimited) | Max simultaneous FFmpeg merge/remux/audio/gif tunnels (`503` when full) |
| `ACCESS_LOG` | `0` | Set to `1` for structured access and failure logs with HMAC-hashed client IP tags |
| `DAILY_TOTALS` | `1` | Set to `0` to turn off the [anonymous daily totals](wizard/README.md#logs-and-daily-totals) |
| `DAILY_TOTALS_FILE` | none | Also keep the daily totals in this JSON file |

## Documentation

- [wizard/README.md](wizard/README.md) — Fork architecture, upstream merge workflow, local tests, CI deploy, and rollback guide
- [docs/api.md](docs/api.md) — Core cobalt HTTP API specification
- [docs/api-env-variables.md](docs/api-env-variables.md) — Upstream API environment variables
- [docs/run-an-instance.md](docs/run-an-instance.md) — Upstream self-hosting guide
- [docs/protect-an-instance.md](docs/protect-an-instance.md) — Protecting an instance with Turnstile and API keys

## Ethics

cobalt makes saving publicly accessible media convenient and takes zero liability for what users download or redistribute. It does not cache downloaded media and works only with free, publicly accessible content.

## License

cobalt API and repository code are licensed under [AGPL-3.0](LICENSE) — every fork modification is published in source form in this repository.
The `98.css` stylesheet bundled in `cobalt-page` is licensed under the MIT License.
