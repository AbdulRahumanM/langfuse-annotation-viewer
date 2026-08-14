#!/usr/bin/env python3
"""
Langfuse Annotation Queue Viewer — local proxy server.

Runs entirely on your machine. Holds your Langfuse secret key(s) server-side
and proxies requests to your self-hosted Langfuse instance. The browser only
ever talks to this local server (localhost) — your secret key never reaches
the frontend, browser devtools, or network tab.

Setup:
    pip install -r requirements.txt
    cp config.example.json config.json   # then fill in your host + project keys
    python server.py
    open http://localhost:8000

See README.md for details and troubleshooting.
"""

import base64
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import requests
from flask import Flask, jsonify, request, send_from_directory

APP_DIR = Path(__file__).parent
CONFIG_PATH = APP_DIR / "config.json"
STATIC_DIR = APP_DIR / "static"

app = Flask(__name__, static_folder=None)

# ---------------------------------------------------------------------------
# Config loading
# ---------------------------------------------------------------------------

def load_config():
    if not CONFIG_PATH.exists():
        print(
            f"ERROR: {CONFIG_PATH} not found.\n"
            f"Copy config.example.json to config.json and fill in your "
            f"Langfuse host + project keys before starting the server."
        )
        sys.exit(1)
    with open(CONFIG_PATH) as f:
        cfg = json.load(f)
    if not cfg.get("host"):
        print("ERROR: config.json is missing 'host' (your self-hosted Langfuse URL).")
        sys.exit(1)
    if not cfg.get("projects"):
        print("ERROR: config.json is missing 'projects' (at least one project with keys).")
        sys.exit(1)
    return cfg


CONFIG = load_config()
HOST = CONFIG["host"].rstrip("/")
PROJECTS = {p["name"]: p for p in CONFIG["projects"]}

# Centralize Langfuse public API paths here — if your self-hosted version
# uses slightly different paths, this is the only place you should need to
# edit.
API = {
    "score_configs": "/api/public/score-configs",
    "queues": "/api/public/annotation-queues",
    "queue_items": "/api/public/annotation-queues/{queue_id}/items",
    "queue_item": "/api/public/annotation-queues/{queue_id}/items/{item_id}",
    "trace": "/api/public/traces/{trace_id}",
    "traces": "/api/public/traces",
    "scores": "/api/public/scores",
    "comments": "/api/public/comments",
    "sessions": "/api/public/sessions",
    "session": "/api/public/sessions/{session_id}",
}


def auth_headers(project_name):
    project = PROJECTS.get(project_name)
    if not project:
        return None
    auth_str = base64.b64encode(
        f"{project['publicKey']}:{project['secretKey']}".encode()
    ).decode()
    return {"Authorization": f"Basic {auth_str}", "Content-Type": "application/json"}


def upstream(method, path, project_name, **kwargs):
    """Make a server-side request to Langfuse. Never exposes keys to the caller."""
    headers = auth_headers(project_name)
    if headers is None:
        return jsonify({"error": f"Unknown project '{project_name}'"}), 404
    url = f"{HOST}{path}"
    try:
        resp = requests.request(method, url, headers=headers, timeout=20, **kwargs)
    except requests.exceptions.RequestException as e:
        return jsonify({"error": f"Could not reach Langfuse host: {e}"}), 502

    try:
        body = resp.json()
    except ValueError:
        body = {"raw": resp.text}

    if resp.status_code >= 400:
        return jsonify({"error": body, "status": resp.status_code, "url": url}), resp.status_code
    return jsonify(body), resp.status_code


def upstream_raw(method, path, project_name, **kwargs):
    """Like upstream(), but returns a plain dict instead of a Flask response.
    Used inside batch/concurrent fan-out where we build the combined
    response ourselves."""
    headers = auth_headers(project_name)
    if headers is None:
        return {"__error__": f"Unknown project '{project_name}'"}
    url = f"{HOST}{path}"
    try:
        resp = requests.request(method, url, headers=headers, timeout=20, **kwargs)
    except requests.exceptions.RequestException as e:
        return {"__error__": f"Could not reach Langfuse host: {e}"}
    try:
        body = resp.json()
    except ValueError:
        body = {"raw": resp.text}
    if resp.status_code >= 400:
        return {"__error__": body, "__status__": resp.status_code}
    return body


