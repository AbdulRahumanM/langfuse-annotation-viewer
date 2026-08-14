# Langfuse Annotation Queue Viewer

A local tool for browsing and annotating Langfuse annotation queue items with a
rich UI — conversation transcript view, metadata/status filters, and
score/annotation write-back — against your **self-hosted** Langfuse instance.

## Why this exists

Built for a clinical team to review a conversational AI agent's production
responses for quality — pending items get scored/annotated here, and that
feeds a continuous-eval pipeline in Langfuse. It also works as a shared
annotation queue that multiple product teams pull from for their own
domain-specific review, rather than each team building separate tooling.

This repo is the original local, single-user prototype (binds to
`127.0.0.1` only — see Security notes below). The production version
clinicians use at scale is a separately hosted internal deployment built
from this same codebase, run through internal infra rather than as a local
script.

## Why a local server, not a hosted/browser-only tool

A browser-only page can't safely hold a Langfuse secret key — anything in
client-side JS is visible in the page source and network tab. This tool
sidesteps that by running as an ordinary local web app: a small server on
your machine holds your Langfuse secret key and proxies requests, and you open
the UI in your normal browser.

Your secret key never reaches the browser, the page source, or the network
tab — only this local server sees it.

## Setup

1. Install dependencies (Python 3.9+):
   ```bash
   cd langfuse-annotation-viewer
   pip install -r requirements.txt
   ```

2. Create your config file:
   ```bash
   cp config.example.json config.json
   ```

3. Edit `config.json`:
   - `host`: your self-hosted Langfuse URL (e.g. `https://langfuse.internal.yourcompany.com`)
   - `projects`: one entry per Langfuse project you want to view, each with
     that project's public/secret API key pair (Settings → API Keys in the
     Langfuse UI for that project). The `name` you give it is just a label
     shown in the UI dropdown — call it whatever's meaningful to you.

   **`config.json` contains live credentials — never commit it or share it.**
   It's already excluded via `.gitignore` if you put this in a git repo.

4. Run the server:
   ```bash
   python server.py
   ```

5. Open **http://localhost:8000** in your browser.

## Using it

- Pick a project and a queue from the dropdowns at the top.
- Filter by status (pending/completed) or search across item metadata, tags,
  and names.
- Click an item to see its full conversation transcript (rendered as a chat
  thread, with the response currently under review outlined), its metadata,
  and any existing scores.
- Use "Add annotation" to pick a metric (from your project's score configs),
  enter a value, optionally leave a comment, and submit — this writes the
  score back to Langfuse. Checking "mark item completed" also flips the
  queue item's status after a successful submit.

## If something doesn't match your Langfuse version

This was built against Langfuse's documented public API shape
(`/api/public/annotation-queues`, `/api/public/traces`, `/api/public/scores`,
`/api/public/score-configs`). Self-hosted deployments occasionally run older
or customized versions where response field names differ slightly (e.g.
`data` vs `items` as the top-level list key, or extra fields on score
configs).

Two places to look if something breaks:

- **`server.py`** — the `API` dict near the top lists every Langfuse endpoint
  path this tool calls. If your instance uses different paths, this is the
  only place you should need to edit.
- **`static/app.js`** — response parsing is defensive (it tries a few common
  field names like `data`/`items`/raw array), but if your API wraps responses
  differently, check the browser console and the "Raw trace JSON" panel in
  the UI to see exactly what's coming back, and adjust the parsing there.

A quick way to sanity-check connectivity before troubleshooting the UI:
```bash
curl -u "$PUBLIC_KEY:$SECRET_KEY" "https://your-host/api/public/score-configs"
```
If that returns your score configs, the server-side proxy calls in
`server.py` should work the same way — same host, same key pair, same
Basic Auth mechanism.

## Multi-project support

Add as many entries as you want under `projects` in `config.json`. Each has
its own key pair, since Langfuse scopes API keys per project. Switch between
them from the project dropdown in the UI — no restart needed.

## Security notes

- This binds to `127.0.0.1` only (not `0.0.0.0`), so it's not reachable from
  other machines on your network by default.
- Treat `config.json` like any other credentials file: don't commit it, don't
  paste its contents into chat, don't email it.
- If you want write-back disabled (read-only viewing only), comment out or
  remove the `create_score` and `update_queue_item` routes in `server.py`.
