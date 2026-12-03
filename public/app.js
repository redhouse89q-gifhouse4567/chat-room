// Common Room — frontend. No frameworks, no build step.
// Flow: pick a username -> open a WebSocket to /ws -> send {type:"join"}.
// The server sends back history + presence; every chat/typing/reaction/
// delete event is then broadcast to everyone in the room.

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
  var replyBar = $("reply-bar");
  var replyName = $("reply-name");
  var replyText = $("reply-text");
  var toastEl = $("toast");
  var sidebar = $("sidebar");
  var sidebarBackdrop = $("sidebar-backdrop");

  var ws = null;
  var username = "";
  var sessionId = "";
  var online = [];
  var messagesById = new Map();
  var typingUsers = new Map(); // username -> timeout id
  var replyTo = null;
  var selectedFile = null;
  var typingSent = false;
  var typingTimer = null;
  var reconnectTimer = null;
  var joinTimer = null;
  var joined = false;
  var joining = false;
  var lastDateLabel = "";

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
      return '<div class="msg-media"><img src="' + url + '" alt="' + name + '" loading="lazy" /></div>';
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
      line.textContent = "— " + label + " —";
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

    var own = msg.senderId === sessionId;
    var article = document.createElement("article");
    article.className = "msg" + (own ? " own" : "");
    article.dataset.messageId = msg.id;

    var avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = (msg.username || "?").trim().charAt(0) || "?";

    var body = document.createElement("div");
    body.style.minWidth = "0";
    body.style.flex = "1";

    var head = document.createElement("div");
    head.className = "msg-head";
    var nameEl = document.createElement("span");
    nameEl.className = "msg-name";
    nameEl.textContent = msg.username;
    var timeEl = document.createElement("span");
    timeEl.className = "msg-time";
    timeEl.textContent = formatTime(msg.ts);
    head.appendChild(nameEl);
    head.appendChild(timeEl);

    var bubble = document.createElement("div");
    bubble.className = "msg-bubble";
    if (msg.replyTo) {
      var quote = document.createElement("p");
      quote.className = "reply-quote";
      var strong = document.createElement("strong");
      strong.textContent = msg.replyTo.username;
      quote.appendChild(strong);
      quote.appendChild(document.createTextNode("  " + (msg.replyTo.text || msg.replyTo.mediaName || "Attachment")));
      bubble.appendChild(quote);
    }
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
    }
    renderReactions(msg, bubble);

    var actions = document.createElement("div");
    actions.className = "msg-actions";
    var replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "mini-btn";
    replyBtn.textContent = "Reply";
    replyBtn.addEventListener("click", function () { startReply(msg); });
    actions.appendChild(replyBtn);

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

    body.appendChild(head);
    body.appendChild(bubble);
    body.appendChild(actions);
    body.appendChild(picker);
    article.appendChild(avatar);
    article.appendChild(body);
    messagesEl.appendChild(article);
    return article;
  }

  function addMessage(msg) {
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

  // ---------- reply / file chip ----------

  function startReply(msg) {
    replyTo = { id: msg.id, username: msg.username, text: msg.text, mediaName: msg.media ? msg.media.name : null };
    replyName.textContent = msg.username;
    replyText.textContent = msg.text || msg.media.name || "Attachment";
    replyBar.hidden = false;
    messageInput.focus();
  }
  function clearReply() {
    replyTo = null;
    replyBar.hidden = true;
  }
  $("reply-cancel").addEventListener("click", clearReply);

  function setSelectedFile(file) {
    selectedFile = file || null;
    if (!selectedFile) {
      fileChip.hidden = true;
      fileInput.value = "";
      return;
    }
    if (selectedFile.size > 25 * 1024 * 1024) {
      showToast("That file is over the 25 MB limit.");
      fileInput.value = "";
      selectedFile = null;
      return;
    }
    fileChipName.textContent = selectedFile.name;
    fileChipSize.textContent = formatSize(selectedFile.size);
    fileChip.hidden = false;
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
        clearTimeout(joinTimer);
        joining = false;
        gateSubmit.disabled = false;
        gateSubmit.textContent = "Enter the room →";
        gate.hidden = true;
        app.hidden = false;
        try { sessionStorage.setItem("common-room-username", username); } catch (e) {}
        messageInput.focus();
        break;
      case "join_error":
        joining = false;
        clearTimeout(joinTimer);
        gateSubmit.disabled = false;
        gateSubmit.textContent = "Enter the room →";
        if (ws) { try { ws.close(); } catch (e) {} ws = null; }
        showGateError(data.message || "That username did not work. Try another one.");
        usernameInput.focus();
        usernameInput.select();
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
      case "error":
        showToast(data.message || "Something went wrong.");
        break;
      default:
        break;
    }
  }

  // Keep the connection alive and let the server know we are still here.
  setInterval(function () { sendJson({ type: "ping" }); }, 25000);

  // ---------- sending ----------

  async function uploadFile(file) {
    var form = new FormData();
    form.append("file", file);
    var res = await fetch("/api/upload", { method: "POST", body: form });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.error || "Upload failed.");
    return data;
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
    try {
      var media = null;
      if (selectedFile) {
        sendBtn.textContent = "Uploading…";
        media = await uploadFile(selectedFile);
      }
      sendJson({
        type: "chat",
        text: text,
        media: media,
        replyTo: replyTo ? replyTo.id : null,
      });
      messageInput.value = "";
      setSelectedFile(null);
      clearReply();
      typingSent = false;
      sendTyping(false);
      messageInput.focus();
    } catch (err) {
      showToast(err.message || "Could not send that. Try again.");
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = "Send ↑";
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
})();
