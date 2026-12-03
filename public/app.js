// Common Room — frontend. No frameworks, no build step.
// Flow: pick a username -> open a WebSocket to /ws -> send {type:"join"}.
// The server sends back history + presence; every chat/typing/reaction/
// delete event is then broadcast to everyone in the room.
// No replies: messages are plain Instagram-style bubbles.

(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };

  var gate = $("gate");
  var gateForm = $("gate-form");
  var usernameInput = $("username-input");
  var gateError = $("gate-error");
  var gateSubmit = $("gate-submit");
  var app = $("app");
  var messagesEl = $("messages");
  var emptyState = $("empty-state");
  var userListEl = $("user-list");
  var onlineCountEl = $("online-count");
  var sidebarCountEl = $("sidebar-count");
  var onlinePill = $("online-pill");
  var statusEl = $("status");
  var typingEl = $("typing");
  var composer = $("composer");
  var messageInput = $("message-input");
  var sendBtn = $("send-btn");
  var fileInput = $("file-input");
  var attachBtn = $("attach-btn");
  var fileChip = $("file-chip");
  var fileChipName = $("file-chip-name");
  var fileChipSize = $("file-chip-size");
  var toastEl = $("toast");
  var sidebar = $("sidebar");
  var sidebarBackdrop = $("sidebar-backdrop");

  var ws = null;
  var username = "";
  var sessionId = "";
  var online = [];
  var messagesById = new Map();
  var typingUsers = new Map(); // username -> timeout id
  var selectedFile = null;
  var typingSent = false;
  var typingTimer = null;
  var reconnectTimer = null;
  var joinTimer = null;
  var joined = false;
  var joining = false;
  var lastDateLabel = "";
  var lastPongAt = 0;
  // Pending image uploads, keyed by the temporary message id:
  // pendingMediaById maps it to the server /media/ url once uploaded,
  // pendingBlobUrls maps it to the local object URL to revoke later.
  var pendingMediaById = {};
  var pendingBlobUrls = {};

  // If the room never answers the join, stop waiting and tell the user
  // instead of leaving the button stuck on "Joining…" forever.
  function resetJoin(message) {
    joining = false;
    joined = false;
    clearTimeout(joinTimer);
    gateSubmit.disabled = false;
    gateSubmit.textContent = "Enter the room →";
    if (message) showGateError(message);
  }

  var REACT_EMOJIS = ["❤️", "👍", "😂", "😮", "😢", "🔥"];

  // Only grab keyboard focus on devices with a real keyboard. On phones,
  // focusing an input pops the virtual keyboard up and can shove the
  // field (or the whole gate) off-screen.
  function focusDesktop(el) {
    if (window.matchMedia("(pointer: fine)").matches) {
      try { el.focus(); } catch (e) {}
    }
  }

  // ---------- small helpers ----------

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Turn http(s) links into safe clickable links. Text is escaped first,
  // so a message can never inject HTML.
  function linkify(text) {
    var escaped = escapeHtml(text);
    return escaped.replace(
      /(https?:\/\/[^\s<>"')\]]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
  }

  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function dateLabel(ts) {
    var d = new Date(ts);
    var today = new Date();
    var yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }

  function docIcon(type, name) {
    if ((type || "").includes("pdf")) return "📄";
    if (/\.docx?$|\.txt$|\.md$/i.test(name || "")) return "📝";
    if (/\.xlsx?$|\.csv$/i.test(name || "")) return "📊";
    if (/\.pptx?$/.test(name || "")) return "📽️";
    if (/\.zip$|\.rar$|\.7z$/i.test(name || "")) return "🗜️";
    return "📎";
  }

  function showToast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(function () { toastEl.hidden = true; }, 4000);
  }

  function showGateError(text) {
    gateError.textContent = text;
    gateError.hidden = false;
  }

  function nearBottom() {
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ---------- theme ----------

  $("theme-btn").addEventListener("click", function () {
    var next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("common-room-theme", next); } catch (e) {}
  });

  // ---------- sidebar on mobile ----------

  function openSidebar() {
    sidebar.classList.add("open");
    sidebarBackdrop.hidden = false;
  }
  function closeSidebar() {
    sidebar.classList.remove("open");
    sidebarBackdrop.hidden = true;
  }
  $("users-btn").addEventListener("click", openSidebar);
  $("sidebar-close").addEventListener("click", closeSidebar);
  sidebarBackdrop.addEventListener("click", closeSidebar);

  // ---------- presence ----------

  function renderOnline() {
    onlineCountEl.textContent = String(online.length);
    sidebarCountEl.textContent = String(online.length);
    onlinePill.title = online.join(", ");
    userListEl.innerHTML = "";
    online.forEach(function (name) {
      var li = document.createElement("li");
      var avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.textContent = name.trim().charAt(0) || "?";
      var span = document.createElement("span");
      span.className = "user-name";
      span.textContent = name;
      li.appendChild(avatar);
      li.appendChild(span);
      if (name === username) {
        var badge = document.createElement("span");
        badge.className = "you-badge";
        badge.textContent = "you";
        li.appendChild(badge);
      }
      userListEl.appendChild(li);
    });
  }

  // ---------- messages ----------

  function mediaHtml(media) {
    if (!media) return "";
    var url = escapeHtml(media.url);
    var name = escapeHtml(media.name || "file");
    var type = media.type || "";
    if (type.indexOf("image/") === 0) {
      // WhatsApp-style loading: the image starts blurred with a spinner
      // and fades to sharp once it has actually loaded (wired up in
      // wireImageLoading after the message is rendered).
      return '<div class="msg-media"><div class="img-wrap loading"><img src="' + url + '" alt="' + name + '" loading="lazy" /><span class="img-spinner" aria-hidden="true"></span><span class="img-error" hidden>Couldn\'t load image</span></div></div>';
    }
    if (type.indexOf("video/") === 0) {
      return '<div class="msg-media"><video src="' + url + '" controls preload="metadata"></video></div>';
    }
    if (type.indexOf("audio/") === 0) {
      return '<div class="msg-media"><audio src="' + url + '" controls preload="metadata"></audio></div>';
    }
    return (
      '<div class="msg-media"><a class="doc-card" href="' + url + '" download="' + name + '">' +
      '<span class="doc-icon" aria-hidden="true">' + docIcon(type, media.name) + "</span>" +
      '<span><span class="doc-name">' + name + "</span><br />" +
      '<span class="doc-meta">' + formatSize(media.size || 0) + " · Download</span></span></a></div>"
    );
  }

  function renderReactions(msg, container) {
    var wrap = document.createElement("div");
    wrap.className = "reactions";
    Object.keys(msg.reactions || {}).forEach(function (emoji) {
      var users = msg.reactions[emoji] || [];
      if (!users.length) return;
      var pill = document.createElement("button");
      pill.type = "button";
      pill.className = "reaction" + (users.indexOf(username) >= 0 ? " mine" : "");
      pill.textContent = emoji + " " + users.length;
      pill.title = users.join(", ");
      pill.addEventListener("click", function () { sendJson({ type: "react", messageId: msg.id, emoji: emoji }); });
      wrap.appendChild(pill);
    });
    container.appendChild(wrap);
  }

  function renderMessage(msg) {
    if (emptyState) { emptyState.remove(); emptyState = null; }
    var label = dateLabel(msg.ts);
    if (label !== lastDateLabel) {
      lastDateLabel = label;
      var line = document.createElement("div");
      line.className = "date-line";
      var chip = document.createElement("span");
      chip.textContent = label;
      line.appendChild(chip);
      messagesEl.appendChild(line);
    }

    if (msg.type === "system") {
      var sys = document.createElement("div");
      sys.className = "system-msg";
      sys.textContent = msg.text;
      sys.dataset.messageId = msg.id;
      messagesEl.appendChild(sys);
      return sys;
    }

    // Own messages are yours by username, not just by this session:
    // after a reload you get a new session id, and your old messages
    // must still show on the right in blue, not on the left in grey.
    var own = msg.senderId === sessionId || msg.username === username;
    var article = document.createElement("article");
    article.className = "msg" + (own ? " own" : " other") + (msg.pending ? " pending" : "");
    article.dataset.messageId = msg.id;

    if (!own) {
      var avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.textContent = (msg.username || "?").trim().charAt(0) || "?";
      article.appendChild(avatar);
    }

    var body = document.createElement("div");
    body.className = "msg-body";

    if (!own) {
      var nameEl = document.createElement("div");
      nameEl.className = "msg-name";
      nameEl.textContent = msg.username;
      body.appendChild(nameEl);
    }

    var bubble = document.createElement("div");
    bubble.className = "msg-bubble";
    if (msg.text) {
      var p = document.createElement("p");
      p.className = "msg-text";
      p.innerHTML = linkify(msg.text);
      bubble.appendChild(p);
    }
    if (msg.media) {
      var mediaWrap = document.createElement("div");
      mediaWrap.innerHTML = mediaHtml(msg.media);
      bubble.appendChild(mediaWrap);
      wireImageLoading(mediaWrap);
    }
    renderReactions(msg, bubble);
    body.appendChild(bubble);

    var timeEl = document.createElement("div");
    timeEl.className = "msg-time";
    timeEl.textContent = formatTime(msg.ts);
    body.appendChild(timeEl);

    // A pending upload has no server message yet, so there is nothing to
    // react to or delete — it gets its actions once the real message
    // arrives and replaces it.
    if (!msg.pending) {
      var actions = document.createElement("div");
      actions.className = "msg-actions";

      var picker = document.createElement("div");
      picker.className = "react-picker";
      picker.hidden = true;
      REACT_EMOJIS.forEach(function (emoji) {
        var b = document.createElement("button");
        b.type = "button";
        b.textContent = emoji;
        b.setAttribute("aria-label", "React " + emoji);
        b.addEventListener("click", function () {
          sendJson({ type: "react", messageId: msg.id, emoji: emoji });
          picker.hidden = true;
        });
        picker.appendChild(b);
      });
      var reactBtn = document.createElement("button");
      reactBtn.type = "button";
      reactBtn.className = "mini-btn";
      reactBtn.textContent = "😊 React";
      reactBtn.addEventListener("click", function () { picker.hidden = !picker.hidden; });
      actions.appendChild(reactBtn);

      if (own) {
        var delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "mini-btn";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", function () {
          sendJson({ type: "delete", messageId: msg.id });
        });
        actions.appendChild(delBtn);
      }

      body.appendChild(actions);
      body.appendChild(picker);
    }
    article.appendChild(body);
    messagesEl.appendChild(article);
    return article;
  }

  function addMessage(msg) {
    // The server echo of our own pending upload: swap the pending bubble
    // for the real message instead of showing both.
    if (msg.media && msg.media.url) {
      for (var pendingId in pendingMediaById) {
        if (pendingMediaById[pendingId] === msg.media.url) {
          removePending(pendingId);
          break;
        }
      }
    }
    messagesById.set(msg.id, msg);
    var stick = nearBottom();
    renderMessage(msg);
    if (stick) scrollToBottom();
  }

  function removeMessage(messageId) {
    messagesById.delete(messageId);
    var el = messagesEl.querySelector('[data-message-id="' + CSS.escape(messageId) + '"]');
    if (el) el.remove();
  }

  function updateReactions(messageId, reactions) {
    var msg = messagesById.get(messageId);
    if (!msg) return;
    msg.reactions = reactions || {};
    var el = messagesEl.querySelector('[data-message-id="' + CSS.escape(messageId) + '"] .msg-bubble');
    if (!el) return;
    var old = el.querySelector(".reactions");
    if (old) old.remove();
    renderReactions(msg, el);
  }

  // ---------- image loading (WhatsApp style) ----------

  // Images load blurred with a spinner; they fade to sharp once loaded,
  // and show a note if the file cannot be loaded at all.
  function wireImageLoading(container) {
    var imgs = container.querySelectorAll("img");
    imgs.forEach(function (img) {
      var wrap = img.closest(".img-wrap");
      if (!wrap) return;
      function markLoaded() {
        wrap.classList.remove("loading");
        wrap.classList.add("loaded");
      }
      function markError() {
        wrap.classList.remove("loading");
        wrap.classList.add("load-error");
        var note = wrap.querySelector(".img-error");
        if (note) note.hidden = false;
      }
      if (img.complete && img.naturalWidth > 0) markLoaded();
      else if (img.complete) markError();
      else {
        img.addEventListener("load", markLoaded);
        img.addEventListener("error", markError);
      }
    });
  }

  // A message that is still uploading: rendered immediately from a local
  // object URL, blurred with a progress ring over the image (images) or
  // as a normal pending bubble (video, audio, documents).
  function addPendingMessage(opts) {
    var msg = {
      id: opts.id,
      type: "chat",
      username: username,
      senderId: sessionId,
      text: opts.text,
      media: {
        url: opts.blobUrl,
        name: opts.file.name,
        size: opts.file.size,
        type: opts.file.type,
      },
      reactions: {},
      ts: Date.now(),
      pending: true,
    };
    pendingBlobUrls[opts.id] = opts.blobUrl;
    var stick = nearBottom();
    var article = renderMessage(msg);
    if (opts.file.type.indexOf("image/") === 0) {
      var wrap = article.querySelector(".img-wrap");
      if (wrap) {
        var ring = document.createElement("div");
        ring.className = "upload-ring";
        ring.innerHTML =
          '<svg viewBox="0 0 36 36" aria-hidden="true"><circle class="ring-bg" cx="18" cy="18" r="15.5"></circle><circle class="ring-fg" cx="18" cy="18" r="15.5"></circle></svg>' +
          '<span class="ring-pct">0%</span>';
        wrap.appendChild(ring);
      }
    }
    if (stick) scrollToBottom();
  }

  function updatePendingProgress(pendingId, pct) {
    var article = messagesEl.querySelector('[data-message-id="' + CSS.escape(pendingId) + '"]');
    if (!article) return;
    var fg = article.querySelector(".ring-fg");
    var pctEl = article.querySelector(".ring-pct");
    if (fg) fg.style.strokeDashoffset = String(97.4 * (1 - pct / 100));
    if (pctEl) pctEl.textContent = pct + "%";
  }

  function removePending(pendingId) {
    var el = messagesEl.querySelector('[data-message-id="' + CSS.escape(pendingId) + '"]');
    if (el) el.remove();
    var url = pendingBlobUrls[pendingId];
    if (url) {
      try { URL.revokeObjectURL(url); } catch (e) {}
      delete pendingBlobUrls[pendingId];
    }
    delete pendingMediaById[pendingId];
  }

  // ---------- file chip / send button ----------

  function updateSendBtn() {
    sendBtn.classList.toggle("ready", !!(messageInput.value.trim() || selectedFile));
  }

  function setSelectedFile(file) {
    selectedFile = file || null;
    if (!selectedFile) {
      fileChip.hidden = true;
      fileInput.value = "";
      updateSendBtn();
      return;
    }
    if (selectedFile.size > 25 * 1024 * 1024) {
      showToast("That file is over the 25 MB limit.");
      fileInput.value = "";
      selectedFile = null;
      updateSendBtn();
      return;
    }
    fileChipName.textContent = selectedFile.name;
    fileChipSize.textContent = formatSize(selectedFile.size);
    fileChip.hidden = false;
    updateSendBtn();
  }
  attachBtn.addEventListener("click", function () { fileInput.click(); });
  fileInput.addEventListener("change", function () { setSelectedFile(fileInput.files[0]); });
  $("file-chip-remove").addEventListener("click", function () { setSelectedFile(null); });

  // ---------- typing ----------

  function renderTyping() {
    var names = [];
    typingUsers.forEach(function (_t, name) { if (name !== username) names.push(name); });
    if (!names.length) { typingEl.textContent = ""; return; }
    typingEl.textContent = names.length === 1
      ? names[0] + " is typing…"
      : names.slice(0, 2).join(" and ") + (names.length > 2 ? " and others are typing…" : " are typing…");
  }

  function sendTyping(isTyping) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    sendJson({ type: "typing", typing: isTyping });
  }

  messageInput.addEventListener("input", function () {
    updateSendBtn();
    if (!typingSent) { typingSent = true; sendTyping(true); }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(function () { typingSent = false; sendTyping(false); }, 2500);
  });

  // ---------- WebSocket ----------

  function sendJson(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function connect() {
    var protocol = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(protocol + "//" + location.host + "/ws");

    ws.addEventListener("open", function () {
      statusEl.hidden = true;
      lastPongAt = Date.now();
      sendJson({ type: "join", username: username });
      // Give the room 15 seconds to answer the join; if it never does,
      // close this socket and let the user try again.
      clearTimeout(joinTimer);
      joinTimer = setTimeout(function () {
        if (!joined) {
          try { ws.close(); } catch (e) {}
          resetJoin("Couldn't reach the room. Check your connection and tap Enter again.");
        }
      }, 15000);
    });

    ws.addEventListener("message", function (event) {
      var data;
      try { data = JSON.parse(event.data); } catch (e) { return; }
      handleServerMessage(data);
    });

    ws.addEventListener("close", function () {
      if (!username) return;
      // Not in yet: the join failed. Show it and let the user retry
      // instead of silently reconnecting forever behind a stuck button.
      if (!joined) {
        resetJoin("Couldn't reach the room. Check your connection and tap Enter again.");
        return;
      }
      statusEl.hidden = false;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(function () {
        if (username) connect();
      }, 2000);
    });

    ws.addEventListener("error", function () {
      statusEl.hidden = false;
      if (!joined) {
        resetJoin("Couldn't reach the room. Check your connection and tap Enter again.");
      }
    });
  }

  function handleServerMessage(data) {
    switch (data.type) {
      case "joined":
        sessionId = data.sessionId || "";
        joined = true;
        lastPongAt = Date.now();
        clearTimeout(joinTimer);
        joining = false;
        gateSubmit.disabled = false;
        gateSubmit.textContent = "Enter the room →";
        gate.hidden = true;
        app.hidden = false;
        try { sessionStorage.setItem("common-room-username", username); } catch (e) {}
        focusDesktop(messageInput);
        break;
      case "join_error":
        joining = false;
        clearTimeout(joinTimer);
        gateSubmit.disabled = false;
        gateSubmit.textContent = "Enter the room →";
        if (ws) { try { ws.close(); } catch (e) {} ws = null; }
        showGateError(data.message || "That username did not work. Try another one.");
        focusDesktop(usernameInput);
        try { usernameInput.select(); } catch (e) {}
        break;
      case "history":
        (data.messages || []).forEach(function (m) { messagesById.set(m.id, m); renderMessage(m); });
        scrollToBottom();
        break;
      case "message":
        if (data.message) addMessage(data.message);
        break;
      case "presence":
        online = data.online || [];
        renderOnline();
        break;
      case "typing": {
        if (!data.username || data.username === username) break;
        if (data.typing) {
          clearTimeout(typingUsers.get(data.username));
          typingUsers.set(data.username, setTimeout(function () {
            typingUsers.delete(data.username);
            renderTyping();
          }, 3000));
        } else {
          clearTimeout(typingUsers.get(data.username));
          typingUsers.delete(data.username);
        }
        renderTyping();
        break;
      }
      case "reaction":
        updateReactions(data.messageId, data.reactions);
        break;
      case "delete":
        removeMessage(data.messageId);
        break;
      case "pong":
        lastPongAt = Date.now();
        break;
      case "error":
        showToast(data.message || "Something went wrong.");
        break;
      default:
        break;
    }
  }

  // Keep the connection alive and let the server know we are still here.
  setInterval(function () { sendJson({ type: "ping" }); }, 25000);

  // Liveness check: the server answers every ping with a pong. If no
  // pong arrives for 35 seconds, the socket is dead even though it still
  // looks OPEN (for example the server hibernated and dropped it) — close
  // it so the normal reconnect path re-joins. The 2s reconnect delay
  // stays, so this never spins in a tight loop.
  setInterval(function () {
    if (!joined || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (!lastPongAt) return;
    if (Date.now() - lastPongAt > 35000) {
      statusEl.hidden = false;
      try { ws.close(); } catch (e) {}
    }
  }, 5000);

  // ---------- sending ----------

  // Upload with XMLHttpRequest (not fetch) so the pending bubble can show
  // real upload progress on its ring.
  function uploadFile(file, onProgress) {
    return new Promise(function (resolve, reject) {
      var form = new FormData();
      form.append("file", file);
      var xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload");
      if (xhr.upload && typeof onProgress === "function") {
        xhr.upload.addEventListener("progress", function (e) {
          if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
        });
      }
      xhr.addEventListener("load", function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.error || "Upload failed."));
      });
      xhr.addEventListener("error", function () {
        reject(new Error("Upload failed. Check your connection and try again."));
      });
      xhr.addEventListener("abort", function () {
        reject(new Error("Upload cancelled."));
      });
      xhr.send(form);
    });
  }

  composer.addEventListener("submit", async function (event) {
    event.preventDefault();
    var text = messageInput.value.trim();
    if (!text && !selectedFile) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showToast("Not connected yet — wait a moment and try again.");
      return;
    }
    sendBtn.disabled = true;
    var file = selectedFile;
    var pendingId = null;
    try {
      var media = null;
      if (file) {
        // Show the image immediately, WhatsApp-style, while it uploads.
        // The composer and file chip are only cleared once the upload
        // has actually succeeded (see below).
        pendingId = "pending-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        var blobUrl = URL.createObjectURL(file);
        addPendingMessage({ id: pendingId, text: text, file: file, blobUrl: blobUrl });
        media = await uploadFile(file, function (pct) { updatePendingProgress(pendingId, pct); });
        // The server echo for this upload replaces the pending bubble.
        pendingMediaById[pendingId] = media.url;
      }
      sendJson({
        type: "chat",
        text: text,
        media: media,
      });
      messageInput.value = "";
      setSelectedFile(null);
      typingSent = false;
      sendTyping(false);
      focusDesktop(messageInput);
      if (pendingId) {
        // Safety net: if the server echo never arrives, don't leave a
        // stuck uploading bubble in the room.
        setTimeout(function () {
          if (messagesEl.querySelector('[data-message-id="' + CSS.escape(pendingId) + '"]')) {
            removePending(pendingId);
            showToast("That image may not have sent. Check your connection and try again.");
          }
        }, 20000);
      }
    } catch (err) {
      // The upload failed: drop the pending bubble, but keep the file
      // chip and the typed text so the user can just tap Send again.
      if (pendingId) removePending(pendingId);
      showToast(err.message || "Could not send that. Try again.");
    } finally {
      sendBtn.disabled = false;
      updateSendBtn();
    }
  });

  // ---------- gate ----------

  gateForm.addEventListener("submit", function (event) {
    event.preventDefault();
    var name = usernameInput.value.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 20 || !/^[A-Za-z0-9 _.\-]+$/.test(name)) {
      showGateError("Pick a username between 2 and 20 characters — letters, numbers, spaces, _ . - only.");
      return;
    }
    if (joining) return;
    joining = true;
    gateError.hidden = true;
    gateSubmit.disabled = true;
    gateSubmit.textContent = "Joining…";
    username = name;
    connect();
  });

  // Prefill the last username used in this browser tab, if any.
  try {
    var saved = sessionStorage.getItem("common-room-username");
    if (saved) usernameInput.value = saved;
  } catch (e) {}

  // Only focus the username field on devices with a real keyboard.
  // On phones, auto-focusing pops the virtual keyboard up on load and
  // can push the field off-screen so the user cannot type in it.
  focusDesktop(usernameInput);
})();
