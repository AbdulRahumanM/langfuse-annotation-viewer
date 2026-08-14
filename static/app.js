// Langfuse Annotation Queue Viewer — frontend
// Talks only to this local proxy server (never directly to Langfuse).
//
// Trace payload shapes vary a lot across queues/projects (confirmed by
// inspecting real data: some queues store multi-turn conversations as
// input=[{role,content},...], others store a flat object like
// {chat_message, conversation_history} with a separate classification-style
// output). deriveSummary() below is schema-agnostic on purpose — it tries a
// few common field names, then falls back to structural heuristics, so this
// works across differently-shaped projects without per-queue config.

const state = {
  mode: "queue", // "queue" | "session"
  project: null,
  queueId: null,
  page: 1,
  pageSize: 25,
  totalPages: 1,
  totalItems: 0,
  items: [], // raw queue-item stubs for the current page
  filtered: [], // items after client-side search filter (drives keyboard nav)
  selectedIndex: -1,
  queues: [], // full queue objects for the current project, including scoreConfigIds
  allScoreConfigs: [], // every score config defined on the current project
  scoreConfigs: [], // score configs scoped to the currently selected queue (what the form actually uses)
  previewCache: new Map(), // objectId -> { trace } | { error }
  commentExpanded: true,
  filteredMeta: [], // parallel to `filtered` — { groupKey, isGroupStart, groupLabel, skeleton }
  memberView: { active: false, query: "", items: [], totalScanned: 0 },

  // --- Sessions mode (review a whole back-and-forth, e.g. DT4) ---
  sessions: [], // session stubs for the current page
  sessionFiltered: [], // sessions after client-side domain filter (drives keyboard nav)
  sessionPage: 1,
  sessionPageSize: 15,
  sessionTotalPages: 1,
  sessionTotalItems: 0,
  sessionPreviewCache: new Map(), // sessionId -> { session, traces: [{trace,summary}], turnCount, domains: Set, memberId, created } | { error }
  selectedSessionIndex: -1,
  currentSessionId: null,
  currentSessionTraces: [], // [{trace, summary}] for the open session, oldest first
  activeTurnTraceId: null,
  turnDomainFilter: null, // active within-session domain filter, or null
  knownDomains: new Set(), // accumulated across sessions seen so far, for reference
  host: null, // Langfuse host, fetched once from /api/config — used only to build "open in Langfuse" links
  domainScan: { active: false, query: "", items: [], totalScanned: 0 }, // cross-session domain scan (mirrors memberView)
};

const el = (id) => document.getElementById(id);

