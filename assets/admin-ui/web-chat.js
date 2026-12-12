// The chat panel docked beside an Agent's page in Admin. Its nodes sit outside
// #app, which Admin's render() replaces, so the draft, the focus and the
// scroll position survive every Admin render. Messages are drawn by
// slack-render.js. See docs/design/agent-web-chat.md, "Admin".
(function (root) {
  "use strict";

  var doc = root.document;
  var draw = root.ChickpeaSlackRender;
  var POLL_RUNNING_MS = 1000;
  var POLL_IDLE_MS = 15000;
  var EDGE_PX = 48;
  var COMPOSER_MAX_PX = 160;
  var MESSAGE_MAX_CHARS = 40000;
  // How long to wait before asking again for an answer that never arrived.
  var RETRY_MS = [400, 1200, 3600];
  // How long a notice that offers no retry stays.
  var NOTICE_MS = 5000;
  var FOCUSABLE = "a,button,input,select,textarea,summary";

  var STARTERS = [
    "What can you do, and what can’t you?",
    "Summarize your instructions in a few bullets",
    "Which connections can you use?"
  ];

  var ICONS = {
    chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.6A8 8 0 1 1 21 12Z"></path>',
    plus: '<path d="M12 5v14M5 12h14"></path>',
    expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"></path>',
    shrink: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"></path>',
    close: '<path d="M6 6l12 12M18 6 6 18"></path>',
    send: '<path d="M12 19V5M5 12l7-7 7 7"></path>',
    stop: '<rect x="7" y="7" width="10" height="10" rx="2"></rect>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path>'
  };

  var host = null;
  // Agent id to whether this viewer may chat with it, from the availability route.
  var available = {};
  // Agent id to when its availability was last asked, and how many times.
  var checkedAt = {};
  var asking = {};
  // The Agent whose page Admin shows, or null on every other page.
  var agent = null;
  // The open chat. It stays while Admin shows another page and ends when Admin shows another Agent.
  var chat = null;
  var view = null;
  // Run history and Usage link to an Agent's page with ?chat=open; the chat opens once it is allowed.
  var opening = /(?:^|[?&])chat=open(?:&|$)/.test((root.location && root.location.search) || "");
  var expanded = false;
  // The open dialogs: a modal the Agent opened, and a confirmation, which sits above it.
  var dialogs = { modal: null, confirm: null };

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function icon(name) {
    return '<svg class="wc-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + "</svg>";
  }

  function avatarHtml(target) {
    return target.avatar
      ? '<img class="wc-avatar" src="' + esc(target.avatar) + '" alt="">'
      : '<span class="wc-avatar wc-avatar-blank" aria-hidden="true">' + esc(String(target.name || "").charAt(0)) + "</span>";
  }

  function newKey() {
    if (root.crypto && typeof root.crypto.randomUUID === "function") return root.crypto.randomUUID();
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }

  function path(agentId, rest) {
    return "/admin/api/agents/" + encodeURIComponent(agentId) + "/chat" + rest;
  }

  function get(params) {
    var query = Object.keys(params).filter(function (name) { return params[name] != null; }).map(function (name) {
      return name + "=" + encodeURIComponent(params[name]);
    }).join("&");
    return host.api(path(chat.agentId, query ? "?" + query : ""), { cache: "no-store" });
  }

  function post(rest, key, body) {
    return host.api(path(chat.agentId, rest), {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body)
    });
  }

  // Posts one action under one key. An answer that never arrived is asked for again under
  // that key, so the server answers a repeat with what it answered first.
  function deliver(rest, key, body, attempt) {
    var mine = chat;
    return post(rest, key, body).catch(function (error) {
      if (!lost(error) || attempt >= RETRY_MS.length) throw error;
      return new Promise(function (resolve) { root.setTimeout(resolve, RETRY_MS[attempt]); }).then(function () {
        // New chat keeps the chat and changes its handle, and an action is for the conversation it was made in.
        if (mine !== chat || body.conversation !== mine.conversation) throw error;
        return deliver(rest, key, body, attempt + 1);
      });
    });
  }

  function lost(error) { return !(error && error.status); }

  // ── the Chat button on the Agent page ────────────────────────────────────

  function buttonHtml(agentId) {
    if (available[agentId] !== true) return "";
    var open = !!chat && chat.agentId === agentId;
    return '<button type="button" class="btn btn-primary web-chat-toggle" data-web-chat-toggle aria-expanded="' + open + '">' + icon("chat") + "Chat</button>";
  }

  function settle(agentId, value) {
    var was = available[agentId] === true;
    available[agentId] = value;
    if (value && opening && agent && agent.id === agentId) {
      opening = false;
      forgetOpening();
      if (!chat) open();
    }
    // Admin draws again only when the button comes or goes.
    if (was === value) return;
    if (!value && chat && chat.agentId === agentId) close();
    if (agent && agent.id === agentId) host.render();
  }

  function check(agentId) {
    checkedAt[agentId] = Date.now();
    // Only the latest question about an Agent is answered, so an earlier one cannot undo it.
    var asked = asking[agentId] = (asking[agentId] || 0) + 1;
    host.api(path(agentId, "/availability"), { cache: "no-store" }).then(function (body) {
      if (asking[agentId] === asked) settle(agentId, !!body && body.available === true);
    }, function () {
      // A check that failed says nothing new, so a chat an earlier answer allowed stays.
      if (asking[agentId] === asked && available[agentId] !== true) settle(agentId, false);
    });
  }

  function forgetOpening() {
    var place = root.location;
    if (!place || !root.history || !root.history.replaceState) return;
    var search = place.search.replace(/([?&])chat=open(&|$)/, function (_, lead, tail) { return tail ? lead : ""; });
    root.history.replaceState(root.history.state, "", place.pathname + (search === "?" ? "" : search) + (place.hash || ""));
  }

  // Admin calls this after each render with the Agent its page shows. The panel asks whether the
  // viewer may chat when an Agent arrives, when its saved record changes (Archive, Restore, a DM
  // setting), and, for an Agent it said no to, at most every idle poll.
  function show(next) {
    var arrived = !!next && (!agent || agent.id !== next.id);
    var changed = !arrived && !!next && !!agent && agent.saved !== next.saved;
    agent = next || null;
    if (agent && chat && chat.agentId !== agent.id) close();
    if (arrived || changed || (agent && available[agent.id] !== true && Date.now() - (checkedAt[agent.id] || 0) >= POLL_IDLE_MS)) check(agent.id);
    layout();
  }

  // ── the panel ────────────────────────────────────────────────────────────

  function part(name) { return view.root.querySelector('[data-wc-part="' + name + '"]'); }

  function build() {
    var element = doc.createElement("div");
    element.innerHTML =
      '<aside class="wc-panel" data-wc-part="panel" hidden>' +
        '<header class="wc-head"><span data-wc-part="avatar"></span>' +
          '<div class="wc-heading"><div class="wc-title" data-wc-part="title"></div><div class="wc-sub">Private chat · separate from Slack</div></div>' +
          '<div class="wc-tools">' +
            '<button type="button" class="btn btn-soft btn-sm" data-wc="new" data-wc-part="new">' + icon("plus") + "New chat</button>" +
            '<button type="button" class="btn btn-soft btn-sm wc-tool" data-wc="expand" data-wc-part="expand" aria-label="Expand chat" aria-pressed="false">' + icon("expand") + icon("shrink") + "</button>" +
            '<button type="button" class="btn btn-soft btn-sm wc-tool" data-wc="close" aria-label="Close chat">' + icon("close") + "</button>" +
          "</div></header>" +
        '<div class="wc-body" data-wc-part="body">' +
          '<div class="wc-slate" data-wc-part="slate"></div>' +
          '<div class="wc-col">' +
            '<div class="wc-list" data-wc-part="list" role="log"></div>' +
            '<div data-wc-part="pending"></div>' +
            '<div class="wc-status" data-wc-part="status"></div>' +
          "</div></div>" +
        '<div class="wc-notice" data-wc-part="notice" role="status" hidden><span data-wc-part="notice-text"></span>' +
          '<button type="button" class="btn btn-soft btn-sm" data-wc="retry" data-wc-part="retry">Try again</button></div>' +
        '<form class="wc-composer"><button type="button" class="wc-selected" data-wc="remove" data-wc-part="selected" hidden></button><div class="wc-box">' +
          '<input type="file" data-wc-part="file" hidden>' +
          '<button type="button" class="btn btn-soft btn-sm" data-wc="attach" data-wc-part="attach" aria-label="Attach a file" title="Attach a file">+</button>' +
          '<textarea class="wc-input" data-wc-part="input" rows="1" maxlength="' + MESSAGE_MAX_CHARS + '"></textarea>' +
          '<button type="button" class="btn btn-soft btn-sm" data-wc="stop" data-wc-part="stop" hidden>' + icon("stop") + "Stop</button>" +
          '<button type="submit" class="wc-send" data-wc-part="send" aria-label="Send">' + icon("send") + "</button></div>" +
          '<p class="wc-privacy">' + icon("lock") + "Only you can see this chat in Admin. It isn’t posted to Slack.</p></form>" +
      "</aside>" +
      '<div data-wc-part="modal"></div><div data-wc-part="confirm"></div>';
    doc.body.appendChild(element);
    view = { root: element };
    ["panel", "avatar", "title", "new", "expand", "body", "slate", "list", "pending", "status", "notice", "notice-text", "retry", "file", "selected", "attach", "input", "stop", "send", "modal", "confirm"]
      .forEach(function (name) { view[name] = part(name); });
    element.addEventListener("click", clicked);
    element.addEventListener("change", changed);
    element.addEventListener("submit", submitted);
    view.file.addEventListener("change", function () {
      var file = view.file.files[0];
      view.file.value = "";
      if (!chat || !sendable() || !file) return;
      clearAttachment();
      if (!file.size || file.size > 8 * 1024 * 1024) return notify("Choose a nonempty file up to 8 MB.");
      chat.attachment = { file: file };
      paint();
      view.input.focus();
    });
    view.input.addEventListener("input", fitInput);
    view.body.addEventListener("scroll", more);
  }

  function visible() { return !!chat && !!agent; }

  // Puts the panel, the page beside it and the Chat button in step with `chat` and `agent`.
  function layout() {
    var shown = visible();
    var toggle = doc.querySelector("[data-web-chat-toggle]");
    if (toggle) toggle.setAttribute("aria-expanded", String(shown));
    if (shown) doc.documentElement.setAttribute("data-web-chat", expanded ? "expanded" : "docked");
    else doc.documentElement.removeAttribute("data-web-chat");
    if (!view) return;
    var appeared = shown && view.panel.hidden;
    view.panel.hidden = !shown;
    if (!shown) {
      // A dialog belongs to the panel, so it leaves with it. An open modal returns with the next read.
      // No preview loads while the panel is hidden; the ones not yet loaded wait to be shown again.
      draw.forget(view.list);
      closeDialogs();
      if (chat) root.clearTimeout(chat.timer);
      return;
    }
    view.panel.setAttribute("aria-label", "Chat with " + agent.name);
    view.title.textContent = agent.name;
    view.input.setAttribute("placeholder", "Message " + agent.name);
    view.input.setAttribute("aria-label", "Message " + agent.name);
    if (view.avatarFor !== agent.avatar + " " + agent.name) {
      view.avatarFor = agent.avatar + " " + agent.name;
      view.avatar.innerHTML = avatarHtml(agent);
      view.slateFor = null;
    }
    view.expand.setAttribute("aria-pressed", String(expanded));
    paint();
    if (!appeared) return;
    draw.watch(view.list);
    fitInput();
    read();
  }

  function open() {
    if (!agent || available[agent.id] !== true) return;
    if (!view) build();
    chat = {
      agentId: agent.id, conversation: null, revision: null, phase: "loading", running: false, status: "",
      rows: [], older: null, loadingOlder: false, reading: false, again: false, timer: null,
      olderHold: 0, pending: null, unsent: null, notice: null, modal: null, closed: null, out: {}, waiting: {}
    };
    if (view.draftFor !== agent.id) {
      view.draftFor = agent.id;
      view.input.value = "";
    }
    clearRows();
    layout();
    view.input.focus();
  }

  function close() {
    if (!chat) return;
    var within = view.root.contains(doc.activeElement);
    root.clearTimeout(chat.timer);
    clearRows();
    chat = null;
    closeDialogs();
    layout();
    var toggle = doc.querySelector("[data-web-chat-toggle]");
    if (within && toggle) toggle.focus();
  }

  // The rows leave the page with their previews, so none loads for a chat that is closed or replaced.
  function clearRows() {
    chat.rows = [];
    chat.waiting = {};
    draw.forget(view.list);
    view.list.innerHTML = "";
    view.pending.innerHTML = "";
  }

  // Moves to another generation of the conversation: New chat here or in another tab.
  function restart(conversation, revision) {
    var at = doc.activeElement;
    var refocus = !at || at === doc.body || view.root.contains(at);
    clearRows();
    chat.attachment = null;
    chat.conversation = conversation;
    chat.revision = typeof revision === "number" ? revision : null;
    chat.older = null;
    chat.running = false;
    chat.status = "";
    chat.pending = null;
    chat.unsent = null;
    chat.modal = null;
    closeDialogs();
    paint();
    if (refocus) view.input.focus();
    read();
  }

  // ── painting ─────────────────────────────────────────────────────────────

  function slateHtml() {
    if (chat.phase === "not_ready") return '<p class="wc-note">Chat isn’t ready on this deployment yet.</p>';
    if (chat.phase !== "ready" || chat.rows.length || chat.pending || chat.running) return "";
    return '<div class="wc-empty">' + avatarHtml(agent) + '<h2 class="wc-empty-title">Chat with ' + esc(agent.name) + "</h2>" +
      "<p>A private chat, like a DM. It uses the same instructions, connections, and memory as in Slack, and changes it makes are real.</p>" +
      '<div class="wc-starters">' + STARTERS.map(function (text) {
        return '<button type="button" class="wc-starter" data-wc="starter">' + esc(text) + "</button>";
      }).join("") + "</div></div>";
  }

  function write(node, key, html) {
    if (view[key] === html) return;
    view[key] = html;
    node.innerHTML = html;
  }

  function paint() {
    if (!visible()) return;
    write(view.slate, "slateFor", slateHtml());
    write(view.status, "statusFor", chat.running ? draw.status(chat.status || "Thinking…") : "");
    view.stop.hidden = !chat.running;
    view.stop.disabled = !!chat.out.stop;
    view.send.disabled = view.attach.disabled = !sendable();
    view.selected.hidden = !chat.attachment;
    view.selected.textContent = chat.attachment ? "Remove " + chat.attachment.file.name + " ×" : "";
    view.new.disabled = chat.phase !== "ready" || !(chat.rows.length || chat.running) || !!chat.out.new;
    view.notice.hidden = !chat.notice;
    if (chat.notice) {
      view["notice-text"].textContent = chat.notice.text;
      view.retry.hidden = !chat.notice.retry;
    }
  }

  // A notice with no retry leaves by itself, or sooner with the viewer's next action.
  function notify(text, retry, kind) {
    var mine = chat;
    var notice = mine.notice = { text: text, retry: retry || null, kind: kind || "action" };
    paint();
    if (retry) return;
    root.setTimeout(function () {
      if (mine.notice !== notice) return;
      mine.notice = null;
      if (mine === chat) paint();
    }, NOTICE_MS);
  }

  function atBottom() {
    return view.body.scrollHeight - view.body.scrollTop - view.body.clientHeight < EDGE_PX;
  }

  function toBottom() { view.body.scrollTop = view.body.scrollHeight; }

  function row(key) {
    for (var i = 0; i < chat.rows.length; i++) if (chat.rows[i].key === key) return chat.rows[i];
    return null;
  }

  // Draws a message into its own node, new or old, and leaves every other node alone.
  function place(message, before) {
    var entry = row(message.key);
    if (!entry) {
      entry = { key: message.key, node: doc.createElement("div") };
      if (before) view.list.insertBefore(entry.node, before);
      else view.list.appendChild(entry.node);
      if (!before) chat.rows.push(entry);
    }
    entry.revision = message.revision;
    entry.at = message.at;
    // A message that cannot be drawn leaves its place empty and the rest of the page as it is.
    try { draw.repaint(entry.node, message, { files: path(chat.agentId, "/files/") }); } catch (error) { entry.node.innerHTML = ""; }
    return entry;
  }

  // The viewer's own message is in the transcript, so a send of it that is still out, or that
  // gave up waiting for its answer, has nothing left to show or to offer.
  function landed(key) {
    if (chat.pending && chat.pending.key === key) {
      chat.pending = null;
      view.pending.innerHTML = "";
    }
    var unsent = chat.unsent;
    if (!unsent || unsent.key !== key) return;
    chat.unsent = null;
    if (chat.attachment === unsent.attachment) chat.attachment = null;
    if (chat.notice && chat.notice.retry === unsent.retry) chat.notice = null;
    if (view.input.value !== unsent.text) return;
    view.input.value = "";
    fitInput();
  }

  // A message a read reports for the first time goes where its time puts it. One that may sit
  // above every loaded message, while older pages are still unloaded, waits for its page, and
  // that page draws this copy if it is newer than the page's own.
  function arrive(message) {
    var rows = chat.rows;
    if (row(message.key) || typeof message.at !== "number") return place(message, null);
    var first = rows.length ? rows[0].at : null, last = rows.length ? rows[rows.length - 1].at : null;
    if (chat.older && typeof first === "number" &&
        (message.at < first || (message.at === first && message.at < last))) {
      chat.waiting[message.key] = message;
      return null;
    }
    for (var i = 0; i < rows.length; i++) {
      if (typeof rows[i].at !== "number" || rows[i].at <= message.at) continue;
      var entry = place(message, rows[i].node);
      rows.splice(i, 0, entry);
      return entry;
    }
    return place(message, null);
  }

  function apply(body, first) {
    var pinned = atBottom();
    if (body.conversation !== chat.conversation) {
      clearRows();
      chat.conversation = body.conversation;
    }
    // Too much changed for one read: the server sends the latest page, and it replaces what is held.
    if (body.resync === true && !first) {
      chat.rows = [];
      chat.waiting = {};
      draw.forget(view.list);
      view.list.innerHTML = "";
      first = true;
    }
    chat.phase = "ready";
    chat.running = body.running === true;
    chat.status = typeof body.status === "string" ? body.status : "";
    (body.messages || []).forEach(function (message) {
      arrive(message);
      if (message.clientMessageId) landed(message.clientMessageId);
    });
    (body.deleted || []).forEach(function (key) {
      var entry = row(key);
      if (!entry) {
        chat.waiting[key] = false;
        return;
      }
      draw.forget(entry.node);
      view.list.removeChild(entry.node);
      chat.rows.splice(chat.rows.indexOf(entry), 1);
    });
    chat.revision = body.revision;
    if (first) chat.older = body.olderCursor || null;
    if (chat.pending && chat.pending.revision !== null && body.revision >= chat.pending.revision) {
      chat.pending = null;
      view.pending.innerHTML = "";
    }
    chat.modal = body.modal || null;
    if (chat.closed && !shut(chat.modal)) chat.closed = null;
    if (chat.notice && chat.notice.kind === "read") chat.notice = null;
    paint();
    paintModal();
    if (pinned) toBottom();
    more();
    if (body.agentChanged === true) host.agentChanged(chat.agentId);
  }

  // ── reading ──────────────────────────────────────────────────────────────

  function schedule() {
    root.clearTimeout(chat.timer);
    if (!visible() || doc.hidden) return;
    var unreachable = chat.notice && chat.notice.kind === "read";
    chat.timer = root.setTimeout(read, chat.running && !unreachable ? POLL_RUNNING_MS : POLL_IDLE_MS);
  }

  function failed(error, text, retry, kind) {
    var code = error && error.message;
    var payload = error && error.payload;
    if (code === "chat_unavailable") return settle(chat.agentId, false);
    if (code === "chat_not_ready") {
      chat.phase = "not_ready";
      return paint();
    }
    if (code === "conversation_replaced" && payload && typeof payload.conversation === "string") {
      restart(payload.conversation, null);
      return notify("This chat was started over in another tab.");
    }
    notify(text, retry, kind);
  }

  function read() { look(false); }

  // A read after an answer was lost, to learn what the server did. Its own failure keeps the notice already shown.
  function recheck() { look(true); }

  function look(quiet) {
    var mine = chat;
    if (!mine || !visible()) return;
    if (mine.reading) {
      mine.again = true;
      return;
    }
    var sent = mine.conversation;
    var first = mine.revision === null;
    mine.reading = true;
    root.clearTimeout(mine.timer);
    function current() { return mine === chat && sent === mine.conversation && visible(); }
    get({ conversation: sent, since: mine.revision }).then(function (body) {
      if (current()) apply(body, first);
    }).catch(function (error) {
      if (current() && !(quiet && mine.notice)) failed(error, "Can’t reach Chickpea right now.", read, "read");
    }).then(function () {
      if (mine !== chat) return;
      mine.reading = false;
      if (mine.again) {
        mine.again = false;
        read();
      } else schedule();
    });
  }

  function older() {
    var mine = chat;
    if (!mine || !mine.older || mine.loadingOlder) return;
    var sent = mine.conversation;
    mine.loadingOlder = true;
    mine.olderHold = 0;
    function current() { return mine === chat && sent === mine.conversation && visible(); }
    get({ conversation: sent, before: mine.older }).then(function (body) {
      if (!current()) return;
      var height = view.body.scrollHeight;
      var anchor = mine.rows.length ? mine.rows[0].node : null;
      var added = [];
      (body.messages || []).forEach(function (message) {
        var later = mine.waiting[message.key];
        if (later === false) return;
        if (later && later.revision > message.revision) message = later;
        delete mine.waiting[message.key];
        if (!row(message.key)) added.push(place(message, anchor));
      });
      if (anchor) mine.rows = added.concat(mine.rows);
      mine.older = body.olderCursor || null;
      view.body.scrollTop += view.body.scrollHeight - height;
    }).catch(function (error) {
      mine.olderHold = Date.now() + POLL_IDLE_MS;
      if (current()) failed(error, "Couldn’t load earlier messages.", older);
    }).then(function () {
      mine.loadingOlder = false;
      more();
    });
  }

  // Loads the page above while the top of the transcript is in view, which it is until the panel is full.
  function more() {
    if (visible() && view.body.scrollTop < EDGE_PX && Date.now() >= chat.olderHold) older();
  }

  // Returning to the tab fires both a focus and a visibility event, and one read answers both.
  function wake() {
    if (!chat) return;
    if (!visible() || doc.hidden) root.clearTimeout(chat.timer);
    else if (!chat.reading) read();
  }

  // ── sending ──────────────────────────────────────────────────────────────

  function fitInput() {
    view.input.style.height = "auto";
    view.input.style.height = Math.min(view.input.scrollHeight, COMPOSER_MAX_PX) + "px";
  }

  // New chat ends the conversation a message typed now would go to.
  function sendable() { return chat.phase === "ready" && !chat.pending && !chat.out.new; }

  function clearAttachment() {
    chat.attachment = null;
    if (chat.unsent && chat.unsent.attachment) {
      chat.unsent = null;
      chat.notice = null;
    }
    paint();
  }

  async function deliverMessage(mine, key, body, attachment) {
    if (attachment) {
      if (!attachment.token) {
        var file = attachment.file;
        var chunks = [];
        for (var i = 0; i < file.size; i += 524288) {
          var bytes = new Uint8Array(await file.slice(i, i + 524288).arrayBuffer());
          var binary = "";
          for (var j = 0; j < bytes.length; j += 8192) {
            binary += String.fromCharCode.apply(null, bytes.subarray(j, j + 8192));
          }
          chunks.push(root.btoa(binary));
        }
        if (chat !== mine || mine.conversation !== body.conversation) return;
        var staged = await post("/upload", key, { conversation: body.conversation, name: file.name, chunks: chunks });
        if (!staged || !staged.upload) throw new Error("upload_failed");
        attachment.token = staged.upload;
      }
      if (chat !== mine || mine.conversation !== body.conversation) return;
      body.upload = attachment.token;
    }
    return deliver("/messages", key, body, 0);
  }

  function send(text, key, attachment) {
    var mine = chat;
    mine.pending = { key: key, revision: null };
    mine.unsent = null;
    mine.notice = null;
    view.pending.innerHTML = draw.message({ from: "person", sender: { name: "" }, text: { type: "plain_text", text: text }, names: [] }, {});
    paint();
    toBottom();
    deliverMessage(mine, key, { conversation: mine.conversation, text: text }, attachment).then(function (body) {
      if (mine !== chat || !mine.pending || mine.pending.key !== key) return;
      mine.pending.revision = body && typeof body.revision === "number" ? body.revision : 0;
      mine.running = true;
      paint();
      read();
    }, function (error) {
      if (mine !== chat || !mine.pending || mine.pending.key !== key) return;
      mine.pending = null;
      view.pending.innerHTML = "";
      if (!view.input.value) {
        view.input.value = text;
        fitInput();
      }
      paint();
      if (attachment && error.message === "invalid_message") attachment.token = null;
      if (attachment && view.input.value === text) mine.attachment = attachment;
      var retry = function () { resend(text, key, attachment); };
      if (attachment && mine.attachment !== attachment) retry = null;
      failed(error, error.message === "files_full"  ? "This chat is full. Start a new chat to attach a file."
        : error.message === "store_files_full" ? "File storage is full. Try again later."
        : "Your message wasn’t sent.", retry);
      if (retry && mine === chat) mine.unsent = { key: key, text: text, retry: retry, attachment: attachment };
      if (lost(error)) recheck();
    });
  }

  // Sends the message that failed, whatever the composer holds by now, under its first key,
  // so one the server did take is not doubled.
  function resend(text, key, attachment) {
    if (!chat || !sendable()) return;
    if (view.input.value === text) {
      view.input.value = "";
      fitInput();
    }
    if (chat.attachment === attachment) chat.attachment = null;
    send(text, key, attachment);
  }

  function submit() {
    if (!chat || !sendable()) return;
    var text = view.input.value;
    var attachment = chat.attachment;
    if (!text.trim() && !attachment) return;
    if (chat.unsent && chat.unsent.text === text && chat.unsent.attachment === attachment) return chat.unsent.retry();
    chat.attachment = null;
    view.input.value = "";
    fitInput();
    send(text, newKey(), attachment);
  }

  // One action of the viewer's on `slot`: a message, a modal, Stop or New chat. Nothing else
  // goes out for that slot until this settles. Until then `how.lock`, the control pressed, is
  // disabled and `how.hold`, the message or modal body around it, takes no input, so nothing
  // the viewer could change there is left unsent. `how.failed` runs when the action did not happen.
  function act(slot, rest, body, done, how) {
    var mine = chat;
    if (mine.out[slot]) return;
    how = how || {};
    var key = how.key || newKey();
    var focused = doc.activeElement;
    var taken = !!focused && (focused === how.lock || (!!how.hold && how.hold.contains(focused)));
    var parked = null;
    function busy(on) {
      if (on) mine.out[slot] = true;
      else delete mine.out[slot];
      if (how.lock) how.lock.disabled = on;
      if (how.hold) how.hold.inert = on;
      if (taken) refocus(on);
      paint();
    }
    // A control that stops taking input drops the focus, and a dialog must keep it.
    function refocus(on) {
      var kind = topDialog();
      var at = doc.activeElement;
      if (on) parked = kind ? view[kind].querySelector('[data-wc="dialog-cancel"]') : null;
      if (on && parked) parked.focus();
      else if (!on && view.root.contains(focused) && (!at || at === doc.body || at === focused || at === parked)) focused.focus();
    }
    mine.notice = null;
    busy(true);
    deliver(rest, key, body, 0).then(function (answer) {
      if (mine !== chat) return;
      busy(false);
      done(answer || {});
    }, function (error) {
      if (mine !== chat) return;
      busy(false);
      // The answer is for a conversation New chat has replaced since, here or in another tab.
      if (body.conversation !== mine.conversation) return;
      // The same action is still being answered, from a retry or another tab.
      if (error && error.message === "request_in_progress") return read();
      if (how.failed) how.failed(error);
      if (error && error.message === "stale_control") {
        notify("That changed. Here’s the latest.");
        return read();
      }
      failed(error, "That didn’t go through.", lost(error) ? function () { act(slot, rest, body, done, Object.assign({}, how, { key: key })); } : null);
    });
  }

  // ── presses ──────────────────────────────────────────────────────────────

  function picked(control) {
    var list = control.tagName === "SELECT" ? control.options : control.querySelectorAll("input");
    var on = control.tagName === "SELECT" ? "selected" : "checked";
    var indexes = [];
    for (var i = 0; i < list.length; i++) {
      var value = list[i].getAttribute("value");
      if (list[i][on] && value) indexes.push(Number(value));
    }
    return indexes;
  }

  function many(control) { return control.tagName === "FIELDSET" || control.getAttribute("multiple") !== null; }

  // What the viewer entered in a message's or a modal's controls, by control token.
  function values(node) {
    var out = {};
    var controls = node.querySelectorAll("[data-sk-control]");
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      var token = control.getAttribute("data-sk-control");
      if (control.tagName === "BUTTON") continue;
      if (control.tagName === "INPUT" || control.tagName === "TEXTAREA") out[token] = control.value;
      else if (many(control)) out[token] = picked(control);
      else if (picked(control).length) out[token] = picked(control)[0];
    }
    return out;
  }

  // The message or modal a control was drawn in, with the revision its tokens were issued for.
  function drawnIn(control) {
    if (chat.modal && view.modalBody && view.modalBody.contains(control)) return { key: chat.modal.key, revision: chat.modal.revision, node: view.modalBody };
    for (var i = 0; i < chat.rows.length; i++) if (chat.rows[i].node.contains(control)) return chat.rows[i];
    return null;
  }

  function press(control, target, extra) {
    var entered = values(target.node);
    act("press:" + target.key, "/press", Object.assign({
      conversation: chat.conversation, message: target.key, messageRevision: target.revision,
      control: control.getAttribute("data-sk-control")
    }, Object.keys(entered).length ? { values: entered } : {}, extra || {}), function (answer) {
      if (answer.errors) fieldErrors(answer.errors);
      else read();
    }, { lock: control, hold: target.node });
  }

  function pressButton(control) {
    var target = drawnIn(control);
    if (!target || chat.out["press:" + target.key]) return;
    var title = control.getAttribute("data-sk-confirm-title");
    if (title === null) return press(control, target);
    confirmDialog({
      title: title, text: control.getAttribute("data-sk-confirm-text") || "",
      ok: control.getAttribute("data-sk-confirm-ok") || "Confirm", cancel: control.getAttribute("data-sk-confirm-cancel") || "Cancel",
      danger: control.getAttribute("data-sk-confirm-style") === "danger"
    }, function () { press(control, target); });
  }

  // ── dialogs, in Admin's dialog ───────────────────────────────────────────

  function openDialog(kind, label, inner, onOk) {
    var prior = doc.activeElement;
    dialogs[kind] = { onOk: onOk, prior: prior && view.root.contains(prior) ? prior : view.input };
    view[kind].innerHTML = '<div class="modal-backdrop wc-backdrop"><form class="modal-card wc-dialog" data-wc-dialog="' + kind + '" role="dialog" aria-modal="true" aria-label="' + esc(label) + '">' + inner + "</form></div>";
    shield();
    view[kind].querySelector('[data-wc="dialog-cancel"]').focus();
  }

  function closeDialog(kind) {
    var was = dialogs[kind];
    if (!was) return;
    if (kind === "modal") {
      closeDialog("confirm");
      view.modalBody = null;
    }
    dialogs[kind] = null;
    view[kind].innerHTML = "";
    shield();
    if (chat) (view.root.contains(was.prior) ? was.prior : view.input).focus();
  }

  function topDialog() { return dialogs.confirm ? "confirm" : dialogs.modal ? "modal" : null; }

  // A modal that arrived while the confirmation was up opens now.
  function closeConfirm() {
    closeDialog("confirm");
    if (!dialogs.modal) paintModal();
  }

  function closeDialogs() {
    closeDialog("confirm");
    closeDialog("modal");
  }

  // Everything under the top dialog is out of reach of the pointer and the keyboard.
  function shield() {
    view.panel.inert = !!(dialogs.modal || dialogs.confirm);
    view.modal.inert = !!dialogs.confirm;
  }

  // Keeps Tab inside the top dialog: Admin's page behind the backdrop is not inert.
  function trap(event, slot) {
    var held = view.modalBody && view.modalBody.inert ? view.modalBody : null;
    var controls = Array.prototype.filter.call(slot.querySelectorAll(FOCUSABLE), function (control) {
      return !control.disabled && !control.hidden && !(held && held.contains(control));
    });
    var edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
    if (doc.activeElement !== edge && slot.contains(doc.activeElement)) return;
    event.preventDefault();
    (event.shiftKey ? controls[controls.length - 1] : controls[0]).focus();
  }

  function footHtml(cancel, ok, danger) {
    return '<div class="modal-foot"><button type="button" class="btn btn-ghost" data-wc="dialog-cancel">' + esc(cancel) + '</button><span class="spacer"></span>' +
      '<button type="submit" class="btn ' + (danger ? "btn-danger" : "btn-primary") + '" data-wc-part="dialog-ok">' + esc(ok) + "</button></div>";
  }

  function confirmDialog(options, onOk) {
    openDialog("confirm", options.title,
      '<h2 class="modal-title">' + esc(options.title) + '</h2><p class="modal-body">' + esc(options.text) + "</p>" +
      footHtml(options.cancel, options.ok, options.danger), onOk);
  }

  function label(text, fallback) { return text && typeof text.text === "string" && text.text ? text.text : fallback; }

  function modalMessage(modal) {
    return { from: "agent", sender: { name: "" }, blocks: modal.blocks, names: modal.names || [] };
  }

  // A modal the viewer closed or submitted, until the server stops reporting that revision of it.
  function shut(modal) {
    return !!chat.closed && !!modal && chat.closed.key === modal.key && chat.closed.revision === modal.revision;
  }

  // Shows the modal the server reports open, and repaints it in place so what the viewer typed stays.
  function paintModal() {
    var modal = chat.modal;
    if (!modal || shut(modal) || (dialogs.modal && dialogs.modal.key !== modal.key)) closeDialog("modal");
    if (!modal || shut(modal)) return;
    var open = dialogs.modal;
    var title = label(modal.title, "Form");
    var cancel = label(modal.close, "Cancel");
    var ok = label(modal.submit, "Submit");
    if (!open) {
      // A confirmation is answered first, and the modal opens with the read after.
      if (dialogs.confirm) return;
      openDialog("modal", title,
        '<h2 class="modal-title" data-wc-part="modal-title">' + esc(title) + '</h2><div class="wc-form"><div data-wc-part="modal-body"></div></div>' +
        footHtml(cancel, ok, false), submitModal);
      dialogs.modal.key = modal.key;
      view.modalBody = part("modal-body");
    } else if (open.revision !== modal.revision) {
      view.modal.querySelector("[data-wc-dialog]").setAttribute("aria-label", title);
      part("modal-title").textContent = title;
      view.modal.querySelector('[data-wc="dialog-cancel"]').textContent = cancel;
      view.modal.querySelector('[data-wc-part="dialog-ok"]').textContent = ok;
    }
    dialogs.modal.revision = modal.revision;
    // A modal that cannot be drawn stays shut, as a message that cannot be drawn stays empty.
    try { draw.repaint(view.modalBody, modalMessage(modal), {}); } catch (error) {
      chat.closed = modal;
      return closeDialog("modal");
    }
    var firstControl = view.modalBody.querySelectorAll("[data-sk-control]")[0];
    if (!open && firstControl) firstControl.focus();
  }

  function submitModal() {
    var modal = chat.modal;
    var body = { conversation: chat.conversation, message: modal.key, messageRevision: modal.revision, values: values(view.modalBody) };
    if (modal.token) body.control = modal.token;
    act("press:" + modal.key, "/press", body, function (answer) {
      if (answer.errors) return fieldErrors(answer.errors);
      chat.closed = modal;
      closeDialog("modal");
      read();
    }, { lock: view.modal.querySelector('[data-wc-part="dialog-ok"]'), hold: view.modalBody });
  }

  // Cancel or Escape on the top dialog. Closing a modal tells the server, so it stays closed after a reload.
  function dismiss(kind) {
    var modal = chat.modal;
    if (kind === "confirm") return closeConfirm();
    if (!modal) return closeDialog(kind);
    if (chat.out["press:" + modal.key]) return;
    chat.closed = modal;
    closeDialog("modal");
    act("press:" + modal.key, "/press", { conversation: chat.conversation, message: modal.key, messageRevision: modal.revision, dismiss: true }, read, {
      // The server still holds the modal open, so the viewer gets it back.
      failed: function (error) {
        chat.closed = null;
        if (lost(error)) recheck();
        else paintModal();
      }
    });
  }

  function fieldErrors(errors) {
    if (!view.modalBody) return;
    var old = view.modalBody.querySelectorAll("[data-wc-error]");
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
    var controls = view.modalBody.querySelectorAll("[data-sk-control]");
    var focused = false;
    for (var j = 0; j < controls.length; j++) {
      var control = controls[j];
      var message = errors[control.getAttribute("data-sk-control")];
      if (typeof message !== "string" || !message) continue;
      var note = doc.createElement("p");
      note.className = "field-error";
      note.setAttribute("data-wc-error", "");
      note.setAttribute("role", "alert");
      note.textContent = message;
      control.parentNode.insertBefore(note, control.nextSibling);
      if (!focused) control.focus();
      focused = true;
    }
  }

  // ── events ───────────────────────────────────────────────────────────────

  var ACTIONS = {
    close: close,
    expand: function () {
      expanded = !expanded;
      layout();
    },
    new: function () {
      confirmDialog({
        title: "Start a new chat?", text: "This clears the current chat. Changes already saved to the Agent stay.",
        ok: "New chat", cancel: "Cancel", danger: false
      }, function () {
        act("new", "/new", { conversation: chat.conversation }, function (answer) { restart(answer.conversation, answer.revision); });
      });
    },
    attach: function () { view.file.click(); },
    remove: function () { clearAttachment(); view.input.focus(); },
    stop: function () { act("stop", "/stop", { conversation: chat.conversation }, read); },
    retry: function () {
      var retry = chat.notice && chat.notice.retry;
      chat.notice = null;
      paint();
      if (retry) retry();
    },
    starter: function (target) {
      if (sendable()) send(target.textContent, newKey());
    },
    "dialog-cancel": function (target) { dismiss(target.closest("[data-wc-dialog]").getAttribute("data-wc-dialog")); }
  };

  function clicked(event) {
    if (!chat) return;
    var action = event.target.closest("[data-wc]");
    if (action) return ACTIONS[action.getAttribute("data-wc")](action);
    var control = event.target.closest("[data-sk-control]");
    if (control && control.tagName === "BUTTON") pressButton(control);
  }

  function changed(event) {
    if (!chat) return;
    var control = event.target.closest("[data-sk-control]");
    if (!control || (view.modalBody && view.modalBody.contains(control))) return;
    if (control.tagName !== "SELECT" && control.tagName !== "FIELDSET") return;
    var target = drawnIn(control);
    var choice = picked(control);
    if (target) press(control, target, { choice: many(control) ? choice : choice[0] });
  }

  function submitted(event) {
    event.preventDefault();
    if (!chat) return;
    var form = event.target.closest("[data-wc-dialog]");
    if (!form) return submit();
    var kind = form.getAttribute("data-wc-dialog");
    var onOk = dialogs[kind].onOk;
    if (kind === "confirm") closeConfirm();
    onOk();
  }

  function keyed(event) {
    if (!chat) return;
    var kind = topDialog();
    if (kind) {
      if (event.key === "Escape") dismiss(kind);
      else if (event.key === "Tab") trap(event, view[kind]);
      return;
    }
    // Safari reports the Enter that commits an IME composition as not composing, with key code 229.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229 || event.target !== view.input) return;
    event.preventDefault();
    submit();
  }

  function attach(adminHost) {
    host = adminHost;
    doc.addEventListener("click", function (event) {
      if (!event.target || !event.target.closest || !event.target.closest("[data-web-chat-toggle]")) return;
      if (visible()) close();
      else open();
    });
    // On the document, so a dialog still hears Escape and Tab when the focus has left it.
    doc.addEventListener("keydown", keyed);
    doc.addEventListener("visibilitychange", wake);
    root.addEventListener("focus", wake);
    return { buttonHtml: buttonHtml, show: show };
  }

  root.ChickpeaWebChat = { attach: attach };
})(typeof globalThis !== "undefined" ? globalThis : window);
