// ChatRoom — the one public room.
// A Cloudflare Durable Object. It keeps, in memory and in its storage:
//   * every live WebSocket connection (who is online)
//   * the message history (up to 1,000 messages; the last 100 are sent on join)
// There is no login and no private chat: every message is broadcast to everyone.

const MAX_STORED_MESSAGES = 1000;
const HISTORY_ON_JOIN = 100;
const MAX_TEXT_LENGTH = 2000;
// Total media storage in the Durable Object, about 900 MB.
// No R2 bucket is used, so the app runs on the Workers Free plan
// with no payment method needed.
const MAX_TOTAL_MEDIA_BYTES = 900 * 1024 * 1024;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function extensionOf(filename) {
  const parts = String(filename || "").split(".");
  return parts.length > 1 ? parts.pop().toLowerCase() : "";
}

function cleanUsername(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ");
}

function isValidUsername(name) {
  return name.length >= 2 && name.length <= 20 && /^[A-Za-z0-9 _.\-]+$/.test(name);
}

function systemMessage(text) {
  return {
    id: crypto.randomUUID(),
    type: "system",
    text,
    ts: Date.now(),
  };
}

export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // Map<WebSocket, { id, username }>
    this.sessions = new Map();
    this.messages = [];
    // Load saved history before handling any request.
    this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get("messages");
      if (Array.isArray(saved)) {
        this.messages = saved.slice(-MAX_STORED_MESSAGES);
        await this.cleanupTestMessages();
      }
      // After a hibernation wake, rebuild EVERY live session from the
      // attachments stamped on the sockets — not just the one that spoke.
      // Otherwise presence, broadcasts and the duplicate-username check
      // would miss users whose sockets have not woken yet.
      try {
        for (const ws of this.state.getWebSockets()) {
          try {
            const a = ws.deserializeAttachment();
            if (a && a.id) this.sessions.set(ws, { id: a.id, username: a.username || null });
          } catch { /* a socket with no attachment is a fresh join */ }
        }
      } catch { /* getWebSockets is unavailable in some runtimes */ }
    });
  }

  // One-time cleanup (2026-12-03): drop anything left by my diagnostic
  // test accounts (usernames starting "muse_") — test joins, test
  // messages, and test reactions on real messages — and save the cleaned
  // list back. Real user messages (e.g. "hi", "xzjc joined the room")
  // are kept. Runs on load and on every join, because a warm Durable
  // Object does not re-run its constructor.
  async cleanupTestMessages() {
    const isTest = (m) => {
      if (!m) return false;
      if (typeof m.username === "string" && m.username.startsWith("muse_")) return true;
      if (m.type === "system") {
        return ["muse_test", "muse_check", "muse_postfix", "muse_cloud", "muse_diag", "muse_ig", "muse_cleanup"].some(
          (p) => String(m.text || "").startsWith(p)
        );
      }
      return false;
    };
    let changed = false;
    const cleaned = this.messages.filter((m) => {
      if (isTest(m)) { changed = true; return false; }
      return true;
    });
    for (const m of cleaned) {
      if (m && m.reactions) {
        for (const emoji of Object.keys(m.reactions)) {
          const kept = (m.reactions[emoji] || []).filter((u) => !String(u).startsWith("muse_"));
          if (kept.length !== (m.reactions[emoji] || []).length) changed = true;
          if (kept.length === 0) delete m.reactions[emoji];
          else m.reactions[emoji] = kept;
        }
      }
    }
    if (changed) {
      this.messages = cleaned;
      await this.state.storage.put("messages", this.messages);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Media uploads and downloads go through the Durable Object too,
    // so files live in its own storage (no R2). These are plain HTTP
    // requests, handled before the WebSocket upgrade check below.
    if (request.method === "POST" && url.pathname === "/upload") {
      return this.handleUpload(request);
    }
    if (request.method === "GET" && url.pathname.startsWith("/media/")) {
      return this.handleMedia(url.pathname.slice("/media/".length));
    }

    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("This is a WebSocket room. Connect with a WebSocket client.", {
        status: 426,
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server);

    // A fresh socket has no username yet; it joins by sending { type: "join" }.
    // Store the session on the socket itself as well as in memory: when
    // the object hibernates, the in-memory Map is discarded, but the
    // attachment survives on the socket and lets us rebuild the session.
    const session = { id: crypto.randomUUID(), username: null };
    this.sessions.set(server, session);
    try {
      server.serializeAttachment({ id: session.id, username: null });
    } catch {
      // Attachments are best-effort; the in-memory session still works
      // until the object hibernates.
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  // Rebuild a session for a socket after hibernation wiped the in-memory
  // Map. Returns null when the socket carries no attachment.
  restoreSession(ws) {
    try {
      const attachment = ws.deserializeAttachment();
      if (attachment && typeof attachment.id === "string" && attachment.id) {
        const session = {
          id: attachment.id,
          username: typeof attachment.username === "string" ? attachment.username : null,
        };
        this.sessions.set(ws, session);
        return session;
      }
    } catch {
      // No usable attachment on this socket.
    }
    return null;
  }

  async webSocketMessage(ws, raw) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      this.send(ws, { type: "error", message: "That message was not valid JSON." });
      return;
    }

    // The object may have hibernated since this socket last spoke: the
    // in-memory Map is then rebuilt empty, and without restoring the
    // session this message would be silently dropped.
    let session = this.sessions.get(ws);
    if (!session) session = this.restoreSession(ws);
    if (!session) {
      // No session and no attachment: only a join may create one.
      if (data.type !== "join") return;
      session = { id: crypto.randomUUID(), username: null };
      this.sessions.set(ws, session);
      try {
        ws.serializeAttachment({ id: session.id, username: null });
      } catch {}
    }

    // Await every handler: with WebSocket hibernation, un-awaited async
    // work (saving history, broadcasting presence) can be cut off when
    // the object hibernates, which closed the socket before "joined"
    // reached the browser and left it stuck on "Joining…".
    switch (data.type) {
      case "join":
        await this.handleJoin(ws, session, data);
        break;
      case "chat":
        if (session.username) await this.handleChat(ws, session, data);
        break;
      case "typing":
        if (session.username) {
          this.broadcast(
            { type: "typing", username: session.username, typing: data.typing === true },
            ws
          );
        }
        break;
      case "react":
        if (session.username) await this.handleReact(ws, session, data);
        break;
      case "delete":
        if (session.username) await this.handleDelete(ws, session, data);
        break;
      case "ping":
        this.send(ws, { type: "pong" });
        break;
      default:
        break;
    }
  }

  async webSocketClose(ws) {
    await this.handleLeave(ws);
  }

  async webSocketError(ws) {
    await this.handleLeave(ws);
  }

  // ---- join / leave -------------------------------------------------------

  async handleJoin(ws, session, data) {
    const username = cleanUsername(data.username);

    if (!isValidUsername(username)) {
      this.send(ws, {
        type: "join_error",
        message: "Pick a username between 2 and 20 characters — letters, numbers, spaces, _ . - only.",
      });
      return;
    }

    const taken = [...this.sessions.values()].some(
      (s) => s.username && s.username.toLowerCase() === username.toLowerCase()
    );
    if (taken) {
      this.send(ws, {
        type: "join_error",
        message: `"${username}" is already online. Pick a different username.`,
      });
      return;
    }

    session.username = username;
    // Remember the username on the socket so the session survives
    // hibernation with the name attached.
    try {
      ws.serializeAttachment({ id: session.id, username });
    } catch {}

    // Clean any test-account leftovers before sending history, so the
    // next person to join sees a clean room even if the object stayed warm.
    await this.cleanupTestMessages();

    // Send this person their own confirmation + the recent history first.
    this.send(ws, { type: "joined", username, sessionId: session.id });
    this.send(ws, {
      type: "history",
      messages: this.messages.slice(-HISTORY_ON_JOIN),
    });

    this.broadcastPresence();
    await this.addSystemMessage(`${username} joined the room`);
  }

  async handleLeave(ws) {
    let session = this.sessions.get(ws);
    if (!session) session = this.restoreSession(ws);
    if (!session) return;
    this.sessions.delete(ws);
    if (session.username) {
      this.broadcastPresence();
      await this.addSystemMessage(`${session.username} left the room`);
    }
  }

  // ---- messages -----------------------------------------------------------

  async handleChat(ws, session, data) {
    const text = typeof data.text === "string" ? data.text.trim() : "";
    const media = data.media && typeof data.media === "object" ? data.media : null;

    if (!text && !media) return;
    if (text.length > MAX_TEXT_LENGTH) {
      this.send(ws, { type: "error", message: "That message is too long (2,000 characters max)." });
      return;
    }
    if (media) {
      if (typeof media.url !== "string" || !media.url.startsWith("/media/")) return;
      if (typeof media.name !== "string" || typeof media.size !== "number") return;
    }

    // Replies were removed from the app: a reply reference an old client
    // sends is ignored and never stored or broadcast.
    const message = {
      id: crypto.randomUUID(),
      type: "chat",
      username: session.username,
      senderId: session.id,
      text,
      media,
      reactions: {},
      ts: Date.now(),
    };

    this.messages.push(message);
    if (this.messages.length > MAX_STORED_MESSAGES) {
      this.messages = this.messages.slice(-MAX_STORED_MESSAGES);
    }
    await this.save();
    this.broadcast({ type: "message", message });
  }

  async handleReact(ws, session, data) {
    const message = this.messages.find((m) => m.id === data.messageId);
    if (!message || message.type !== "chat") return;
    const emoji = typeof data.emoji === "string" ? data.emoji : "";
    if (!emoji || [...emoji].length > 2) return;

    const list = message.reactions[emoji] || [];
    const i = list.indexOf(session.username);
    if (i >= 0) list.splice(i, 1);
    else list.push(session.username);
    if (list.length === 0) delete message.reactions[emoji];
    else message.reactions[emoji] = list;

    await this.save();
    this.broadcast({ type: "reaction", messageId: message.id, reactions: message.reactions });
  }

  async handleDelete(ws, session, data) {
    const index = this.messages.findIndex((m) => m.id === data.messageId);
    if (index < 0) return;
    const message = this.messages[index];
    // Only the person who sent it can delete it.
    if (message.senderId !== session.id) {
      this.send(ws, { type: "error", message: "You can only delete your own messages." });
      return;
    }
    this.messages.splice(index, 1);
    await this.save();
    // If the deleted message had a file attached, delete the file too
    // so media storage does not fill up with files nobody can see.
    if (message.media && typeof message.media.url === "string") {
      await this.deleteMediaForUrl(message.media.url);
    }
    this.broadcast({ type: "delete", messageId: data.messageId });
  }

  // ---- media (stored in this Durable Object, no R2) -----------------------

  async handleUpload(request) {
    const name = request.headers.get("x-file-name") || "file";
    const type = request.headers.get("x-file-type") || "application/octet-stream";
    let bytes;
    try {
      bytes = await request.arrayBuffer();
    } catch {
      return json({ error: "Could not read the upload. Try again." }, 400);
    }
    const size = bytes.byteLength;
    if (size === 0) return json({ error: "That file is empty." }, 400);

    const index = (await this.state.storage.get("media_index")) || [];
    const total = index.reduce((sum, entry) => sum + (entry.size || 0), 0);
    if (total + size > MAX_TOTAL_MEDIA_BYTES) {
      return json(
        { error: "Media storage is full (about 900 MB). Delete some older files and try again." },
        413
      );
    }

    const ext = extensionOf(name);
    const id = `${crypto.randomUUID()}${ext ? `.${ext}` : ""}`;
    const ts = Date.now();

    await this.state.storage.put(`media:${id}:meta`, { name, type, size, ts });
    await this.state.storage.put(`media:${id}:data`, bytes);
    index.push({ id, size, ts });
    await this.state.storage.put("media_index", index);

    return json({ id, url: `/media/${id}`, name, size, type });
  }

  async handleMedia(id) {
    // Only allow the ids we generate: a UUID, optionally with an extension.
    if (!/^[A-Za-z0-9][A-Za-z0-9.\-]{10,80}$/.test(id) || id.includes("..")) {
      return json({ error: "Not found." }, 404);
    }

    const meta = await this.state.storage.get(`media:${id}:meta`);
    if (!meta) return json({ error: "Not found." }, 404);
    const data = await this.state.storage.get(`media:${id}:data`);
    if (!data) return json({ error: "Not found." }, 404);

    const headers = new Headers();
    headers.set("content-type", meta.type || "application/octet-stream");
    headers.set("cache-control", "public, max-age=31536000, immutable");
    const storedName = String(meta.name || id).replace(/["\r\n]/g, "");
    headers.set("content-disposition", `inline; filename="${storedName}"`);
    return new Response(data, { headers });
  }

  async deleteMediaForUrl(url) {
    const id = String(url || "").replace(/^\/media\//, "");
    if (!id || id.includes("..") || id.includes("/")) return;
    try {
      await this.state.storage.delete(`media:${id}:meta`);
      await this.state.storage.delete(`media:${id}:data`);
      const index = (await this.state.storage.get("media_index")) || [];
      const kept = index.filter((entry) => entry.id !== id);
      if (kept.length !== index.length) {
        await this.state.storage.put("media_index", kept);
      }
    } catch {
      // Media cleanup is best-effort; the message itself is already deleted.
    }
  }

  // ---- helpers ------------------------------------------------------------

  async addSystemMessage(text) {
    const message = systemMessage(text);
    this.messages.push(message);
    if (this.messages.length > MAX_STORED_MESSAGES) {
      this.messages = this.messages.slice(-MAX_STORED_MESSAGES);
    }
    await this.save();
    this.broadcast({ type: "message", message });
  }

  broadcastPresence() {
    const online = [...this.sessions.values()]
      .map((s) => s.username)
      .filter(Boolean)
      .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    this.broadcast({ type: "presence", online, count: online.length });
  }

  broadcast(payload, exceptWs = null) {
    const text = JSON.stringify(payload);
    for (const ws of this.sessions.keys()) {
      if (ws === exceptWs) continue;
      try {
        ws.send(text);
      } catch {
        // A dead socket is cleaned up on its close event.
      }
    }
  }

  send(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore: the socket is gone.
    }
  }

  async save() {
    try {
      await this.state.storage.put("messages", this.messages);
    } catch {
      // History is best-effort if storage is briefly unavailable;
      // live messages have already been broadcast.
    }
  }
}