# ---------------------------------------------------------------------------
# Frontend
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/<path:filename>")
def static_files(filename):
    return send_from_directory(STATIC_DIR, filename)


# ---------------------------------------------------------------------------
# API — projects
# ---------------------------------------------------------------------------

@app.route("/api/projects")
def list_projects():
    # Never return keys to the frontend — names only.
    return jsonify([{"name": name} for name in PROJECTS.keys()])


# ---------------------------------------------------------------------------
# API — score configs (needed to render the right annotation control per score)
# ---------------------------------------------------------------------------

@app.route("/api/projects/<project_name>/score-configs")
def score_configs(project_name):
    return upstream("GET", API["score_configs"], project_name)


# ---------------------------------------------------------------------------
# API — annotation queues
# ---------------------------------------------------------------------------

@app.route("/api/projects/<project_name>/queues")
def list_queues(project_name):
    page = request.args.get("page", 1)
    limit = request.args.get("limit", 50)
    return upstream("GET", API["queues"], project_name, params={"page": page, "limit": limit})


@app.route("/api/projects/<project_name>/queues/<queue_id>/items")
def list_queue_items(project_name, queue_id):
    page = request.args.get("page", 1)
    limit = request.args.get("limit", 50)
    status = request.args.get("status")  # PENDING | COMPLETED
    params = {"page": page, "limit": limit}
    if status:
        params["status"] = status
    path = API["queue_items"].format(queue_id=queue_id)
    return upstream("GET", path, project_name, params=params)


@app.route("/api/projects/<project_name>/queues/<queue_id>/items/<item_id>", methods=["PATCH"])
def update_queue_item(project_name, queue_id, item_id):
    path = API["queue_item"].format(queue_id=queue_id, item_id=item_id)
    return upstream("PATCH", path, project_name, json=request.get_json(force=True))


# ---------------------------------------------------------------------------
# API — traces (transcript / metadata for the detail panel)
# ---------------------------------------------------------------------------

@app.route("/api/projects/<project_name>/traces/<trace_id>")
def get_trace(project_name, trace_id):
    path = API["trace"].format(trace_id=trace_id)
    return upstream("GET", path, project_name)


# Fetching one trace at a time from a self-hosted instance can easily take
# 400-500ms+ each. Rendering a page of 25 list-row previews sequentially
# would take 10+ seconds. This fans the requests out concurrently
# server-side (all within a single browser round trip to localhost) so a
# full page of previews comes back in roughly the time of the single
# slowest request.
BATCH_WORKERS = 12


@app.route("/api/projects/<project_name>/traces/batch", methods=["POST"])
def get_traces_batch(project_name):
    body = request.get_json(force=True) or {}
    ids = body.get("ids") or []
    ids = [i for i in dict.fromkeys(ids) if i]  # de-dupe, preserve order, drop falsy
    if not ids:
        return jsonify({"traces": {}})

    results = {}
    with ThreadPoolExecutor(max_workers=min(BATCH_WORKERS, len(ids))) as pool:
        future_to_id = {
            pool.submit(upstream_raw, "GET", API["trace"].format(trace_id=tid), project_name): tid
            for tid in ids
        }
        for future in as_completed(future_to_id):
            tid = future_to_id[future]
            try:
                results[tid] = future.result()
            except Exception as e:  # defensive — a single trace failure shouldn't sink the batch
                results[tid] = {"__error__": str(e)}

    return jsonify({"traces": results})


# ---------------------------------------------------------------------------
# API — sessions (DT4-style "review a whole back-and-forth" mode). A session
# groups multiple traces by sessionId. Langfuse self-hosted versions vary in
# what they expose here — some have a dedicated GET /sessions/{id} that
# returns the session with an embedded `traces` array (full bodies), others
# only have the plain list endpoint and expect you to fetch traces
# separately via ?sessionId=. We try the dedicated detail endpoint first and
# transparently fall back to traces-by-sessionId + concurrent batch fetch so
# the frontend doesn't need to know which shape this instance supports.
# ---------------------------------------------------------------------------

