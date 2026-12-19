# wizard branch notes

Technical overview of the `wizard` branch of [AntoanBG3/cobalt](https://github.com/AntoanBG3/cobalt), a maintained fork of [imputnet/cobalt](https://github.com/imputnet/cobalt). The branch carries all fork changes directly in the repository and merges upstream `main` weekly.

## Layout

- `api/`, `web/`, `docs/`, `packages/` — cobalt source with fork changes committed directly alongside upstream code (extractor fixes, audio formats, trimming, captions, security hardening, and related tests).
- `wizard/page/` — lightweight Windows 98 web client styled with [98.css](https://github.com/jdan/98.css) (MIT) that talks directly to a cobalt API instance (Turnstile sessions, tunnels, pickers, direct-download toggle, and YouTube transcripts).
- `wizard/page.Dockerfile`, `wizard/nginx.conf.template`, `wizard/40-wizard-config.sh` — Nginx container packaging `page/`, content-hashing `app.js` and `style.css` at build time, and generating `config.js` plus a strict CSP from `API_URL` at container startup.
- `wizard/tests/` — Offline API and real-FFmpeg fixture suite (`api.test.mjs`) plus Chromium/WebKit Playwright smoke tests (`page.test.cjs`).
- `.github/workflows/wizard.yml` — Upstream merge, test, image publish, and deploy workflow.

See the root [README](../README.md) for the complete feature list, API extensions, and environment variables.

### Implementation notes

- Extractor and stream fixes live directly in `api/src/processing/services/`, `api/src/stream/`, and `api/src/security/`.
- Caption and transcript support is implemented in `api/src/processing/helpers/captions.js`, `api/src/processing/helpers/caption-formats.js`, and `api/src/stream/captions.js`, with formats documented in `docs/api.md`.
- Fork-specific API options (`audioFormat`, `downloadMode`, `captionFormat`, `captionLanguage`, `clipStart`, `clipEnd`) are validated in `api/src/processing/schema.js`.
- Offline regression tests for the fork live in `api/test/` alongside upstream tests.

## Images and CI

`.github/workflows/wizard.yml` runs on every push to `wizard`, weekly on Monday, and on manual `workflow_dispatch`. Pushes that only change Markdown files or `docs/` are skipped. A manual run on another branch stops after step 3, so it can be used to check a branch without deploying it.

1. Checks out the repository with full history and merges `imputnet/cobalt:main`. A merge conflict fails the build for manual resolution.
2. Builds the API and page Docker images from this repository.
3. Runs 64 offline API and FFmpeg tests in the API image with `--network none`, then runs the Playwright Chromium and WebKit page smoke tests against the page image.
4. Pushes the tested upstream merge back to `wizard` when `GITHUB_TOKEN` permits it, publishes both images to GitHub Container Registry, and deploys them to `dl.peychev.uk`.

| Image | Contents | Tags |
|---|---|---|
| `ghcr.io/antoanbg3/wizard-cobalt-api` | Cobalt API from this repository | `wizard`, `<version>-<upstream-sha>-<fork-sha7>` |
| `ghcr.io/antoanbg3/wizard-cobalt-page` | `wizard/page/` on `nginx:1.29-alpine` | `wizard`, `<fork-sha>` (full 40-char SHA) |

Both images include Docker `HEALTHCHECK` definitions. Nginx omits successful local health checks (`User-Agent: wizard-healthcheck`) from the access log. After publishing, a `deploy` job runs on the self-hosted `wizard` runner to roll out `cobalt-api` and `cobalt-web`, tagging the previous images under `rollback/cobalt-{api,web}:pre-*`, verifying `127.0.0.1:9021/` and `https://dl.peychev.uk/`, and rolling back automatically on failure.

To resolve an upstream merge conflict locally:

```bash
git fetch https://github.com/imputnet/cobalt.git main
git merge FETCH_HEAD
git push
```

### Rollback

Pin both services in `docker-compose.yml` to the last known-good versioned tag pair from an earlier [workflow run](https://github.com/AntoanBG3/cobalt/actions/workflows/wizard.yml), then run:

```bash
docker compose pull && docker compose up -d
```

## Local Verification

Build the API image from the repository root:

```bash
docker build --platform linux/amd64 -t cobalt-api:local .
```

Run the offline API and FFmpeg fixture tests inside the image (`--network none` verifies zero external provider calls):

```bash
docker run --rm --platform linux/amd64 --network none \
  -e API_URL=http://127.0.0.1:9900/ -e API_PORT=9900 \
  -v "$PWD/wizard/tests/api.test.mjs:/app/fixture.test.mjs:ro" \
  cobalt-api:local \
  sh -c 'node --test --test-force-exit fixture.test.mjs src/processing/helpers/tests/captions.test.js test/*.test.js'
```

Build and run the page image, then run the Playwright smoke tests:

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

cobalt source and fork modifications are licensed under [AGPL-3.0](../LICENSE). `98.css` is MIT-licensed.
