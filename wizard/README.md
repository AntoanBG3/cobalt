# wizard patch stack and images

Architecture, patch inventory, local test commands, and release workflow for the `wizard` branch of [AntoanBG3/cobalt](https://github.com/AntoanBG3/cobalt).

## Layout

- `patches/` — 30 ordered unified diffs (`0001`–`0031`; `0019`'s review fixes were folded into the patches they fixed) applied on top of fresh upstream `imputnet/cobalt:main` during each build. Patches already merged upstream are skipped automatically. A patch whose surrounding lines moved upstream is placed with a 3-way merge and CI warns to refresh it; a patch that truly conflicts fails CI so it can be refreshed or dropped.
- `apply-patches.sh` — Applies `patches/*.patch` onto a checkout of upstream `imputnet/cobalt` (`bash wizard/apply-patches.sh /path/to/upstream`).
- `upstream-backports/` — Reference diffs used by `apply-patches.sh` to detect when upstream has already absorbed changes carried by the stack.
- `page/` — Lightweight Windows 98 web client styled with [98.css](https://github.com/jdan/98.css) (MIT) that talks directly to a cobalt API instance (Turnstile sessions, tunnels, pickers, direct-download toggle, and YouTube transcripts).
- `page.Dockerfile`, `nginx.conf.template`, `40-wizard-config.sh` — Nginx container packaging `page/`, content-hashing `app.js` and `style.css` at build time, and generating `config.js` plus a strict CSP from `API_URL` at container startup.
- `tests/` — Offline API and real-FFmpeg fixture suite (`api.test.mjs`) plus Chromium/WebKit Playwright smoke tests (`page.test.cjs`).

## Patch Inventory

| Patch | Summary |
|---|---|
| `0001-instagram-cookie-web-api-fallback.patch` | Fall back to the Instagram web API when the mobile API rejects a cookie session. |
| `0002-hls-stream-fixes.patch` | Fix rewritten HLS response headers and allow downloads to proceed if the optional size probe fails (adapted from upstream `#1611`). |
| `0003-soundcloud-aac.patch` | Support AAC-only SoundCloud tracks and streamed M4A output (adapted from upstream `#1608`). |
| `0004-media-tunnel-errors.patch` | Report empty media tunnels as errors and add opt-in `CUSTOM_INNERTUBE_CLIENT=VISIONOS` (adapted from upstream `#1581`). |
| `0005-facebook-photo-links.patch` | Support Facebook photo permalinks (adapted from upstream `#1610`). |
| `0006-tumblr-media-picker.patch` | Return all Tumblr carousel media items through `picker` (adapted from upstream `#1610`). |
| `0007-youtube-transcripts.patch` | Support standalone YouTube transcripts (`downloadMode: "captions"`, `captionFormat: "txt" \| "srt"`, optional `captionLanguage`; adapted from upstream `#1590`). |
| `0008-facebook-null-quality-links.patch` | Ignore `null` Facebook HD/SD links instead of matching a different video further down the page (adapted from upstream `#1533`). |
| `0009-bluesky-video-without-audio.patch` | Make the FFmpeg audio stream map optional so silent Bluesky videos download cleanly (adapted from upstream `#1546`). |
| `0010-threads.patch` | Add Threads (`threads.com` and `threads.net`) support for videos, photos, GIFs, and carousels (adapted from upstream `#1558`). |
| `0011-proxy-download-errors.patch` | Propagate upstream proxy/tunnel errors cleanly instead of silently failing downloads. |
| `0012-api-healthcheck.patch` | Add a Docker HTTP health check to the API image. |
| `0013-caption-download-mime.patch` | Switch caption `Content-Type` to `application/octet-stream` (with `Vary: Sec-Fetch-Mode`) on browser navigation requests so WebKit downloads instead of previewing text attachments. |
| `0014-instagram-graphql-fallback.patch` | Try the Instagram web/GraphQL fallback for publicly resolved posts and continue when a response contains only a video cover. |
| `0015-bounded-hls-size-probes.patch` | Bound HLS size probes to 1-byte range requests and weight estimates by sampled duration. |
| `0016-start-ffmpeg-before-size-probe.patch` | Stream FFmpeg output immediately instead of blocking on slow size probes (`-1` marks unknown estimated length). |
| `0017-release-subtitle-tunnels.patch` | Release subtitle tunnel resources on completion and client disconnect, including before dispatch. |
| `0018-download-correctness.patch` | Fix audio/remux container handling, `mp4a` typo, and download edge cases across services. |
| `0020-rate-limit-hardening.patch` | Stringify session rate-limit `Buffer` keys per IP, parse `JWT_EXPIRY` as integer seconds (rejecting string `exp`), normalize IPv4-mapped IPv6 in API-key allowlists, and add `GLOBAL_RATELIMIT_*`, `GLOBAL_TUNNEL_RATELIMIT_*`, `MAX_CONCURRENT_TRANSCODES`, and `ACCESS_LOG=1`. |
| `0021-reddit-fixes-and-media.patch` | Omit `Authorization: undefined` on unauthenticated Reddit requests, forward `dispatcher`, unwrap crossposts, add `DASH_AUDIO_64.mp4` fallback, and support single images and galleries (`picker`). |
| `0022-instagram-stories-highlights-hires.patch` | Add HTML profile fallback for Instagram business-account story IDs, guard missing story items, pick highest-resolution photo candidates, and support Highlights (`/stories/highlights/:id`). |
| `0023-vimeo-fallback-and-fixes.patch` | Guard empty Vimeo stream/subtitle arrays, select HLS CDN keys dynamically, and fall back to `player.vimeo.com/video/:id/config`. |
| `0024-pinterest-originals-and-guards.patch` | Guard undefined Pinterest IDs/HTML/images and rank `/originals/` URLs ahead of lower-resolution thumbnails. |
| `0025-tiktok-ttsite-cookies-bitrate.patch` | Support `tt.site` short links, allowlist `"tiktok"` cookies in `cookie/manager.js`, and pick the highest-bitrate stream for the requested codec. |
| `0026-dailymotion-audio-and-guards.patch` | Reject video-only silent Dailymotion HLS streams in audio mode (preventing 0-byte downloads) and guard OAuth/variant crashes. |
| `0027-youtube-opus-m4a-thumbnail.patch` | Losslessly remux YouTube WebM Opus into Ogg Opus (`-c:a copy -f opus`), guard `-vbr off` when copying Opus, add native `m4a` audio format, and add `downloadMode: "thumbnail"` for YouTube. |
| `0028-loom-audio-and-flac.patch` | Enable Loom audio extraction (removing `"loom"` from `audioIgnore`) and add lossless `flac` audio output. |
| `0029-twitch-vods-and-gql-fix.patch` | Support Twitch VODs and Highlights (`/videos/:id`) via HLS (respecting `DURATION_LIMIT`) and parameterize Twitch GraphQL clip queries. |
| `0030-youtube-clips-and-timestamp-trimming.patch` | Add YouTube Clips (`/clip/:clipId`) and universal `clipStart`/`clipEnd` FFmpeg timestamp trimming. |
| `0031-instagram-profile-picture.patch` | Support Instagram profile picture downloads (`/:username`, `/_u/:username`) with HD user-info upgrade, HTML/og:image fallback, and reserved-path filtering. |

## Images and CI

`.github/workflows/wizard.yml` runs on pushes touching `wizard/**` or the workflow file, weekly on Monday, and on manual `workflow_dispatch`:

| Image | Contents | Tags |
|---|---|---|
| `ghcr.io/antoanbg3/wizard-cobalt-api` | Upstream `imputnet/cobalt:main` + `wizard/patches/` | `wizard`, `<version>-<upstream-sha>-<fork-sha7>` |
| `ghcr.io/antoanbg3/wizard-cobalt-page` | `wizard/page/` on `nginx:1.29-alpine` | `wizard`, `<fork-sha>` (full 40-char SHA) |

Both images are built and tested before either is pushed, and both include Docker `HEALTHCHECK` definitions. Nginx omits successful local health checks (`User-Agent: wizard-healthcheck`) from the access log. After publishing, a `deploy` job runs on the self-hosted `wizard` runner to roll out `cobalt-api` and `cobalt-web` to `dl.peychev.uk`, tagging the previous images under `rollback/cobalt-{api,web}:pre-*`, verifying `127.0.0.1:9021/` and `https://dl.peychev.uk/`, and rolling back automatically on failure.

### Rollback

Pin both services in `docker-compose.yml` to the last known-good versioned tag pair from an earlier [workflow run](https://github.com/AntoanBG3/cobalt/actions/workflows/wizard.yml), then run:

```bash
docker compose pull && docker compose up -d
```

## Local Verification

Apply patches against a fresh upstream checkout:

```bash
git clone https://github.com/imputnet/cobalt.git /tmp/cobalt-upstream
bash wizard/apply-patches.sh /tmp/cobalt-upstream
```

(A full clone is required so `apply-patches.sh` can resolve base blobs if a patch falls back to `git apply --3way`.)

Run the offline API and FFmpeg fixture tests inside a locally built API image (`--network none` verifies zero external provider calls):

```bash
docker build --platform linux/amd64 -t cobalt-api:local /tmp/cobalt-upstream
docker run --rm --platform linux/amd64 --network none \
  -e API_URL=http://127.0.0.1:9900/ -e API_PORT=9900 \
  -v "$PWD/wizard/tests/api.test.mjs:/app/fixture.test.mjs:ro" \
  cobalt-api:local \
  sh -c 'node --test --test-force-exit fixture.test.mjs src/processing/helpers/tests/captions.test.js test/*.test.js'
```

Run the Playwright smoke tests against a locally built page image:

```bash
docker build -f wizard/page.Dockerfile -t cobalt-page:local .
docker run --rm -d --name cobalt-page-test -p 127.0.0.1:9910:80 \
  -e API_URL=http://127.0.0.1:9911 cobalt-page:local

node --test wizard/tests/page.test.cjs
WIZARD_WEBKIT=1 node --test wizard/tests/page.test.cjs
docker rm -f cobalt-page-test
```

If `playwright-core` is installed outside this repository, point `NODE_PATH` at its `node_modules` directory.

## License

cobalt API modifications live in [patches/](patches/) under [AGPL-3.0](../LICENSE). `98.css` is MIT-licensed.