@app.route("/api/projects/<project_name>/sessions")
def list_sessions(project_name):
    page = request.args.get("page", 1)
    limit = request.args.get("limit", 50)
    return upstream("GET", API["sessions"], project_name, params={"page": page, "limit": limit})


@app.route("/api/projects/<project_name>/sessions/<session_id>")
def get_session(project_name, session_id):
    path = API["session"].format(session_id=session_id)
    detail = upstream_raw("GET", path, project_name)

    if not detail.get("__error__") and detail.get("traces"):
        return jsonify({"session": detail, "traces": detail["traces"], "source": "session-detail"})

    # Fallback: list traces by sessionId, then batch-fetch full bodies the
    # same way the queue-items preview path does.
    trace_list = upstream_raw("GET", API["traces"], project_name, params={"sessionId": session_id, "limit": 100})
    if trace_list.get("__error__"):
        return jsonify({"error": trace_list["__error__"], "detail_error": detail.get("__error__")}), 502

    stubs = trace_list.get("data") or trace_list.get("traces") or []
    ids = [s.get("id") for s in stubs if s.get("id")]
    if not ids:
        return jsonify({"session": None if detail.get("__error__") else detail, "traces": [], "source": "traces-by-session-empty"})

    full_traces = {}
    with ThreadPoolExecutor(max_workers=min(BATCH_WORKERS, len(ids))) as pool:
        future_to_id = {
            pool.submit(upstream_raw, "GET", API["trace"].format(trace_id=tid), project_name): tid
            for tid in ids
        }
        for future in as_completed(future_to_id):
            tid = future_to_id[future]
            try:
                full_traces[tid] = future.result()
            except Exception as e:
                full_traces[tid] = {"__error__": str(e)}

    ordered = [full_traces[i] for i in ids if not full_traces.get(i, {}).get("__error__")]
    session_obj = None if detail.get("__error__") else detail
    return jsonify({"session": session_obj, "traces": ordered, "source": "traces-by-session"})


# Confirmed against this self-hosted instance: Langfuse's public API rejects
# writes to `bookmarked` (MethodNotAllowedError) — it's a UI/tRPC-only
# action, not part of the public REST surface. Rather than keep a dead
# "Bookmark" button around, the frontend links out to the trace's native
# Langfuse page instead — bookmarking works fine there. HOST is exposed here
# (not the keys) purely so the frontend can build that link.
@app.route("/api/config")
def get_config():
    return jsonify({"host": HOST})


# ---------------------------------------------------------------------------
# API — scores (annotation write-back)
# ---------------------------------------------------------------------------

@app.route("/api/projects/<project_name>/scores", methods=["GET"])
def list_scores(project_name):
    trace_id = request.args.get("traceId")
    params = {"traceId": trace_id} if trace_id else {}
    return upstream("GET", API["scores"], project_name, params=params)


@app.route("/api/projects/<project_name>/scores", methods=["POST"])
def create_score(project_name):
    body = request.get_json(force=True)
    required = {"traceId", "name", "value"}
    missing = required - body.keys()
    if missing:
        return jsonify({"error": f"Missing fields: {', '.join(missing)}"}), 400
    return upstream("POST", API["scores"], project_name, json=body)


# ---------------------------------------------------------------------------
# API — comments (Langfuse's dedicated Comments feature on a trace — distinct
# from a score's own `comment` field. Both are called "comment" but they're
# different resources: this is what populates the "Comments" panel in the
# Langfuse UI's trace detail view.)
# ---------------------------------------------------------------------------

@app.route("/api/projects/<project_name>/comments", methods=["POST"])
def create_comment(project_name):
    body = request.get_json(force=True)
    required = {"projectId", "objectId", "objectType", "content"}
    missing = required - body.keys()
    if missing:
        return jsonify({"error": f"Missing fields: {', '.join(missing)}"}), 400
    return upstream("POST", API["comments"], project_name, json=body)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8000))
    print(f"Langfuse Annotation Viewer running at http://localhost:{port}")
    print(f"Projects configured: {', '.join(PROJECTS.keys())}")
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