function toast(msg, isError = false) {
  const t = el("toast");
  t.textContent = msg;
  t.classList.remove("hidden", "error");
  if (isError) t.classList.add("error");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.add("hidden"), 3500);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error ? JSON.stringify(body.error) : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function timeAgo(iso) {
  if (!iso) return "";
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// ---------------------------------------------------------------------------
// Schema-agnostic trace summarization
// ---------------------------------------------------------------------------

const MESSAGE_KEY_PRIORITY = ["chat_message", "message", "question", "query", "user_message", "text", "prompt", "input_text"];
const RESPONSE_KEY_PRIORITY = ["ai_response_body", "response_draft", "reply_draft", "response_text", "answer", "response_body", "output_text", "reply", "content"];
const CONTEXT_KEY_PRIORITY = ["conversation_history", "conversation", "history", "context", "prior_messages"];
const NOISY_KEY_RE = /(^id$|Id$|_id$|sid$|Sid$|token|secret|password|processingtime|^time_|participants|_history$|^history$|outcome|dry_run|dryrun|pipeline)/i;

// Some queues nest the actual reply inside an array of candidate actions,
// e.g. output.revised_action_plan.revisedactions[].response_draft, where
// each action also carries a type/action_type like "RESPOND", "ROUTE", or
// "NO_ACTION". Only a "respond"-flavored action's draft is the real DT
// response — a NO_ACTION or ROUTE entry's draft field (if present at all)
// isn't what was actually said. This walks the output tree looking for
// that shape and returns the first respond-type draft found.
const RESPONSE_DRAFT_KEYS = ["response_draft", "reply_draft", "ai_response_body", "response_text", "answer", "response_body", "output_text", "reply"];
const ACTION_TYPE_KEYS = ["type", "action_type"];

function findNestedResponseDraft(node, depth = 0) {
  if (node == null || depth > 5) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNestedResponseDraft(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof node === "object") {
    let draftKey = null;
    for (const k of RESPONSE_DRAFT_KEYS) {
      if (typeof node[k] === "string" && node[k].trim()) { draftKey = k; break; }
    }
    if (draftKey) {
      let typeVal = null;
      for (const tk of ACTION_TYPE_KEYS) {
        if (typeof node[tk] === "string") { typeVal = node[tk]; break; }
      }
      // No adjacent type marker (flat schemas like {ai_response_body, action_taken, ...})
      // — a non-empty draft there is already meaningful on its own.
      // With a type marker, only trust it when that type actually says "respond".
      if (!typeVal || /respond/i.test(typeVal)) {
        return { key: draftKey, value: node[draftKey], actionType: typeVal };
      }
    }
    for (const v of Object.values(node)) {
      const found = findNestedResponseDraft(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

// Historical conversation fields (conversation / conversation_history) come
// back as rich-text HTML pasted into a plain string, e.g.:
//   "Message 1:\nrn: <p>Hi Greg, ...</p><p><strong>...</strong></p>\nMessage 2:\n..."
// stripHtml() uses the browser's own parser to decode entities and drop tags
// (cheap enough to run on every render — no need to cache). We only ever
// read .textContent back out, never re-insert the parsed HTML, so this is
// safe even though the source is externally-authored content.
const _stripHtmlScratch = document.createElement("div");
function stripHtml(html) {
  if (!html) return "";
  _stripHtmlScratch.innerHTML = String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n");
  const text = _stripHtmlScratch.textContent || "";
  _stripHtmlScratch.innerHTML = "";
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

const MEMBER_ROLES = new Set(["member", "client", "patient", "user"]);

// Parses "Message N:\nrole: <content>" transcripts into turns. Returns null
// if the text doesn't match that shape, so callers can fall back to showing
// it as a single plain block.
function parseConversationTurns(text) {
  if (!text) return null;
  const re = /Message\s+\d+:\s*\r?\n(\w+):\s*([\s\S]*?)(?=\r?\n*Message\s+\d+:\s*\r?\n|$)/g;
  const turns = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const content = stripHtml(m[2]);
    if (content) turns.push({ role: m[1], content });
  }
  return turns.length ? turns : null;
}

function toText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

function isMessageArray(input) {
  return Array.isArray(input) && input.length > 0 && input[0] && typeof input[0] === "object" && ("content" in input[0] || "role" in input[0]);
}

function pickField(obj, priorityList) {
  if (!obj || typeof obj !== "object") return null;
  for (const k of priorityList) {
    if (typeof obj[k] === "string" && obj[k].trim()) return { key: k, value: obj[k] };
  }
  return null;
}

function longestStringField(obj, excludeKeys = []) {
  if (!obj || typeof obj !== "object") return null;
  let best = null;
  for (const [k, v] of Object.entries(obj)) {
    if (excludeKeys.includes(k)) continue;
    if (typeof v === "string" && v.trim() && v.length > (best?.value.length || 0)) best = { key: k, value: v };
  }
  return best;
}

function humanize(key) {
  return String(key)
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function collectBadges(objects, excludeKeys) {
  const badges = [];
  const seen = new Set(excludeKeys);
  for (const obj of objects) {
    if (!obj || typeof obj !== "object") continue;
    for (const [k, v] of Object.entries(obj)) {
      if (seen.has(k) || badges.length >= 6) continue;
      if (NOISY_KEY_RE.test(k)) continue;
      if (typeof v === "boolean") {
        badges.push({ label: humanize(k), value: v ? "Yes" : "No", kind: v ? "yes" : "no" });
        seen.add(k);
      } else if (typeof v === "string" && v.length > 0 && v.length <= 40 && !/\n/.test(v)) {
        badges.push({ label: humanize(k), value: v, kind: "plain" });
        seen.add(k);
      } else if (typeof v === "number") {
        badges.push({ label: humanize(k), value: String(v), kind: "plain" });
        seen.add(k);
      }
    }
  }
  return badges;
}

function deriveSummary(trace) {
  const input = trace.input;
  const output = trace.output;
  const usedKeys = new Set();

  let turns = null;
  let mainText = "", mainLabel = "Message";
  let contextText = null, contextLabel = "Context";
  let responseText = null, responseLabel = "Response";

  if (isMessageArray(input)) {
    turns = input.map((m) => ({ role: (m && m.role) || "user", content: stripHtml(toText(m && m.content)) }));
    if (output && typeof output === "object" && "content" in output) {
      turns.push({ role: output.role || "assistant", content: stripHtml(toText(output.content)), current: true });
    } else if (typeof output === "string" && output.trim()) {
      turns.push({ role: "assistant", content: stripHtml(output), current: true });
    }
    const lastUser = [...turns].reverse().find((t) => t.role !== "assistant") || turns[turns.length - 1];
    mainText = lastUser ? lastUser.content : "";
  } else {
    if (typeof input === "string") {
      mainText = stripHtml(input);
    } else if (input && typeof input === "object") {
      const picked = pickField(input, MESSAGE_KEY_PRIORITY) || longestStringField(input, CONTEXT_KEY_PRIORITY);
      if (picked) {
        mainText = stripHtml(picked.value);
        mainLabel = humanize(picked.key);
        usedKeys.add(picked.key);
      }
      const ctx = pickField(input, CONTEXT_KEY_PRIORITY);
      if (ctx) {
        contextText = ctx.value; // kept raw here — parseConversationTurns / stripHtml applied at render time
        contextLabel = humanize(ctx.key);
        usedKeys.add(ctx.key);
      }
    }

    if (output && typeof output === "object") {
      const respPicked = pickField(output, RESPONSE_KEY_PRIORITY) || findNestedResponseDraft(output);
      if (respPicked) {
        responseText = stripHtml(respPicked.value);
        // Field names vary (ai_response_body, response_draft, reply_draft,
        // ...) but they all mean the same thing to a reviewer: this is what
        // AYT actually said (or drafted) back to the member.
        responseLabel = "AYT Response";
        usedKeys.add(respPicked.key);
      }
    } else if (typeof output === "string" && output.trim()) {
      responseText = stripHtml(output);
      responseLabel = "AYT Response";
    }
  }

  const badgeSources = [];
  if (output && typeof output === "object" && !turns) badgeSources.push(output);
  if (trace.metadata && typeof trace.metadata === "object") badgeSources.push(trace.metadata);
  const badges = collectBadges(badgeSources, usedKeys);

  const previewText = (mainText || trace.name || "").toString().replace(/\s+/g, " ").trim();
  const contextTurns = contextText ? parseConversationTurns(contextText) : null;

  return { turns, mainText, mainLabel, contextText, contextTurns, contextLabel, responseText, responseLabel, badges, previewText };
}

// ---------------------------------------------------------------------------
// Bootstrapping
// ---------------------------------------------------------------------------

async function loadConfig() {
  try {
    const cfg = await api("/api/config");
    state.host = cfg.host || null;
  } catch (e) {
    state.host = null;
  }
}

function langfuseTraceUrl(trace) {
  if (!state.host || !trace?.projectId || !trace?.id) return null;
  return `${state.host.replace(/\/$/, "")}/project/${trace.projectId}/traces/${trace.id}`;
}

async function loadProjects() {
  const projects = await api("/api/projects");
  const sel = el("projectSelect");
  sel.innerHTML = "";
  if (!projects.length) {
    sel.innerHTML = '<option value="">No projects configured</option>';
    return;
  }
  sel.innerHTML = projects.map((p) => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`).join("");
  state.project = projects[0].name;
  await onProjectChange();
}

async function onProjectChange() {
  state.project = el("projectSelect").value;
  state.queueId = null;
  state.items = [];
  state.previewCache.clear();
  state.sessions = [];
  state.sessionFiltered = [];
  state.sessionPreviewCache.clear();
  state.knownDomains = new Set();
  state.selectedSessionIndex = -1;
  state.currentSessionId = null;
  state.currentSessionTraces = [];
  state.domainScan = { active: false, query: "", items: [], totalScanned: 0 };
  clearDetail();
  renderItems();

  const [queuesResp, configsResp] = await Promise.allSettled([
    api(`/api/projects/${encodeURIComponent(state.project)}/queues?limit=100`),
    api(`/api/projects/${encodeURIComponent(state.project)}/score-configs`),
  ]);

  const queueSel = el("queueSelect");
  if (queuesResp.status === "fulfilled") {
    const queues = queuesResp.value.data || queuesResp.value.queues || queuesResp.value || [];
    state.queues = Array.isArray(queues) ? queues : [];
    queueSel.innerHTML = !state.queues.length
      ? '<option value="">No queues found</option>'
      : '<option value="">Select a queue…</option>' + state.queues.map((q) => `<option value="${q.id}">${escapeHtml(q.name)}</option>`).join("");
  } else {
    state.queues = [];
    queueSel.innerHTML = '<option value="">Failed to load queues</option>';
    toast(`Could not load queues: ${queuesResp.reason.message}`, true);
  }

  state.allScoreConfigs = configsResp.status === "fulfilled"
    ? (configsResp.value.data || configsResp.value.configs || configsResp.value || [])
    : [];
  if (configsResp.status !== "fulfilled") toast(`Could not load score configs: ${configsResp.reason.message}`, true);

  // Sessions aren't scoped to a queue, so there's no scoreConfigIds subset
  // to filter by — the annotation form just shows every metric on the project.
  if (state.mode === "session") {
    state.scoreConfigs = state.allScoreConfigs;
    await loadSessions();
  }
}

// Langfuse queues each carry their own scoreConfigIds — the metric list is
// scoped per queue, not shared across the whole project. Showing every
// project-wide config in every queue's annotation form makes it easy to
// submit a score that isn't even meant for what you're reviewing.
function applyQueueScoreConfigs() {
  const queue = state.queues.find((q) => q.id === state.queueId);
  const byId = new Map(state.allScoreConfigs.map((c) => [c.id, c]));
  const ids = queue?.scoreConfigIds;

  if (Array.isArray(ids) && ids.length) {
    state.scoreConfigs = ids.map((id) => byId.get(id)).filter(Boolean);
    if (state.scoreConfigs.length < ids.length) {
      toast("Some score configs on this queue could not be found in the project's config list.", true);
    }
  } else {
    state.scoreConfigs = state.allScoreConfigs;
    if (state.allScoreConfigs.length) {
      toast("This queue has no scoreConfigIds set — showing all project metrics instead.", true);
    }
  }
}

async function onQueueChange() {
  state.queueId = el("queueSelect").value;
  state.page = 1;
  state.memberView = { active: false, query: "", items: [], totalScanned: 0 };
  el("searchBox").value = "";
  clearDetail();
  applyQueueScoreConfigs();
  if (!state.queueId) {
    state.items = [];
    renderItems();
    return;
  }
  await loadItems();
}

async function loadItems() {
  if (!state.queueId) return;
  const status = el("statusFilter").value;
  const params = new URLSearchParams({ page: String(state.page), limit: String(state.pageSize) });
  if (status) params.set("status", status);
  el("itemsList").innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const resp = await api(`/api/projects/${encodeURIComponent(state.project)}/queues/${state.queueId}/items?${params}`);
    state.items = resp.data || resp.items || (Array.isArray(resp) ? resp : []);
    if (!Array.isArray(state.items)) state.items = [];
    state.totalPages = resp.meta?.totalPages ?? 1;
    state.totalItems = resp.meta?.totalItems ?? state.items.length;
  } catch (e) {
    state.items = [];
    state.totalPages = 1;
    state.totalItems = 0;
    toast(`Could not load items: ${e.message}`, true);
  }
  renderItems();
  fetchPreviewsForCurrentPage();
}

async function changePage(delta) {
  const next = state.page + delta;
  if (next < 1 || next > state.totalPages) return;
  state.page = next;
  clearDetail();
  await loadItems();
}

// ---------------------------------------------------------------------------
// Preview fetching (batched, concurrent server-side)
// ---------------------------------------------------------------------------

async function fetchPreviewsForCurrentPage() {
  const ids = state.items.map((i) => i.objectId || i.traceId).filter((id) => id && !state.previewCache.has(id));
  if (!ids.length) return;
  try {
    const resp = await api(`/api/projects/${encodeURIComponent(state.project)}/traces/batch`, {
      method: "POST",
      body: JSON.stringify({ ids }),
    });
    for (const [id, trace] of Object.entries(resp.traces || {})) {
      if (trace && trace.__error__) {
        state.previewCache.set(id, { error: typeof trace.__error__ === "string" ? trace.__error__ : "Failed to load" });
      } else {
        state.previewCache.set(id, { trace, summary: deriveSummary(trace) });
      }
    }
  } catch (e) {
    toast(`Could not load previews: ${e.message}`, true);
  }
  renderItems();
}

// ---------------------------------------------------------------------------
// Cross-queue member lookup — grouping within one 25-item page only helps if
// that member's items happen to land on the same page. To actually "review
// everything from one member," this scans every page of the current queue
// (respecting the status filter), loads any traces not already cached, and
// filters down to matches — replacing the normal paginated view until Clear
// is pressed.
// ---------------------------------------------------------------------------

const MEMBER_SCAN_CAP = 1000; // safety cap so a huge queue can't hang the UI

async function activateMemberView(query) {
  if (!state.queueId || !query) return;
  state.memberView = { active: true, query, items: [], totalScanned: 0 };
  el("clearMemberViewBtn").classList.remove("hidden");
  el("itemsList").innerHTML = `<div class="empty-state">Scanning queue for "${escapeHtml(query)}"…</div>`;

  const status = el("statusFilter").value;
  const scanLimit = 100;
  const qs = (page) => {
    const p = new URLSearchParams({ page: String(page), limit: String(scanLimit) });
    if (status) p.set("status", status);
    return p.toString();
  };

  try {
    const first = await api(`/api/projects/${encodeURIComponent(state.project)}/queues/${state.queueId}/items?${qs(1)}`);
    const totalPages = first.meta?.totalPages ?? 1;
    let allItems = [...(first.data || [])];

    if (totalPages > 1) {
      const rest = await Promise.all(
        Array.from({ length: totalPages - 1 }, (_, i) =>
          api(`/api/projects/${encodeURIComponent(state.project)}/queues/${state.queueId}/items?${qs(i + 2)}`)
        )
      );
      rest.forEach((r) => allItems.push(...(r.data || [])));
    }

    if (allItems.length > MEMBER_SCAN_CAP) {
      toast(`Queue has ${allItems.length} items — scanning the first ${MEMBER_SCAN_CAP} only.`, true);
      allItems = allItems.slice(0, MEMBER_SCAN_CAP);
    }

    const idsToFetch = allItems.map((i) => i.objectId || i.traceId).filter((id) => id && !state.previewCache.has(id));
    if (idsToFetch.length) {
      el("itemsList").innerHTML = `<div class="empty-state">Loading ${idsToFetch.length} of ${allItems.length} traces…</div>`;
      const resp = await api(`/api/projects/${encodeURIComponent(state.project)}/traces/batch`, {
        method: "POST",
        body: JSON.stringify({ ids: idsToFetch }),
      });
      for (const [id, trace] of Object.entries(resp.traces || {})) {
        if (trace && trace.__error__) {
          state.previewCache.set(id, { error: typeof trace.__error__ === "string" ? trace.__error__ : "Failed to load" });
        } else {
          state.previewCache.set(id, { trace, summary: deriveSummary(trace) });
        }
      }
    }

    const ql = query.toLowerCase();
    const matches = allItems.filter((item) => {
      const memberKey = getMemberKey(item);
      if (memberKey && memberKey.toLowerCase() === ql) return true;
      return matchesSearch(item, query);
    });

    state.memberView.items = matches;
    state.memberView.totalScanned = allItems.length;
    clearDetail();
    renderItems();
    if (!matches.length) toast(`No matches for "${query}" across ${allItems.length} scanned items.`, true);
  } catch (e) {
    toast(`Member scan failed: ${e.message}`, true);
    state.memberView = { active: false, query: "", items: [], totalScanned: 0 };
    renderItems();
  }
}

function clearMemberView() {
  state.memberView = { active: false, query: "", items: [], totalScanned: 0 };
  el("searchBox").value = "";
  clearDetail();
  loadItems();
}

// ---------------------------------------------------------------------------
// Grouping — cluster by member_id, oldest-to-newest within each group, so a
// reviewer can go through everything from one member in chronological order.
// Only items whose trace is already cached can be grouped (we need
// trace.metadata to find a member id); anything still loading is appended,
// ungrouped, at the end until its preview arrives and a re-render sorts it
// into place.
// ---------------------------------------------------------------------------

const MEMBER_KEY_CANDIDATES = ["member_id", "memberId", "member", "user_id", "userId"];

function getMemberKey(item) {
  const cached = state.previewCache.get(item.objectId || item.traceId);
  if (!cached || !cached.trace) return null;
  const meta = cached.trace.metadata || {};
  for (const k of MEMBER_KEY_CANDIDATES) {
    if (meta[k] != null && String(meta[k]).trim()) return String(meta[k]);
  }
  if (cached.trace.userId) return String(cached.trace.userId);
  return null;
}

function getCreatedTime(item) {
  const cached = state.previewCache.get(item.objectId || item.traceId);
  const ts = cached?.trace?.timestamp;
  if (ts) return new Date(ts).getTime();
  return new Date(item.createdAt || 0).getTime();
}

// Returns { items, meta } — `items` is a flat, reordered array (grouped by
// member, oldest-first within each group, groups ordered by their earliest
// timestamp); `meta[i]` describes how to render row i (group boundary, label).
function groupAndSortItems(items) {
  const loaded = [];
  const pending = [];
  for (const item of items) {
    const objectId = item.objectId || item.traceId;
    if (state.previewCache.has(objectId)) loaded.push(item);
    else pending.push(item);
  }

  const groups = new Map(); // key -> items[]
  for (const item of loaded) {
    const key = getMemberKey(item) ?? "__none__";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const arr of groups.values()) arr.sort((a, b) => getCreatedTime(a) - getCreatedTime(b));

  const groupEntries = [...groups.entries()].map(([key, arr]) => ({
    key,
    arr,
    minTime: Math.min(...arr.map(getCreatedTime)),
  }));
  groupEntries.sort((a, b) => a.minTime - b.minTime);

  const outItems = [];
  const outMeta = [];
  for (const g of groupEntries) {
    g.arr.forEach((item, i) => {
      outItems.push(item);
      outMeta.push({
        isGroupStart: i === 0,
        groupLabel: g.key === "__none__" ? "No member ID" : `Member ${g.key}`,
        groupCount: g.arr.length,
      });
    });
  }
  pending.forEach((item) => {
    outItems.push(item);
    outMeta.push({ isGroupStart: false, skeleton: true });
  });

  return { items: outItems, meta: outMeta };
}

function matchesSearch(item, q) {
  if (!q) return true;
  q = q.toLowerCase();
  const cached = state.previewCache.get(item.objectId || item.traceId);
  const hay = [
    cached?.summary?.previewText,
    JSON.stringify(item),
    JSON.stringify(cached?.trace?.metadata || {}),
    getMemberKey(item), // covers the trace.userId fallback, which lives outside metadata
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

function renderItems() {
  const list = el("itemsList");
  const q = el("searchBox").value.trim();

  const base = state.memberView.active ? state.memberView.items : state.items;
  const matched = base.filter((i) => matchesSearch(i, q));
  const { items: ordered, meta } = groupAndSortItems(matched);
  state.filtered = ordered;
  state.filteredMeta = meta;

  if (state.memberView.active) {
    el("itemCount").textContent = `${ordered.length} match${ordered.length === 1 ? "" : "es"} (scanned ${state.memberView.totalScanned})`;
    el("pageLabel").textContent = `"${state.memberView.query}"`;
    el("prevPageBtn").classList.add("hidden");
    el("nextPageBtn").classList.add("hidden");
    el("clearMemberViewBtn").classList.remove("hidden");
  } else {
    el("itemCount").textContent = `${ordered.length} of ${state.totalItems}`;
    el("pageLabel").textContent = `page ${state.page} of ${Math.max(state.totalPages, 1)}`;
    el("prevPageBtn").classList.remove("hidden");
    el("nextPageBtn").classList.remove("hidden");
    el("prevPageBtn").disabled = state.page <= 1;
    el("nextPageBtn").disabled = state.page >= state.totalPages;
    el("clearMemberViewBtn").classList.add("hidden");
  }

  if (!ordered.length) {
    list.innerHTML = '<div class="empty-state">No items to show.</div>';
    return;
  }

  list.innerHTML = ordered
    .map((item, idx) => {
      const m = meta[idx];
      const objectId = item.objectId || item.traceId;
      const status = (item.status || "PENDING").toUpperCase();
      const cached = state.previewCache.get(objectId);
      const selected = idx === state.selectedIndex;
      const time = timeAgo(item.createdAt);

      const groupHeader = m.isGroupStart
        ? `<div class="group-header">${escapeHtml(m.groupLabel)} <span class="group-count">${m.groupCount}</span></div>`
        : "";

      if (!cached) {
        return `${groupHeader}
          <div class="item-row skeleton ${selected ? "selected" : ""}" data-idx="${idx}">
            <span class="status-dot ${status.toLowerCase()}"></span>
            <div class="item-row-body"><div class="row-preview"></div></div>
          </div>`;
      }

      const summary = cached.summary;
      const previewText = cached.error ? `⚠ ${cached.error}` : (summary?.previewText || objectId);
      // Message Index is legit context in the detail panel's badge row, but
      // it's just noise when scanning the compact list — every item has one
      // and it doesn't help tell items apart.
      const badges = (summary?.badges || []).filter((b) => !/message\s*index/i.test(b.label)).slice(0, 3);

      return `${groupHeader}
        <div class="item-row ${selected ? "selected" : ""}" data-idx="${idx}">
          <span class="status-dot ${status.toLowerCase()}"></span>
          <div class="item-row-body">
            <div class="row-preview">${escapeHtml(previewText)}</div>
            <div class="row-sub">
              ${badges.map((b) => `<span class="chip ${b.kind}">${escapeHtml(b.value)}</span>`).join("")}
              <span class="time">${time}</span>
            </div>
          </div>
        </div>`;
    })
    .join("");

  list.querySelectorAll(".item-row").forEach((rowEl) => {
    rowEl.addEventListener("click", () => selectItemByIndex(parseInt(rowEl.dataset.idx, 10)));
  });
}

// ---------------------------------------------------------------------------
// Detail panel
// ---------------------------------------------------------------------------

function clearDetail() {
  state.selectedIndex = -1;
  el("detailEmpty").classList.remove("hidden");
  el("detailContent").classList.add("hidden");
}

function moveSelection(delta) {
  if (state.mode === "session") {
    if (!state.sessionFiltered.length) return;
    const next = Math.min(Math.max(state.selectedSessionIndex + delta, 0), state.sessionFiltered.length - 1);
    selectSessionByIndex(next);
    return;
  }
  if (!state.filtered.length) return;
  const next = Math.min(Math.max(state.selectedIndex + delta, 0), state.filtered.length - 1);
  selectItemByIndex(next);
}

async function selectItemByIndex(idx) {
  const item = state.filtered[idx];
  if (!item) return;
  state.selectedIndex = idx;
  renderItems();

  const row = document.querySelector(`.item-row[data-idx="${idx}"]`);
  if (row) row.scrollIntoView({ block: "nearest" });

  el("detailEmpty").classList.add("hidden");
  el("detailContent").classList.remove("hidden");
  el("prevItemBtn").disabled = idx <= 0;
  el("nextItemBtn").disabled = idx >= state.filtered.length - 1;

  const traceId = item.objectId || item.traceId;
  const status = (item.status || "PENDING").toUpperCase();
  const statusBadge = el("itemStatusBadge");
  statusBadge.classList.remove("hidden");
  statusBadge.textContent = status;
  statusBadge.className = `badge ${status.toLowerCase()}`;

  let cached = state.previewCache.get(traceId);
  if (!cached) {
    el("headerDetails").innerHTML = '<span class="header-chip">Loading…</span>';
    el("mainContentBlock").innerHTML = '<div class="empty-state">Loading trace…</div>';
    el("contextBlock").innerHTML = "";
    el("conversationTitle").classList.add("hidden");
    el("autoBadges").innerHTML = "";
    el("existingScores").innerHTML = "";
    el("rawJson").textContent = "";
    try {
      const trace = await api(`/api/projects/${encodeURIComponent(state.project)}/traces/${traceId}`);
      cached = { trace, summary: deriveSummary(trace) };
      state.previewCache.set(traceId, cached);
      renderItems(); // fill in the list row preview now that we have it, without losing selection
    } catch (e) {
      el("mainContentBlock").innerHTML = `<div class="empty-state">Could not load trace: ${escapeHtml(e.message)}</div>`;
      renderScoreForm(item, traceId, null);
      return;
    }
  }

  if (state.filtered[state.selectedIndex] !== item) return; // selection changed while awaiting
  renderTraceDetail(cached.trace, cached.summary, item);
  renderScoreForm(item, traceId, cached.trace);
}

function renderTraceDetail(trace, summary, item) {
  el("autoBadges").innerHTML = (summary.badges || [])
    .map((b) => `<span class="chip ${b.kind}">${escapeHtml(b.label)}: ${escapeHtml(b.value)}</span>`)
    .join("");

  const mainBlock = el("mainContentBlock");
  if (summary.turns) {
    mainBlock.innerHTML = `<div class="transcript">${summary.turns
      .map(
        (t) =>
          `<div class="bubble ${t.role === "assistant" ? "assistant" : "user"} ${t.current ? "current" : ""}">` +
          `<span class="role-label">${escapeHtml(t.role)}${t.current ? " · this response" : ""}</span>` +
          `<div class="bubble-text">${escapeHtml(t.content)}</div></div>`
      )
      .join("")}</div>`;
  } else {
    let html = "";
    if (summary.mainText) {
      html += `<div class="main-callout"><span class="callout-label">${escapeHtml(summary.mainLabel)}</span>${escapeHtml(summary.mainText)}</div>`;
    }
    if (summary.responseText) {
      html += `<div class="response-card"><span class="callout-label">${escapeHtml(summary.responseLabel)}</span>${escapeHtml(summary.responseText)}</div>`;
    }
    if (!summary.mainText && !summary.responseText) {
      html = '<div class="empty-state">No recognizable message content on this trace — see raw JSON below.</div>';
    }
    mainBlock.innerHTML = html;
  }

  const contextBlock = el("contextBlock");
  const conversationTitle = el("conversationTitle");
  if (summary.contextTurns) {
    conversationTitle.classList.remove("hidden");
    conversationTitle.textContent = summary.contextLabel;
    contextBlock.innerHTML = summary.contextTurns
      .map((t) => {
        const isMember = MEMBER_ROLES.has(t.role.toLowerCase());
        return (
          `<div class="conv-turn ${isMember ? "member" : "other"}">` +
          `<span class="role-label">${escapeHtml(t.role)}</span>` +
          `<div class="conv-turn-text">${escapeHtml(t.content)}</div></div>`
        );
      })
      .join("");
  } else if (summary.contextText) {
    conversationTitle.classList.remove("hidden");
    conversationTitle.textContent = summary.contextLabel;
    contextBlock.innerHTML = `<div class="conv-turn other"><div class="conv-turn-text">${escapeHtml(stripHtml(summary.contextText))}</div></div>`;
  } else if (summary.turns) {
    // Already rendered as the primary transcript above — no separate context section needed.
    conversationTitle.classList.add("hidden");
    contextBlock.innerHTML = "";
  } else {
    conversationTitle.classList.remove("hidden");
    conversationTitle.textContent = "Conversation";
    contextBlock.innerHTML = '<div class="empty-state">No prior conversation found on this trace.</div>';
  }

  renderExistingScores(trace.scores || []);
  renderConversationDetails(trace, item);

  el("rawJson").textContent = JSON.stringify(trace, null, 2);
}

const CONV_SID_KEY_CANDIDATES = ["conversation_sid", "conversationSid", "conversation_id", "conversationId"];
const MESSAGE_SID_KEY_CANDIDATES = ["message_sid", "messageSid"];

// A trimmed, purpose-built set of identifiers a reviewer actually needs to
// look someone up elsewhere (Redash, Twilio, etc.) — not a dump of every
// metadata field (that's what the raw JSON toggle is for). Lives in the
// header, where the internal pipeline name used to sit — that name is the
// same across every item in a queue and isn't useful to a reviewer.
// Everything here except the date is click-to-copy.
function renderConversationDetails(trace, item) {
  const meta = trace.metadata || {};
  const convSid = pickField(meta, CONV_SID_KEY_CANDIDATES)?.value;
  const messageSid = pickField(meta, MESSAGE_SID_KEY_CANDIDATES)?.value;
  const memberId = getMemberKey(item);
  const traceId = trace.id || item.objectId;
  const created = trace.timestamp ? new Date(trace.timestamp).toLocaleString() : null;

  const rows = [
    { label: "Conv SID", value: convSid, copyable: true },
    { label: "Msg SID", value: messageSid, copyable: true },
    { label: "Member", value: memberId, copyable: true },
    { label: "Trace", value: traceId, copyable: true },
    { label: "Created", value: created, copyable: false },
  ].filter((r) => r.value != null && r.value !== "");

  const box = el("headerDetails");
  if (!rows.length) {
    box.innerHTML = "";
    return;
  }

  box.innerHTML = rows
    .map(
      (r) =>
        `<span class="header-chip ${r.copyable ? "copyable" : ""}" ${r.copyable ? `data-copy="${escapeHtml(String(r.value))}"` : ""} title="${r.copyable ? "Click to copy — " : ""}${escapeHtml(String(r.value))}">` +
        `${escapeHtml(r.label)}: <b>${escapeHtml(String(r.value))}</b>` +
        (r.copyable ? '<span class="copy-icon-inline">⧉</span>' : "") +
        `</span>`
    )
    .join("");

  box.querySelectorAll(".header-chip.copyable").forEach((chip) => {
    chip.addEventListener("click", () => {
      const val = chip.dataset.copy;
      navigator.clipboard
        .writeText(val)
        .then(() => toast(`Copied "${val}"`))
        .catch(() => toast("Could not copy to clipboard", true));
    });
  });
}

function renderExistingScores(scores) {
  const box = el("existingScores");
  if (!scores.length) {
    box.innerHTML = '<div class="empty-state">No scores yet.</div>';
    return;
  }
  box.innerHTML = scores
    .map((s) => `<div class="score-row"><span>${escapeHtml(s.name)}</span><span>${escapeHtml(s.stringValue ?? s.value)}${s.comment ? ` — ${escapeHtml(s.comment)}` : ""}</span></div>`)
    .join("");
}

// ---------------------------------------------------------------------------
// Score submission (compact, sticky footer)
// ---------------------------------------------------------------------------

// Builds the value control for one metric row. Every control starts on an
// explicit "Skip" state (blank for numeric, a real "— Skip —" option for
// select-based ones) so that submitting only ever sends scores the reviewer
// actually set — no ambiguity from a <select>'s always-preselected first
// option masquerading as an intentional choice.
function metricControlHtml(cfg) {
  if (cfg.dataType === "BOOLEAN") {
    return {
      html: `<select class="metric-value" data-config-id="${cfg.id}">
        <option value="">— Skip —</option>
        <option value="1">True</option>
        <option value="0">False</option>
      </select>`,
      hint: "1-2",
    };
  }
  if (cfg.dataType === "CATEGORICAL" && Array.isArray(cfg.categories)) {
    return {
      html: `<select class="metric-value" data-config-id="${cfg.id}">
        <option value="">— Skip —</option>
        ${cfg.categories.map((c) => `<option value="${c.value ?? c.label}">${escapeHtml(c.label ?? String(c.value))}</option>`).join("")}
      </select>`,
      hint: `1-${Math.min(cfg.categories.length, 9)}`,
    };
  }
  const min = cfg.minValue != null ? `min="${cfg.minValue}"` : "";
  const max = cfg.maxValue != null ? `max="${cfg.maxValue}"` : "";
  const range = cfg.minValue != null || cfg.maxValue != null ? ` ${cfg.minValue ?? "-"}–${cfg.maxValue ?? "-"}` : "";
  return {
    html: `<input class="metric-value" type="number" step="any" data-config-id="${cfg.id}" placeholder="Skip" ${min} ${max}>`,
    hint: range,
  };
}

function updateActiveMetricRow() {
  document.querySelectorAll("#scoreForm .metric-row").forEach((row) => {
    row.classList.toggle("active-row", row.dataset.configId === state.activeMetricId);
  });
}

function renderScoreForm(item, traceId, trace) {
  const box = el("scoreForm");
  if (!state.scoreConfigs.length) {
    box.innerHTML = '<div class="empty-state">No score configs found for this project. Create one in the Langfuse UI first.</div>';
    return;
  }

  state.activeMetricId = state.scoreConfigs[0].id;

  const rows = state.scoreConfigs
    .map((cfg) => {
      const { html, hint } = metricControlHtml(cfg);
      return `
        <div class="metric-row" data-config-id="${cfg.id}">
          <label>${escapeHtml(cfg.name)}${hint ? ` <span class="metric-hint">(${escapeHtml(hint)})</span>` : ""}</label>
          ${html}
        </div>`;
    })
    .join("");

  // Session-mode annotation has no queue item behind it (no queueId/itemId),
  // so there's nothing to "mark completed" or advance through — just submit
  // scores against this one turn's trace directly.
  const markCompletedHtml = item
    ? `<label><input type="checkbox" id="markCompleted" checked> Mark completed &amp; advance</label>`
    : `<span class="metric-hint">Annotating this turn directly.</span>`;

  box.innerHTML = `
    <div class="metrics-grid">${rows}</div>
    <div class="score-form-actions">
      ${markCompletedHtml}
      <span class="comment-toggle" id="commentToggle">${state.commentExpanded ? "− Hide comment" : "+ Add comment"}</span>
    </div>
    <textarea id="commentField" class="${state.commentExpanded ? "" : "hidden"}" placeholder="Notes for this annotation…"></textarea>
    <button class="submit-btn submit-btn-full" id="submitScoreBtn">Submit${state.scoreConfigs.length > 1 ? " all set metrics" : ""}</button>
  `;

  el("commentToggle").addEventListener("click", () => {
    state.commentExpanded = !state.commentExpanded;
    el("commentField").classList.toggle("hidden", !state.commentExpanded);
    el("commentToggle").textContent = state.commentExpanded ? "− Hide comment" : "+ Add comment";
    if (state.commentExpanded) el("commentField").focus();
  });

  box.querySelectorAll(".metric-value").forEach((ctl) => {
    const activate = () => { state.activeMetricId = ctl.dataset.configId; updateActiveMetricRow(); };
    ctl.addEventListener("focus", activate);
    ctl.closest(".metric-row").addEventListener("click", activate);
  });
  updateActiveMetricRow();

  el("submitScoreBtn").addEventListener("click", () => submitScore(item, traceId, trace));
}

// Digit keys 1-9 apply to whichever metric row is "active" (last clicked or
// focused; defaults to the first row). Index 0 in a select is always the
// "— Skip —" placeholder, so digit 1 maps to the first real option.
function pickValueByIndex(idx) {
  if (!state.activeMetricId) return;
  const ctl = document.querySelector(`#scoreForm .metric-value[data-config-id="${state.activeMetricId}"]`);
  if (!ctl || ctl.tagName !== "SELECT") return;
  const optIdx = idx + 1;
  if (optIdx < ctl.options.length) {
    ctl.selectedIndex = optIdx;
  }
}

function triggerSubmit() {
  const btn = el("submitScoreBtn");
  if (btn && !btn.disabled) btn.click();
}

// Reads every metric row, builds a score payload for each one the reviewer
// actually set (skips ones left blank / on "— Skip —"), and returns them —
// used by submitScore to fire one POST per answered metric.
function collectAnsweredScores(traceId, comment) {
  const answered = [];
  state.scoreConfigs.forEach((cfg) => {
    const ctl = document.querySelector(`#scoreForm .metric-value[data-config-id="${cfg.id}"]`);
    if (!ctl) return;
    const raw = ctl.value;
    if (raw === "" || raw == null) return; // skipped

    const payload = { traceId, name: cfg.name, configId: cfg.id };
    if (comment) payload.comment = comment;

    if (cfg.dataType === "CATEGORICAL") {
      payload.stringValue = ctl.options[ctl.selectedIndex].textContent;
      const numeric = Number(raw);
      payload.value = Number.isNaN(numeric) ? 0 : numeric;
    } else if (cfg.dataType === "BOOLEAN") {
      payload.value = Number(raw);
      // Langfuse's UI appears to use stringValue to determine which of the
      // True/False buttons to highlight as selected — without it, the score
      // saves correctly (and shows in list views) but the Annotate panel's
      // buttons don't visually reflect the saved value.
      payload.stringValue = payload.value === 1 ? "True" : "False";
    } else {
      payload.value = Number(raw);
    }
    answered.push({ cfg, payload });
  });
  return answered;
}

async function submitScore(item, traceId, trace) {
  const btn = el("submitScoreBtn");
  const comment = el("commentField").value.trim();
  const answered = collectAnsweredScores(traceId, comment);

  if (!answered.length) {
    toast("Set a value for at least one metric before submitting.", true);
    return;
  }

  btn.disabled = true;
  btn.textContent = "Submitting…";
  try {
    const results = await Promise.allSettled(
      answered.map(({ payload }) =>
        api(`/api/projects/${encodeURIComponent(state.project)}/scores`, { method: "POST", body: JSON.stringify(payload) })
      )
    );
    const failed = results
      .map((r, i) => ({ r, cfg: answered[i].cfg }))
      .filter(({ r }) => r.status === "rejected");

    if (failed.length) {
      toast(
        `${answered.length - failed.length} of ${answered.length} metrics saved — failed: ${failed
          .map((f) => f.cfg.name)
          .join(", ")} (${failed[0].r.reason.message})`,
        true
      );
    }

    // Langfuse's trace-level "Comments" panel is a separate resource from a
    // score's own comment field — post to both so the note shows up in
    // either place a reviewer might look. Only once per submit, regardless
    // of how many metrics were scored.
    if (comment && trace?.projectId) {
      await api(`/api/projects/${encodeURIComponent(state.project)}/comments`, {
        method: "POST",
        body: JSON.stringify({
          projectId: trace.projectId,
          objectType: "TRACE",
          objectId: traceId,
          content: comment,
        }),
      }).catch((e) => toast(`Scores saved, but the trace comment could not be posted: ${e.message}`, true));
    } else if (comment && !trace?.projectId) {
      toast("Scores saved with a comment, but couldn't post to Langfuse's Comments panel — trace projectId was unavailable.", true);
    }

    const markCompletedCtl = document.getElementById("markCompleted");
    const markCompleted = !!(markCompletedCtl && markCompletedCtl.checked);
    if (markCompleted && item) {
      const itemId = item.id || item.itemId;
      await api(`/api/projects/${encodeURIComponent(state.project)}/queues/${state.queueId}/items/${itemId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "COMPLETED" }),
      }).catch((e) => toast(`Scores saved, but could not update item status: ${e.message}`, true));
      item.status = "COMPLETED";
    }

    if (!failed.length) {
      toast(`${answered.length} metric${answered.length === 1 ? "" : "s"} submitted.`);
    }
    el("commentField").value = "";

    if (markCompleted && item) {
      advanceAfterCompletion();
    } else if (item) {
      renderItems();
    } else {
      await refreshTraceInSession(traceId);
    }
  } catch (e) {
    toast(`Failed to submit: ${e.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = `Submit${state.scoreConfigs.length > 1 ? " all set metrics" : ""}`;
  }
}

function advanceAfterCompletion() {
  const hidingCompleted = el("statusFilter").value === "PENDING";
  const currentIdx = state.selectedIndex;

  if (hidingCompleted) {
    // The just-completed item drops out of the pending view entirely.
    const completedId = state.filtered[currentIdx]?.id;
    state.items = state.items.filter((i) => (i.id || i.itemId) !== completedId);
    renderItems();
    if (state.filtered.length) {
      selectItemByIndex(Math.min(currentIdx, state.filtered.length - 1));
    } else {
      clearDetail();
      toast("All pending items on this page are done — try the next page.");
    }
  } else {
    renderItems();
    const nextIdx = Math.min(currentIdx + 1, state.filtered.length - 1);
    if (nextIdx !== currentIdx) selectItemByIndex(nextIdx);
  }
}

// ---------------------------------------------------------------------------
// Sessions mode — review every interaction (trace) in a session in order,
// mapping input.user_message -> Member and output.content -> Digital Twin,
// with domain filtering (both across sessions and within one open session),
// per-turn annotate/comment, and a link out to the native Langfuse trace
// page (bookmarking isn't writable via the public API — see below).
// ---------------------------------------------------------------------------

function getDomainsCalled(trace) {
  const out = trace?.output;
  const candidates = [out?.data?.domains_called, out?.domains_called, trace?.metadata?.domains_called];
  for (const c of candidates) {
    if (Array.isArray(c)) return [...new Set(c.filter((d) => typeof d === "string" && d.trim()))];
  }
  return [];
}

function getSessionMemberId(preview) {
  const s = preview.session;
  if (s && s.userId) return String(s.userId);
  const first = preview.traces?.[0]?.trace;
  if (first) {
    const meta = first.metadata || {};
    for (const k of MEMBER_KEY_CANDIDATES) {
      if (meta[k] != null && String(meta[k]).trim()) return String(meta[k]);
    }
    if (first.userId) return String(first.userId);
  }
  return null;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function setMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  el("modeQueueBtn").classList.toggle("active", mode === "queue");
  el("modeSessionBtn").classList.toggle("active", mode === "session");
  el("queueSelect").classList.toggle("hidden", mode === "session");
  el("statusFilter").classList.toggle("hidden", mode === "session");
  el("searchBox").classList.toggle("hidden", mode === "session");
  el("domainFilterBox").classList.toggle("hidden", mode !== "session");
  el("clearMemberViewBtn").classList.add("hidden");
  clearDetail();

  if (mode === "session") {
    state.selectedSessionIndex = -1;
    state.sessionPage = 1;
    state.domainScan = { active: false, query: "", items: [], totalScanned: 0 };
    el("domainFilterBox").value = "";
    state.scoreConfigs = state.allScoreConfigs;
    loadSessions();
  } else {
    state.selectedIndex = -1;
    if (state.queueId) loadItems(); else renderItems();
  }
}

async function loadSessions() {
  el("itemsList").innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const params = new URLSearchParams({ page: String(state.sessionPage), limit: String(state.sessionPageSize) });
    const resp = await api(`/api/projects/${encodeURIComponent(state.project)}/sessions?${params}`);
    const sessions = resp.data || resp.sessions || (Array.isArray(resp) ? resp : []);
    state.sessions = Array.isArray(sessions) ? sessions : [];
    state.sessionTotalPages = resp.meta?.totalPages ?? 1;
    state.sessionTotalItems = resp.meta?.totalItems ?? state.sessions.length;
  } catch (e) {
    state.sessions = [];
    state.sessionTotalPages = 1;
    state.sessionTotalItems = 0;
    toast(`Could not load sessions: ${e.message}`, true);
  }
  renderSessionRows();
  fetchSessionPreviews(state.sessions.map((s) => s.id).filter(Boolean));
}

async function changeSessionPage(delta) {
  const next = state.sessionPage + delta;
  if (next < 1 || next > state.sessionTotalPages) return;
  state.sessionPage = next;
  clearDetail();
  await loadSessions();
}

const SESSION_FETCH_CONCURRENCY = 6;

// Langfuse's session-list endpoint only returns stubs (id, timestamps) — to
// show a turn count, member id, and domain chips per row we fetch each
// session's full detail (which server.py assembles into a `traces` array,
// falling back to traces-by-sessionId + batch fetch if this self-hosted
// instance doesn't expose an embedded-traces detail endpoint).
async function fetchSessionPreviews(sessionIds) {
  const toFetch = sessionIds.filter((id) => id && !state.sessionPreviewCache.has(id));
  if (!toFetch.length) return;
  await mapWithConcurrency(toFetch, SESSION_FETCH_CONCURRENCY, async (id) => {
    try {
      const resp = await api(`/api/projects/${encodeURIComponent(state.project)}/sessions/${encodeURIComponent(id)}`);
      const traces = (resp.traces || []).map((trace) => ({ trace, summary: deriveSummary(trace) }));
      traces.sort((a, b) => new Date(a.trace.timestamp || 0) - new Date(b.trace.timestamp || 0));
      const domains = new Set();
      traces.forEach((t) => getDomainsCalled(t.trace).forEach((d) => domains.add(d)));
      domains.forEach((d) => state.knownDomains.add(d));
      const preview = {
        session: resp.session,
        traces,
        turnCount: traces.length,
        domains,
        memberId: null,
        created: traces[0]?.trace?.timestamp || resp.session?.createdAt || null,
      };
      preview.memberId = getSessionMemberId(preview);
      state.sessionPreviewCache.set(id, preview);
    } catch (e) {
      state.sessionPreviewCache.set(id, { error: e.message });
    }
  });
  renderSessionRows();
}

function matchesDomainQuick(preview, q) {
  if (!q) return true;
  if (!preview || preview.error) return false;
  const ql = q.toLowerCase();
  for (const d of preview.domains) {
    if (d.toLowerCase().includes(ql)) return true;
  }
  return false;
}

function renderSessionRows() {
  const list = el("itemsList");
  const q = el("domainFilterBox").value.trim();

  const base = state.domainScan.active ? state.domainScan.items : state.sessions;
  const filtered = state.domainScan.active
    ? base
    : base.filter((s) => matchesDomainQuick(state.sessionPreviewCache.get(s.id), q));
  state.sessionFiltered = filtered;

  if (state.domainScan.active) {
    el("itemCount").textContent = `${filtered.length} match${filtered.length === 1 ? "" : "es"} (scanned ${state.domainScan.totalScanned})`;
    el("pageLabel").textContent = `"${state.domainScan.query}"`;
    el("prevPageBtn").classList.add("hidden");
    el("nextPageBtn").classList.add("hidden");
    el("clearMemberViewBtn").classList.remove("hidden");
  } else {
    el("itemCount").textContent = `${filtered.length} of ${state.sessionTotalItems}`;
    el("pageLabel").textContent = `page ${state.sessionPage} of ${Math.max(state.sessionTotalPages, 1)}`;
    el("prevPageBtn").classList.remove("hidden");
    el("nextPageBtn").classList.remove("hidden");
    el("prevPageBtn").disabled = state.sessionPage <= 1;
    el("nextPageBtn").disabled = state.sessionPage >= state.sessionTotalPages;
    el("clearMemberViewBtn").classList.add("hidden");
  }

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-state">No sessions to show.</div>';
    return;
  }

  list.innerHTML = filtered
    .map((s, idx) => {
      const preview = state.sessionPreviewCache.get(s.id);
      const selected = idx === state.selectedSessionIndex;

      if (!preview) {
        return `<div class="item-row skeleton ${selected ? "selected" : ""}" data-idx="${idx}">
          <div class="item-row-body"><div class="row-preview"></div></div>
        </div>`;
      }
      if (preview.error) {
        return `<div class="item-row ${selected ? "selected" : ""}" data-idx="${idx}">
          <div class="item-row-body"><div class="row-preview">⚠ ${escapeHtml(preview.error)}</div></div>
        </div>`;
      }

      const label = preview.memberId ? `Member ${preview.memberId}` : `Session ${String(s.id).slice(0, 8)}…`;
      const time = timeAgo(preview.created);
      const domainChips = [...preview.domains]
        .slice(0, 3)
        .map((d) => `<span class="chip">${escapeHtml(d)}</span>`)
        .join("");

      return `<div class="item-row ${selected ? "selected" : ""}" data-idx="${idx}">
        <div class="item-row-body">
          <div class="row-preview">${escapeHtml(label)}</div>
          <div class="row-sub">
            <span class="chip">${preview.turnCount} turn${preview.turnCount === 1 ? "" : "s"}</span>
            <span class="session-row-domains">${domainChips}</span>
            <span class="time">${time}</span>
          </div>
        </div>
      </div>`;
    })
    .join("");

  list.querySelectorAll(".item-row").forEach((rowEl) => {
    rowEl.addEventListener("click", () => selectSessionByIndex(parseInt(rowEl.dataset.idx, 10)));
  });
}

const DOMAIN_SCAN_CAP = 500;

async function activateDomainScan(query) {
  if (!query) return;
  state.domainScan = { active: true, query, items: [], totalScanned: 0 };
  el("clearMemberViewBtn").classList.remove("hidden");
  el("itemsList").innerHTML = `<div class="empty-state">Scanning sessions for "${escapeHtml(query)}"…</div>`;

  try {
    const first = await api(`/api/projects/${encodeURIComponent(state.project)}/sessions?page=1&limit=100`);
    const totalPages = first.meta?.totalPages ?? 1;
    let allSessions = [...(first.data || [])];

    if (totalPages > 1) {
      const rest = await Promise.all(
        Array.from({ length: totalPages - 1 }, (_, i) =>
          api(`/api/projects/${encodeURIComponent(state.project)}/sessions?page=${i + 2}&limit=100`)
        )
      );
      rest.forEach((r) => allSessions.push(...(r.data || [])));
    }

    if (allSessions.length > DOMAIN_SCAN_CAP) {
      toast(`${allSessions.length} sessions found — scanning the first ${DOMAIN_SCAN_CAP} only.`, true);
      allSessions = allSessions.slice(0, DOMAIN_SCAN_CAP);
    }

    el("itemsList").innerHTML = `<div class="empty-state">Loading ${allSessions.length} sessions…</div>`;
    await fetchSessionPreviews(allSessions.map((s) => s.id).filter(Boolean));

    const matches = allSessions.filter((s) => matchesDomainQuick(state.sessionPreviewCache.get(s.id), query));
    state.domainScan.items = matches;
    state.domainScan.totalScanned = allSessions.length;
    clearDetail();
    renderSessionRows();
    if (!matches.length) toast(`No sessions found touching domain "${query}" across ${allSessions.length} scanned.`, true);
  } catch (e) {
    toast(`Domain scan failed: ${e.message}`, true);
    state.domainScan = { active: false, query: "", items: [], totalScanned: 0 };
    renderSessionRows();
  }
}

function clearDomainScan() {
  state.domainScan = { active: false, query: "", items: [], totalScanned: 0 };
  el("domainFilterBox").value = "";
  clearDetail();
  loadSessions();
}

async function selectSessionByIndex(idx) {
  const stub = state.sessionFiltered[idx];
  if (!stub) return;
  state.selectedSessionIndex = idx;
  renderSessionRows();

  const row = document.querySelector(`.item-row[data-idx="${idx}"]`);
  if (row) row.scrollIntoView({ block: "nearest" });

  el("detailEmpty").classList.add("hidden");
  el("detailContent").classList.remove("hidden");
  el("prevItemBtn").disabled = idx <= 0;
  el("nextItemBtn").disabled = idx >= state.sessionFiltered.length - 1;

  let preview = state.sessionPreviewCache.get(stub.id);
  if (!preview) {
    el("headerDetails").innerHTML = '<span class="header-chip">Loading…</span>';
    await fetchSessionPreviews([stub.id]);
    preview = state.sessionPreviewCache.get(stub.id);
  }
  if (state.sessionFiltered[state.selectedSessionIndex] !== stub) return; // selection changed while awaiting
  if (!preview || preview.error) {
    toast(`Could not load session: ${preview?.error || "unknown error"}`, true);
    return;
  }

  state.currentSessionId = stub.id;
  state.currentSessionTraces = preview.traces;
  state.activeTurnTraceId = null;
  state.turnDomainFilter = null;
  renderSessionDetail(stub, preview);
}

function renderSessionDetail(stub, preview) {
  el("itemStatusBadge").classList.add("hidden");

  const created = preview.created ? new Date(preview.created).toLocaleString() : null;
  const rows = [
    { label: "Session", value: stub.id, copyable: true },
    { label: "Member", value: preview.memberId, copyable: true },
    { label: "Traces", value: String(preview.turnCount), copyable: false },
    { label: "Created", value: created, copyable: false },
  ].filter((r) => r.value != null && r.value !== "");

  const box = el("headerDetails");
  box.innerHTML = rows
    .map(
      (r) =>
        `<span class="header-chip ${r.copyable ? "copyable" : ""}" ${r.copyable ? `data-copy="${escapeHtml(String(r.value))}"` : ""} title="${r.copyable ? "Click to copy — " : ""}${escapeHtml(String(r.value))}">` +
        `${escapeHtml(r.label)}: <b>${escapeHtml(String(r.value))}</b>` +
        (r.copyable ? '<span class="copy-icon-inline">⧉</span>' : "") +
        `</span>`
    )
    .join("");
  box.querySelectorAll(".header-chip.copyable").forEach((chip) => {
    chip.addEventListener("click", () => {
      const val = chip.dataset.copy;
      navigator.clipboard.writeText(val).then(() => toast(`Copied "${val}"`)).catch(() => toast("Could not copy to clipboard", true));
    });
  });

  el("mainContentBlock").innerHTML = "";
  el("conversationTitle").classList.remove("hidden");
  el("conversationTitle").textContent = `Interactions (${preview.turnCount})`;
  el("autoBadges").innerHTML = "";
  el("rawJson").textContent = JSON.stringify({ session: preview.session, traces: preview.traces.map((t) => t.trace) }, null, 2);

  renderTurnDomainFilterBar(preview.domains);
  renderSessionTurns();

  el("existingScores").innerHTML = '<div class="empty-state">Click an interaction to see its scores.</div>';
  el("scoreForm").innerHTML = '<div class="empty-state">Click an interaction on the left to annotate it.</div>';
}

function renderTurnDomainFilterBar(domains) {
  const bar = el("turnDomainFilterBar");
  const list = [...domains];
  if (!list.length) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = list
    .map((d) => `<span class="domain-filter-chip ${state.turnDomainFilter === d ? "active" : ""}" data-domain="${escapeHtml(d)}">${escapeHtml(d)}</span>`)
    .join("");
  bar.querySelectorAll(".domain-filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const d = chip.dataset.domain;
      state.turnDomainFilter = state.turnDomainFilter === d ? null : d;
      renderTurnDomainFilterBar(domains);
      renderSessionTurns();
    });
  });
}

function renderSessionTurns() {
  const box = el("contextBlock");
  if (!state.currentSessionTraces.length) {
    box.innerHTML = '<div class="empty-state">No interactions found in this session.</div>';
    return;
  }

  box.innerHTML = state.currentSessionTraces
    .map(({ trace, summary }, idx) => {
      const domains = getDomainsCalled(trace);
      const matchesFilter = !state.turnDomainFilter || domains.includes(state.turnDomainFilter);
      const isActive = trace.id === state.activeTurnTraceId;
      const memberText = summary.mainText || "(DT-initiated — no member message on this turn)";
      const dtText = summary.responseText || "(no response found)";
      const time = trace.timestamp ? new Date(trace.timestamp).toLocaleTimeString() : "";
      const openUrl = langfuseTraceUrl(trace);
      // Langfuse's public API confirmed-rejects writes to `bookmarked`
      // (MethodNotAllowedError) on this instance — rather than a button
      // that can never work, link straight to the trace in native Langfuse,
      // where bookmarking (and anything else the public API doesn't cover)
      // works normally.
      const openLinkHtml = openUrl
        ? `<a class="open-in-langfuse" href="${escapeHtml(openUrl)}" target="_blank" rel="noopener" title="Open this trace in Langfuse">Open in Langfuse ↗</a>`
        : "";

      return `
        <div class="session-turn-pair ${isActive ? "active-turn" : ""} ${matchesFilter ? "" : "dimmed"}" data-trace-id="${escapeHtml(trace.id)}">
          <div class="session-turn-meta">
            <span class="turn-index">Turn ${idx + 1}</span>
            <span>${escapeHtml(time)}</span>
            ${domains.map((d) => `<span class="domain-chip">${escapeHtml(d)}</span>`).join("")}
            ${openLinkHtml}
          </div>
          <div class="conv-turn member"><span class="role-label">Member</span><div class="conv-turn-text">${escapeHtml(memberText)}</div></div>
          <div class="conv-turn other"><span class="role-label">Digital Twin</span><div class="conv-turn-text">${escapeHtml(dtText)}</div></div>
        </div>`;
    })
    .join("");

  box.querySelectorAll(".session-turn-pair").forEach((pairEl) => {
    pairEl.addEventListener("click", (e) => {
      if (e.target.closest(".open-in-langfuse")) return;
      selectTurn(pairEl.dataset.traceId);
    });
  });
}

function selectTurn(traceId) {
  state.activeTurnTraceId = traceId;
  renderSessionTurns();
  const entry = state.currentSessionTraces.find((t) => t.trace.id === traceId);
  if (!entry) return;
  renderExistingScores(entry.trace.scores || []);
  renderScoreForm(null, traceId, entry.trace);
}

// After a score submits in session mode there's no queue item to refetch —
// re-pull just this one trace so "Existing scores" reflects what was just
// saved without reloading the whole session.
async function refreshTraceInSession(traceId) {
  try {
    const trace = await api(`/api/projects/${encodeURIComponent(state.project)}/traces/${traceId}`);
    const idx = state.currentSessionTraces.findIndex((t) => t.trace.id === traceId);
    if (idx !== -1) state.currentSessionTraces[idx] = { trace, summary: deriveSummary(trace) };
    renderExistingScores(trace.scores || []);
    renderSessionTurns();
  } catch (e) {
    // Non-fatal — the score itself already saved successfully.
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

function openShortcuts() { el("shortcutsModal").classList.remove("hidden"); }
function closeShortcuts() { el("shortcutsModal").classList.add("hidden"); }

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeShortcuts(); return; }

  const tag = document.activeElement.tagName;
  const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    triggerSubmit();
    return;
  }

  if (isTyping) return;

  if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); moveSelection(1); }
  else if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); moveSelection(-1); }
  else if (/^[1-9]$/.test(e.key)) { pickValueByIndex(parseInt(e.key, 10) - 1); }
});

