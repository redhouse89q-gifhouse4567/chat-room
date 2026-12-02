// Worker entry point.
// Routes:
//   GET  /api/health   -> { ok: true }
//   GET  /ws           -> upgrade to the ChatRoom Durable Object (one room)
//   POST /api/upload   -> multipart file -> ChatRoom Durable Object (max 25 MB)
//   GET  /media/:id    -> file back out of the ChatRoom Durable Object
//   everything else    -> the static frontend in ./public (via env.ASSETS)

import { ChatRoom } from "./room.js";

export { ChatRoom };

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

const DOCUMENT_EXTENSIONS = new Set([
  "pdf", "doc", "docx", "txt", "md", "csv", "xls", "xlsx",
  "ppt", "pptx", "zip", "rar", "7z",
]);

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

function isAllowedFile(file) {
  const type = file.type || "";
  if (type.startsWith("image/") || type.startsWith("video/") || type.startsWith("audio/")) {
    return true;
  }
  if (type === "application/pdf" || type.startsWith("text/")) return true;
  return DOCUMENT_EXTENSIONS.has(extensionOf(file.name));
}

function roomStub(env) {
  const id = env.CHAT_ROOM.idFromName("global-room");
  return env.CHAT_ROOM.get(id);
}

async function handleUpload(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "Could not read the upload. Try again." }, 400);
  }

  const file = form.get("file");
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
    return json({ error: "No file was attached." }, 400);
  }
  if (file.size === 0) return json({ error: "That file is empty." }, 400);
  if (file.size > MAX_UPLOAD_BYTES) {
    return json({ error: "That file is over the 25 MB limit." }, 413);
  }
  if (!isAllowedFile(file)) {
    return json({ error: "That file type is not allowed. Send a photo, video, audio file or document." }, 415);
  }

  // Files are stored in the ChatRoom Durable Object itself (no R2):
  // forward the raw bytes to it and return its JSON response as-is.
  return roomStub(env).fetch(
    new Request("https://do/upload", {
      method: "POST",
      headers: {
        "x-file-name": file.name || "file",
        "x-file-type": file.type || "application/octet-stream",
      },
      body: await file.arrayBuffer(),
    })
  );
}

async function handleMedia(request, env, id) {
  // Only allow the ids we generate: a UUID, optionally with an extension.
  if (!/^[A-Za-z0-9][A-Za-z0-9.\-]{10,80}$/.test(id) || id.includes("..")) {
    return json({ error: "Not found." }, 404);
  }

  // Return the Durable Object's response verbatim.
  return roomStub(env).fetch(new Request(`https://do/media/${id}`));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({ ok: true, service: "chat-room", time: new Date().toISOString() });
    }

    if (url.pathname === "/ws") {
      const id = env.CHAT_ROOM.idFromName("global-room");
      const stub = env.CHAT_ROOM.get(id);
      return stub.fetch(request);
    }

    if (url.pathname === "/api/upload" && request.method === "POST") {
      return handleUpload(request, env);
    }

    if (url.pathname.startsWith("/media/") && request.method === "GET") {
      return handleMedia(request, env, url.pathname.slice("/media/".length));
    }

    // Static frontend. Workers Static Assets serves ./public through env.ASSETS.
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      "Frontend assets are not configured. Deploy with Wrangler (see README.md).",
      { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } }
    );
  },
};