// ---------------------------------------------------------------------------
// Wire up events
// ---------------------------------------------------------------------------

el("projectSelect").addEventListener("change", onProjectChange);
el("queueSelect").addEventListener("change", onQueueChange);
el("statusFilter").addEventListener("change", () => {
  state.page = 1;
  if (state.memberView.active) { clearMemberView(); } else { loadItems(); }
});
el("searchBox").addEventListener("input", () => { if (!state.memberView.active) renderItems(); });
el("searchBox").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const q = el("searchBox").value.trim();
  if (q) activateMemberView(q);
  else if (state.memberView.active) clearMemberView();
});
el("modeQueueBtn").addEventListener("click", () => setMode("queue"));
el("modeSessionBtn").addEventListener("click", () => setMode("session"));
el("domainFilterBox").addEventListener("input", () => { if (!state.domainScan.active) renderSessionRows(); });
el("domainFilterBox").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const q = el("domainFilterBox").value.trim();
  if (q) activateDomainScan(q);
  else if (state.domainScan.active) clearDomainScan();
});
el("clearMemberViewBtn").addEventListener("click", () => {
  if (state.mode === "session") clearDomainScan(); else clearMemberView();
});
el("refreshBtn").addEventListener("click", () => {
  if (state.mode === "session") { loadSessions(); }
  else { (state.queueId ? loadItems() : onProjectChange()); }
});
el("prevPageBtn").addEventListener("click", () => (state.mode === "session" ? changeSessionPage(-1) : changePage(-1)));
el("nextPageBtn").addEventListener("click", () => (state.mode === "session" ? changeSessionPage(1) : changePage(1)));
el("prevItemBtn").addEventListener("click", () => moveSelection(-1));
el("nextItemBtn").addEventListener("click", () => moveSelection(1));
el("shortcutsBtn").addEventListener("click", openShortcuts);
el("closeShortcuts").addEventListener("click", closeShortcuts);
el("shortcutsModal").addEventListener("click", (e) => { if (e.target.id === "shortcutsModal") closeShortcuts(); });

loadConfig();
loadProjects().catch((e) => toast(`Startup failed: ${e.message}`, true));
