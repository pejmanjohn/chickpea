// Draws a web chat display message (src/web-chat/display-model.ts) the way
// Slack draws the message it came from. Every function returns an HTML string.
// The display model is untrusted here: text reaches the page only through
// esc(), a URL only through href() or imageSrc(), and no attribute name or tag
// comes from the input. See docs/design/agent-web-chat.md, "Rendering".
(function (root) {
  "use strict";

  var TYPES = {
    blocks: ["markdown", "section", "context", "actions", "input", "table", "data_table", "card", "carousel", "container", "data_visualization"],
    elements: ["button", "static_select", "multi_static_select", "checkboxes", "users_select", "multi_users_select",
      "conversations_select", "multi_conversations_select", "datepicker", "timepicker", "datetimepicker",
      "plain_text_input", "number_input", "email_text_input", "url_text_input"],
    text: ["mrkdwn", "plain_text"],
    cells: ["raw_text", "raw_number"],
    charts: ["pie", "bar", "line", "area"],
    chunks: ["markdown_text", "task_update"]
  };

  var EMOJI = {
    white_check_mark: "✅", heavy_check_mark: "✔️", ballot_box_with_check: "☑️", x: "❌",
    heavy_multiplication_x: "✖️", warning: "⚠️", information_source: "ℹ️", no_entry_sign: "🚫",
    key: "🔑", lock: "🔒", leftwards_arrow_with_hook: "↩️", raising_hand: "🙋", wave: "👋",
    eyes: "👀", "+1": "👍", thumbsup: "👍", "-1": "👎", thumbsdown: "👎", pray: "🙏",
    tada: "🎉", rocket: "🚀", ship: "🚢", sparkles: "✨", bulb: "💡", memo: "📝", link: "🔗",
    calendar: "📅", bell: "🔔", mag: "🔍", gear: "⚙️", hammer_and_wrench: "🛠️", zap: "⚡", fire: "🔥",
    hourglass_flowing_sand: "⏳", large_blue_circle: "🔵", large_green_circle: "🟢", red_circle: "🔴",
    white_circle: "⚪", question: "❓", exclamation: "❗", heart: "❤️", star: "⭐", "100": "💯",
    thinking_face: "🤔", robot_face: "🤖", speech_balloon: "💬", email: "✉️", pushpin: "📌",
    bar_chart: "📊", chart_with_upwards_trend: "📈", point_right: "👉", arrow_right: "➡️"
  };

  var ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  var ENTITIES = { amp: "&", lt: "<", gt: ">" };
  var OPEN = "\uE000";
  var CLOSE = "\uE001";
  var WORD = /[\p{L}\p{N}]/u;
  var MAX_DEPTH = 8;

  function hash(text) {
    var sum = 2166136261;
    for (var i = 0; i < text.length; i++) sum = Math.imul(sum ^ text.charCodeAt(i), 16777619);
    return sum >>> 0;
  }

  // Names a text, so a redraw can tell whether it changed.
  function drawn(text) { return text.length.toString(36) + "." + hash(text).toString(36); }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) { return ESCAPES[ch]; });
  }

  // Slack escapes exactly these three in text it sends. One pass, so `&amp;lt;` reads `&lt;`.
  function decode(text) {
    return text.replace(/&(amp|lt|gt);/g, function (_, name) { return ENTITIES[name]; });
  }

  function str(value) { return typeof value === "string" ? value : ""; }
  function arr(value) { return Array.isArray(value) ? value : []; }
  function own(table, key) { return typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key); }

  function parsed(value, protocols) {
    try {
      var url = new URL(str(value).trim());
      return protocols.indexOf(url.protocol) >= 0 && !url.username && !url.password ? url.href : null;
    } catch (_) {
      return null;
    }
  }
  function href(value) { return parsed(value, ["http:", "https:", "mailto:"]); }
  function imageSrc(value) { return parsed(value, ["http:", "https:"]); }

  function anchor(url, inner, cls) {
    return '<a class="' + cls + '" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + inner + "</a>";
  }

  // A skin tone follows its emoji as a second name, and the emoji draws without it.
  function emoji(text) {
    return text.replace(/:([a-z0-9_+-]{1,40}):(?::skin-tone-[2-6]:)?/g, function (whole, name) { return own(EMOJI, name) ? EMOJI[name] : whole; });
  }

  // ── dates ────────────────────────────────────────────────────────────────

  function intl(ms, zone, fields) {
    fields.timeZone = zone;
    return new Intl.DateTimeFormat("en-US", fields).format(ms);
  }

  function dayNumber(ms, zone) {
    var parts = intl(ms, zone, { year: "numeric", month: "2-digit", day: "2-digit" }).split("/");
    return Date.UTC(Number(parts[2]), Number(parts[0]) - 1, Number(parts[1])) / 86400000;
  }

  function ordinalDay(ms, zone) {
    var day = Number(intl(ms, zone, { day: "numeric" }));
    var tail = day % 100 >= 11 && day % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] || "th";
    return day + tail;
  }

  function pretty(ms, opts, plainDate) {
    var days = dayNumber(ms, opts.timeZone) - dayNumber(opts.now == null ? Date.now() : opts.now, opts.timeZone);
    return days === 0 ? "today" : days === -1 ? "yesterday" : days === 1 ? "tomorrow" : plainDate(ms, opts);
  }

  function longDate(month, weekday) {
    return function (ms, opts) {
      var zone = opts.timeZone;
      return (weekday ? intl(ms, zone, { weekday: "long" }) + ", " : "") +
        intl(ms, zone, { month: month }) + " " + ordinalDay(ms, zone) + ", " + intl(ms, zone, { year: "numeric" });
    };
  }

  var DATE_TOKENS = {
    time: function (ms, opts) { return intl(ms, opts.timeZone, { hour: "numeric", minute: "2-digit" }); },
    time_secs: function (ms, opts) { return intl(ms, opts.timeZone, { hour: "numeric", minute: "2-digit", second: "2-digit" }); },
    date_num: function (ms, opts) { return new Date(dayNumber(ms, opts.timeZone) * 86400000).toISOString().slice(0, 10); },
    date: longDate("long", false),
    date_short: function (ms, opts) { return intl(ms, opts.timeZone, { month: "short", day: "numeric", year: "numeric" }); },
    date_long: longDate("long", true)
  };
  ["date", "date_short", "date_long"].forEach(function (name) {
    DATE_TOKENS[name + "_pretty"] = function (ms, opts) { return pretty(ms, opts, DATE_TOKENS[name]); };
  });

  // Slack's `<!date^…>` format, or null when it names a token this does not know.
  function formatDate(ms, format, opts) {
    var known = true;
    var text = format.replace(/\{([a-z_]+)\}/g, function (_, name) {
      if (!own(DATE_TOKENS, name)) { known = false; return ""; }
      return DATE_TOKENS[name](ms, opts);
    });
    return known ? text : null;
  }

  // ── `<…>` tokens ─────────────────────────────────────────────────────────

  function nameAtom(sigil, ref, ctx) {
    var name = /^\d+$/.test(ref) ? ctx.names[Number(ref)] : null;
    var known = name && typeof name.name === "string";
    var channel = known ? name.kind === "channel" : sigil === "#";
    var text = (channel ? "#" : "@") + (known ? name.name : channel ? "private-channel" : "someone");
    return { html: '<span class="sk-mention">' + esc(text) + "</span>", code: text };
  }

  function dateAtom(match, ctx) {
    var ms = Number(match[1]) * 1000;
    var fallback = decode(match[4] || "");
    var text = fallback;
    try { text = formatDate(ms, match[2], ctx.opts) || fallback; } catch (_) { /* an unknown time zone keeps the fallback */ }
    var time = '<time class="sk-date" datetime="' + esc(new Date(ms).toISOString()) + '">' + esc(text) + "</time>";
    var url = match[3] ? href(decode(match[3])) : null;
    return { html: url ? anchor(url, time, "sk-link") : time, code: text };
  }

  function atomFor(body, whole, ctx) {
    var first = body.charAt(0);
    if (first === "@" || first === "#") return nameAtom(first, body.slice(1).split("|")[0], ctx);
    if (/^!subteam\^/i.test(body)) return nameAtom("@", "", ctx);
    var date = /^!date\^(\d{1,12})\^([^|^]*)(?:\^([^|]*))?(?:\|(.*))?$/.exec(body);
    if (date) return dateAtom(date, ctx);
    var broadcast = /^!(here|channel|everyone)(?:\|.*)?$/i.exec(body);
    if (broadcast) {
      var word = "@" + broadcast[1].toLowerCase();
      return { html: '<span class="sk-mention">' + word + "</span>", code: word };
    }
    var literal = { html: esc(decode(whole)), code: decode(whole) };
    if (ctx.markdown) {
      var auto = /^(?:https?:\/\/|mailto:)/i.test(body) ? href(body) : null;
      return auto ? { html: anchor(auto, esc(body), "sk-link"), code: whole } : null;
    }
    if (first === "!") return literal;
    var bar = body.indexOf("|");
    var target = decode(bar < 0 ? body : body.slice(0, bar));
    var label = bar < 0 ? "" : decode(body.slice(bar + 1));
    var url = href(target);
    if (!url) return label ? { html: esc(label), code: label } : literal;
    return { html: anchor(url, esc(emoji(label || target)), "sk-link"), code: label || target };
  }

  // Step one of every grammar: each `<…>` token leaves the text before any
  // other parsing, and returns as finished HTML where its placeholder lands.
  function tokenize(text, names, opts, markdown) {
    var ctx = { names: arr(names), opts: opts || {}, markdown: markdown, atoms: [], text: "" };
    ctx.text = str(text).replace(/[\uE000\uE001]/g, "").replace(/<([^<>\n]+)>/g, function (whole, body) {
      var atom = atomFor(body, whole, ctx);
      if (!atom) return whole;
      ctx.atoms.push(atom);
      return OPEN + (ctx.atoms.length - 1) + CLOSE;
    });
    return ctx;
  }

  function atoms(text, ctx, field) {
    return text.replace(/\uE000(\d+)\uE001/g, function (_, index) { return ctx.atoms[index] ? ctx.atoms[index][field] : ""; });
  }

  function leaf(raw, ctx) {
    return atoms(esc(emoji(decode(raw))), ctx, "html");
  }

  // Code keeps its characters: a token inside it reads as its text, not as a link or a chip.
  function codeText(raw, ctx) {
    var text = atoms(raw, ctx, "code");
    return esc(ctx.markdown ? text : decode(text));
  }

  // ── inline rules ─────────────────────────────────────────────────────────

  function find(rule, text, from) {
    rule.re.lastIndex = from;
    var match;
    while ((match = rule.re.exec(text))) {
      if (!rule.ok || rule.ok(text, match)) return match;
      rule.re.lastIndex = match.index + 1;
    }
    return null;
  }

  // The earliest match of any rule wins, and the first rule wins a tie.
  function scan(text, rules, ctx) {
    var out = "";
    var pos = 0;
    var next = [];
    for (;;) {
      var best = -1;
      for (var i = 0; i < rules.length; i++) {
        if (next[i] === undefined || (next[i] && next[i].index < pos)) next[i] = find(rules[i], text, pos);
        if (next[i] && (best < 0 || next[i].index < next[best].index)) best = i;
      }
      if (best < 0) return out + leaf(text.slice(pos), ctx);
      var match = next[best];
      out += leaf(text.slice(pos, match.index), ctx) + rules[best].html(match, ctx);
      pos = match.index + match[0].length;
      next[best] = undefined;
    }
  }

  function afterWord(text, match) { return match.index > 0 && WORD.test(text.charAt(match.index - 1)); }
  function notAfterWord(text, match) { return !afterWord(text, match); }
  function notAfter(chars) {
    return function (text, match) { return !afterWord(text, match) && chars.indexOf(text.charAt(match.index - 1) || " ") < 0; };
  }

  function wrap(tag, rules, group) {
    return function (match, ctx) { return "<" + tag + ">" + scan(match[group || 1], rules(), ctx) + "</" + tag + ">"; };
  }

  var URL_RULE = {
    re: /https?:\/\/[^\s<>\uE000\uE001]*[^\s<>\uE000\uE001.,;:!?)\]'"*_~]/g,
    ok: notAfterWord,
    html: function (match, ctx) {
      var url = href(decode(match[0]));
      return url ? anchor(url, leaf(match[0], ctx), "sk-link") : leaf(match[0], ctx);
    }
  };

  var MRKDWN = [
    { re: /`([^`\n]+)`/g, html: function (match, ctx) { return '<code class="sk-code">' + codeText(match[1], ctx) + "</code>"; } },
    { re: /\*(?=\S)([^*\n]*?[^*\s])\*(?![\p{L}\p{N}*])/gu, ok: notAfter("*"), html: wrap("strong", function () { return MRKDWN; }) },
    { re: /_(?=\S)([^_\n]*?[^_\s])_(?![\p{L}\p{N}_])/gu, ok: notAfter("_"), html: wrap("em", function () { return MRKDWN; }) },
    { re: /~(?=\S)([^~\n]*?[^~\s])~(?![\p{L}\p{N}~])/gu, ok: notAfter("~"), html: wrap("s", function () { return MRKDWN; }) },
    URL_RULE
  ];

  function markdownLink(match, ctx) {
    var image = match[0].charAt(0) === "!";
    var label = image ? leaf(match[1], ctx) : scan(match[1], MARKDOWN, ctx);
    var url = /[\uE000\uE001]/.test(match[2]) ? null : href(match[2].replace(/\\(.)/g, "$1"));
    return url ? anchor(url, label, "sk-link") : label;
  }

  var MARKDOWN = [
    { re: /\\([!-\/:-@\[-`{-~])/g, html: function (match) { return esc(match[1]); } },
    {
      re: /(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g,
      ok: function (text, match) { return text.charAt(match.index - 1) !== "`"; },
      html: function (match, ctx) { return '<code class="sk-code">' + codeText(match[2], ctx) + "</code>"; }
    },
    { re: /!?\[((?:\\.|[^\[\]\\\n])*)\]\(\s*<?((?:\\.|[^\s()<>\\]|\([^\s()<>\\]*\))+)>?(?:\s+"[^"\n]*")?\s*\)/g, html: markdownLink },
    { re: /\*\*(?=\S)([^\n]*?\S)\*\*(?!\*)/g, html: wrap("strong", function () { return MARKDOWN; }) },
    { re: /__(?=\S)([^\n]*?\S)__(?![\p{L}\p{N}_])/gu, ok: notAfterWord, html: wrap("strong", function () { return MARKDOWN; }) },
    { re: /\*(?=[^\s*])([^*\n]*?[^\s*])\*/g, ok: notAfter("*"), html: wrap("em", function () { return MARKDOWN; }) },
    { re: /_(?=[^\s_])([^_\n]*?[^\s_])_(?![\p{L}\p{N}_])/gu, ok: notAfter("_"), html: wrap("em", function () { return MARKDOWN; }) },
    { re: /~~(?=\S)([^\n]*?\S)~~/g, html: wrap("s", function () { return MARKDOWN; }) },
    URL_RULE
  ];

  function lines(text, rules, ctx) {
    return text.split("\n").map(function (line) { return scan(line, rules, ctx); }).join("<br>");
  }

  function pre(code, ctx) {
    return '<pre class="sk-pre"><code>' + codeText(code.replace(/^\n/, "").replace(/\n$/, ""), ctx) + "</code></pre>";
  }

  // ── mrkdwn: section and context text ─────────────────────────────────────

  function mrkdwnProse(text, ctx) {
    var out = [];
    var quote = [];
    var plain = [];
    function flush() {
      if (quote.length) out.push('<blockquote class="sk-quote">' + lines(quote.join("\n"), MRKDWN, ctx) + "</blockquote>");
      if (plain.length) out.push(lines(plain.join("\n"), MRKDWN, ctx));
      quote = [];
      plain = [];
    }
    text.split("\n").forEach(function (line) {
      var quoted = /^(?:&gt;|>) ?(.*)$/.exec(line);
      if (quoted ? plain.length : quote.length) flush();
      (quoted ? quote : plain).push(quoted ? quoted[1] : line);
    });
    flush();
    return out.join("");
  }

  function mrkdwn(text, names, opts) {
    var ctx = tokenize(text, names, opts, false);
    return ctx.text.split(/```([\s\S]*?)(?:```|$)/).map(function (part, index, parts) {
      if (index % 2) return pre(part, ctx);
      var prose = part.replace(index > 0 ? /^\n/ : /^(?!)/, "").replace(index < parts.length - 1 ? /\n$/ : /^(?!)/, "");
      return prose ? mrkdwnProse(prose, ctx) : "";
    }).join("");
  }

  // ── Slack's markdown subset: markdown blocks and streamed text ───────────

  var FENCE = /^\s{0,3}(```|~~~)/;
  var HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
  var RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  var QUOTE = /^\s{0,3}>\s?(.*)$/;
  var ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;
  var DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

  function row(line) {
    var cells = [];
    var cell = "";
    var body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    for (var i = 0; i < body.length; i++) {
      var ch = body.charAt(i);
      if (ch === "\\" && body.charAt(i + 1) === "|") { cell += "|"; i++; }
      else if (ch === "|") { cells.push(cell.trim()); cell = ""; }
      else cell += ch;
    }
    cells.push(cell.trim());
    return cells;
  }

  function markdownTable(header, divider, body, ctx) {
    var aligns = row(divider).map(function (cell) {
      return /^:-+:$/.test(cell) ? "center" : /-:$/.test(cell) ? "right" : "left";
    });
    function cellsHtml(cells, tag) {
      return "<tr>" + aligns.map(function (align, index) {
        return "<" + tag + ' class="sk-al-' + align + '">' + scan(cells[index] || "", MARKDOWN, ctx) + "</" + tag + ">";
      }).join("") + "</tr>";
    }
    return '<div class="sk-table-wrap"><table class="sk-table"><thead>' + cellsHtml(row(header), "th") + "</thead><tbody>" +
      body.map(function (line) { return cellsHtml(row(line), "td"); }).join("") + "</tbody></table></div>";
  }

  function markdownList(items, ctx) {
    var pos = 0;
    function level(indent) {
      var first = items[pos];
      var html = "";
      while (pos < items.length && items[pos].indent >= indent) {
        var item = items[pos++];
        var task = /^\[([ xX])\]\s+/.exec(item.text);
        var box = task ? '<input type="checkbox" class="sk-task-box" disabled' + (task[1] === " " ? "" : " checked") + "> " : "";
        var nested = pos < items.length && items[pos].indent > item.indent ? level(items[pos].indent) : "";
        html += (task ? '<li class="sk-task-item">' : "<li>") + box + lines(task ? item.text.slice(task[0].length) : item.text, MARKDOWN, ctx) + nested + "</li>";
      }
      return first.start === null
        ? '<ul class="sk-list">' + html + "</ul>"
        : '<ol class="sk-list"' + (first.start === 1 ? "" : ' start="' + first.start + '"') + ">" + html + "</ol>";
    }
    return level(items[0].indent);
  }

  function startsBlock(line, next) {
    return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) ||
      (line.indexOf("|") >= 0 && next !== undefined && DIVIDER.test(next) && next.indexOf("-") >= 0);
  }

  function markdownBlocks(source, ctx, depth) {
    var out = [];
    var i = 0;
    while (i < source.length) {
      var line = source[i];
      var fence = FENCE.exec(line);
      var match;
      if (!line.trim()) { i++; continue; }
      if (fence) {
        var code = [];
        for (i++; i < source.length && source[i].trim() !== fence[1]; i++) code.push(source[i]);
        i++;
        out.push(pre(code.join("\n"), ctx));
      } else if ((match = HEADING.exec(line))) {
        out.push('<h3 class="sk-h">' + scan(match[1], MARKDOWN, ctx) + "</h3>");
        i++;
      } else if (RULE.test(line)) {
        out.push('<hr class="sk-hr">');
        i++;
      } else if (QUOTE.test(line)) {
        var quoted = [];
        // The deepest quote drawn holds the text of every quote inside it.
        for (; i < source.length && (match = QUOTE.exec(source[i])); i++) {
          quoted.push(depth < MAX_DEPTH ? match[1] : match[1].replace(/^(?:\s{0,3}>\s?)+/, ""));
        }
        out.push('<blockquote class="sk-quote">' + markdownBlocks(quoted, ctx, depth + 1) + "</blockquote>");
      } else if (ITEM.test(line)) {
        var items = [];
        for (; i < source.length && source[i].trim(); i++) {
          match = ITEM.exec(source[i]);
          if (match) items.push({ indent: match[1].length, start: match[3] ? Number(match[3]) : null, text: match[4] });
          else if (/^\s/.test(source[i])) items[items.length - 1].text += "\n" + source[i].trim();
          else break;
        }
        out.push(markdownList(items, ctx));
      } else if (startsBlock(line, source[i + 1])) {
        var body = [];
        var header = line;
        var divider = source[i + 1];
        for (i += 2; i < source.length && source[i].trim() && source[i].indexOf("|") >= 0; i++) body.push(source[i]);
        out.push(markdownTable(header, divider, body, ctx));
      } else {
        var paragraph = [];
        for (; i < source.length && source[i].trim() && !(paragraph.length && startsBlock(source[i], source[i + 1])); i++) paragraph.push(source[i]);
        out.push('<p class="sk-p">' + lines(paragraph.join("\n"), MARKDOWN, ctx) + "</p>");
      }
    }
    return out.join("");
  }

  function markdown(text, names, opts) {
    var ctx = tokenize(text, names, opts, true);
    return markdownBlocks(ctx.text.split("\n"), ctx, 1);
  }

  // ── plain_text ───────────────────────────────────────────────────────────

  function plain(text, withEmoji) {
    var decoded = decode(str(text));
    return esc(withEmoji === false ? decoded : emoji(decoded)).replace(/\n/g, "<br>");
  }

  function textObject(text, ctx) {
    if (!text || typeof text !== "object") return "";
    return text.type === "mrkdwn" ? mrkdwn(text.text, ctx.names, ctx.opts) : plain(text.text, text.emoji);
  }

  // An attribute holds text only, so with `names` a mention in it reads as its name.
  function attrText(text, names) {
    var value = text && typeof text === "object" ? str(text.text) : "";
    return esc(decode(names ? value.replace(/<@(\d+)>/g, function (_, ref) { return nameAtom("@", ref, { names: names }).code; }) : value));
  }

  // ── elements ─────────────────────────────────────────────────────────────

  function attr(name, value) { return value ? " " + name + '="' + value + '"' : ""; }

  // A control token is a path into the message's blocks in the display model, or the sealed
  // lowercase hex the chat routes send in its place. Nothing else, so no token is a name an
  // object already has.
  function token(element) {
    var value = str(element.token);
    return /^(?:\d+(?:\.(?:[a-z_]+|\d+))*|[0-9a-f]{16,1024})$/.test(value) ? value : "";
  }

  // Names everything the display model says about a control, with its options in no order,
  // so a redraw can tell the control it drew before from another at the same place.
  function definition(element, label) {
    if (!Array.isArray(element.options)) return drawn(JSON.stringify([element, label || ""]));
    var initial = new Set(arr(element.initial));
    var options = 0;
    element.options.forEach(function (option, index) {
      options = (options + hash((initial.has(index) ? "+" : "-") + JSON.stringify(option))) >>> 0;
    });
    return drawn(JSON.stringify([Object.assign({}, element, { options: options, initial: null }), label || ""]));
  }

  function control(element, label) {
    var name = token(element);
    return attr("data-sk-control", name) + attr("data-sk-same", name && definition(element, label)) +
      attr("aria-label", label || attrText(element.placeholder));
  }

  function button(element, ctx, label) {
    var cls = "sk-btn" + (element.style === "primary" ? " sk-btn-primary" : element.style === "danger" ? " sk-btn-danger" : "");
    var text = element.text && typeof element.text === "object" ? plain(element.text.text, element.text.emoji) : "";
    var url = href(element.url);
    if (url && /^http/.test(url)) return anchor(url, text, cls);
    var confirm = element.confirm && typeof element.confirm === "object" ? element.confirm : null;
    return '<button type="button" class="' + cls + '"' + control(element, label || esc(str(element.label))) +
      (confirm
        ? attr("data-sk-confirm-title", attrText(confirm.title, ctx.names)) + attr("data-sk-confirm-text", attrText(confirm.text, ctx.names)) +
          attr("data-sk-confirm-ok", attrText(confirm.confirm, ctx.names)) + attr("data-sk-confirm-cancel", attrText(confirm.deny, ctx.names)) +
          attr("data-sk-confirm-style", confirm.style === "danger" ? "danger" : "")
        : "") +
      (token(element) ? "" : " disabled") + ">" + text + "</button>";
  }

  function chosen(element, index) { return arr(element.initial).indexOf(index) >= 0; }

  // Names everything the display model says about one option, so a redraw can find it again.
  function choice(option) { return attr("data-sk-choice", drawn(JSON.stringify([option]))); }

  function select(multiple) {
    return function (element, ctx, label) {
      var placeholder = attrText(element.placeholder);
      return '<select class="sk-select"' + control(element, label) + (multiple ? " multiple" : "") + ">" +
        (multiple ? "" : '<option value="" disabled hidden' + (arr(element.initial).length ? "" : " selected") + ">" + placeholder + "</option>") +
        arr(element.options).map(function (option, index) {
          return '<option value="' + index + '"' + choice(option) + (chosen(element, index) ? " selected" : "") + ">" + attrText(option && option.text) + "</option>";
        }).join("") + "</select>";
    };
  }

  function checkboxes(element, ctx, label) {
    return '<fieldset class="sk-checks"' + control(element, label) + ">" + arr(element.options).map(function (option, index) {
      var description = option && option.description ? '<span class="sk-check-desc">' + textObject(option.description, ctx) + "</span>" : "";
      return '<label class="sk-check"><input type="checkbox" value="' + index + '"' + choice(option) + (chosen(element, index) ? " checked" : "") + ">" +
        '<span class="sk-check-text">' + textObject(option && option.text, ctx) + description + "</span></label>";
    }).join("") + "</fieldset>";
  }

  function field(type) {
    return function (element, ctx, label) {
      var shared = ' class="sk-field"' + control(element, label) + attr("placeholder", attrText(element.placeholder)) +
        (typeof element.max_length === "number" && element.max_length > 0 ? ' maxlength="' + Math.floor(element.max_length) + '"' : "");
      if (element.multiline === true) return "<textarea" + shared + ' rows="3">' + esc(str(element.initial)) + "</textarea>";
      return '<input type="' + type + '"' + shared + attr("value", esc(str(element.initial))) +
        (type === "number" ? ' step="' + (element.decimal === true ? "any" : "1") + '"' : "") + ">";
    };
  }

  var ELEMENTS = {
    button: button,
    static_select: select(false),
    multi_static_select: select(true),
    checkboxes: checkboxes,
    users_select: select(false),
    multi_users_select: select(true),
    conversations_select: select(false),
    multi_conversations_select: select(true),
    datepicker: field("date"),
    timepicker: field("time"),
    datetimepicker: field("datetime-local"),
    plain_text_input: field("text"),
    number_input: field("number"),
    email_text_input: field("email"),
    url_text_input: field("url")
  };

  function element(value, ctx, label) {
    return value && own(ELEMENTS, value.type) ? ELEMENTS[value.type](value, ctx, label) : "";
  }

  function elements(values, ctx) {
    var html = arr(values).map(function (value) { return element(value, ctx); }).join("");
    return html ? '<div class="sk-actions">' + html + "</div>" : "";
  }

  // ── blocks ───────────────────────────────────────────────────────────────

  function part(cls, text, ctx) {
    var html = textObject(text, ctx);
    return html ? '<div class="' + cls + '">' + html + "</div>" : "";
  }

  function tableHtml(block, caption, headerColumn) {
    var rows = arr(block.rows);
    var columns = arr(block.columns);
    // A column of numbers aligns right, heading included, as its first data cell says.
    function numeric(index) {
      var first = arr(rows[1])[index];
      return Boolean(first && first.number === true);
    }
    function cell(value, index, head) {
      var column = columns[index] || {};
      var align = numeric(index) ? "right" : ["left", "center", "right"].indexOf(column.align) >= 0 ? column.align : "left";
      var tag = head || index === headerColumn ? "th" : "td";
      return "<" + tag + ' class="sk-al-' + align + (column.wrap === false ? " sk-nowrap" : "") + '"' +
        (tag === "th" ? ' scope="' + (head ? "col" : "row") + '"' : "") + ">" + esc(str(value && value.text)) + "</" + tag + ">";
    }
    function line(cells, head) {
      return "<tr>" + arr(cells).map(function (value, index) { return cell(value, index, head); }).join("") + "</tr>";
    }
    return '<div class="sk-table-wrap"><table class="sk-table">' + (caption ? "<caption>" + esc(caption) + "</caption>" : "") +
      "<thead>" + (rows.length ? line(rows[0], true) : "") + "</thead><tbody>" +
      rows.slice(1).map(function (cells) { return line(cells, false); }).join("") + "</tbody></table></div>";
  }

  function card(block, ctx) {
    var image = block.image && typeof block.image === "object" ? block.image : {};
    var src = imageSrc(image.src);
    var link = href(image.href);
    return '<div class="sk-card">' +
      (src ? '<img class="sk-card-image" src="' + esc(src) + '" alt="' + esc(str(image.alt)) + '">'
        : link ? '<div class="sk-card-link">' + anchor(link, esc(str(image.alt) || "Open image"), "sk-link") + "</div>" : "") +
      part("sk-card-title", block.title, ctx) + part("sk-card-subtitle", block.subtitle, ctx) +
      part("sk-card-body", block.body, ctx) + part("sk-card-subtext", block.subtext, ctx) +
      elements(block.actions, ctx) + "</div>";
  }

  function bar(value, max) {
    var amount = typeof value === "number" && isFinite(value) ? value : 0;
    return '<td class="sk-al-right">' + esc(amount) + '</td><td><progress class="sk-bar" max="' + esc(max) + '" value="' + esc(Math.max(0, amount)) + '"></progress></td>';
  }

  function chart(block) {
    var data = block.chart && typeof block.chart === "object" ? block.chart : {};
    var series = arr(data.series);
    var max = 1;
    series.forEach(function (entry) {
      arr(entry && entry.values).forEach(function (value) { if (typeof value === "number" && value > max) max = value; });
    });
    return '<figure class="sk-chart"><figcaption>' + esc(str(block.title)) + '</figcaption><table class="sk-table"><thead><tr><th>' + esc(str(data.x_label)) + "</th>" +
      series.map(function (entry) { return '<th colspan="2" class="sk-al-right">' + esc(str(entry && entry.name) || str(data.y_label)) + "</th>"; }).join("") +
      "</tr></thead><tbody>" + arr(data.categories).map(function (label, index) {
        return '<tr><th scope="row">' + esc(str(label)) + "</th>" +
          series.map(function (entry) { return bar(arr(entry && entry.values)[index], max); }).join("") + "</tr>";
      }).join("") + "</tbody></table></figure>";
  }

  var BLOCKS = {
    markdown: function (block, ctx) { return '<div class="sk-markdown">' + markdown(block.text, ctx.names, ctx.opts) + "</div>"; },
    section: function (block, ctx) {
      var fields = arr(block.fields).map(function (value) { return part("sk-section-field", value, ctx); }).join("");
      var accessory = element(block.accessory, ctx);
      return '<div class="sk-section"><div class="sk-section-body">' + part("sk-text", block.text, ctx) +
        (fields ? '<div class="sk-section-fields">' + fields + "</div>" : "") + "</div>" +
        (accessory ? '<div class="sk-accessory">' + accessory + "</div>" : "") + "</div>";
    },
    context: function (block, ctx) {
      return '<div class="sk-context">' + arr(block.elements).map(function (value) {
        return '<span class="sk-context-item">' + textObject(value, ctx) + "</span>";
      }).join("") + "</div>";
    },
    actions: function (block, ctx) { return elements(block.elements, ctx); },
    input: function (block, ctx) {
      return '<div class="sk-input"><div class="sk-label">' + textObject(block.label, ctx) +
        (block.optional === true ? ' <span class="sk-optional">(optional)</span>' : "") + "</div>" +
        element(block.element, ctx, attrText(block.label)) + part("sk-hint", block.hint, ctx) + "</div>";
    },
    table: function (block) { return tableHtml(block, "", -1); },
    data_table: function (block) { return tableHtml(block, str(block.caption), typeof block.row_header === "number" ? block.row_header : 0); },
    card: card,
    carousel: function (block, ctx) {
      return '<div class="sk-carousel">' + arr(block.elements).map(function (value) { return value && typeof value === "object" ? card(value, ctx) : ""; }).join("") + "</div>";
    },
    container: function (block, ctx, depth) {
      var title = textObject(block.title, ctx);
      var body = '<div class="sk-container-body">' + (depth < MAX_DEPTH ? blocks(block.blocks, ctx, depth + 1) : "") + "</div>";
      return block.collapsible === true
        ? '<details class="sk-container"' + (block.collapsed === true ? "" : " open") + "><summary>" + title + "</summary>" + body + "</details>"
        : '<div class="sk-container"><div class="sk-container-title">' + title + "</div>" + body + "</div>";
    },
    data_visualization: chart
  };

  function blocks(values, ctx, depth) {
    return arr(values).map(function (block) {
      return block && own(BLOCKS, block.type) ? BLOCKS[block.type](block, ctx, depth) : "";
    }).join("");
  }

  // ── messages ─────────────────────────────────────────────────────────────

  var TASK_LABELS = { pending: "Not started", in_progress: "In progress", complete: "Done", error: "Failed" };

  function tasks(values, ctx) {
    var html = arr(values).map(function (task) {
      var status = task && own(TASK_LABELS, task.status) ? task.status : "pending";
      var details = task && str(task.details) ? '<div class="sk-task-details">' + markdown(task.details, ctx.names, ctx.opts) + "</div>" : "";
      return '<li class="sk-task sk-task-' + status + '"><span class="sk-task-icon" aria-hidden="true"></span><div class="sk-task-main">' +
        '<span class="sk-task-title">' + plain(task && task.title) + '</span> <span class="sk-sr">' + TASK_LABELS[status] + "</span>" + details + "</div></li>";
    }).join("");
    return html ? '<ul class="sk-tasks">' + html + "</ul>" : "";
  }

  // A reaction with no glyph here is a workspace's own emoji, and draws as its `:name:`.
  function reactions(values) {
    var html = arr(values).map(function (name) {
      var base = str(name).split("::")[0];
      var text = own(EMOJI, base) ? EMOJI[base] : /^[a-z0-9_+-]{1,64}$/.test(base) ? ":" + base + ":" : "";
      return text ? '<span class="sk-reaction">' + esc(text) + "</span>" : "";
    }).join("");
    return html ? '<div class="sk-reactions">' + html + "</div>" : "";
  }

  function fileSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    var kb = Math.round(bytes / 1024);
    return kb < 1024 ? Math.max(1, kb) + " KB" : (Math.round(bytes / 104857.6) / 10) + " MB";
  }

  // The files a message shares, as Slack draws them under it: an image as a preview, and each
  // file as a chip with its name, its size and a download. `opts.files` is the page's own
  // download path; a token is the only part of the address the display model supplies.
  // A preview is drawn with no address of its own: it loads from its link's (previews).
  function files(values, opts) {
    var base = str(opts.files);
    var html = arr(values).map(function (file) {
      var token = file && typeof file === "object" ? str(file.token) : "";
      if (!base || !/^[0-9a-f]{16,4096}$/.test(token)) return "";
      var url = esc(base + token);
      var name = esc(str(file.name) || "File");
      var size = typeof file.size === "number" && file.size >= 0 && isFinite(file.size) ? fileSize(file.size) : "";
      return '<div class="sk-file">' +
        (file.image === true ? '<a class="sk-file-preview" href="' + url + '" download="' + name + '"><img data-sk-preview alt="' + name + '"></a>' : "") +
        '<a class="sk-file-chip" href="' + url + '" download="' + name + '"><span class="sk-file-name">' + name + "</span>" +
        (size ? '<span class="sk-file-size">' + size + "</span>" : "") + '<span class="sk-file-get">Download</span></a></div>';
    }).join("");
    return html ? '<div class="sk-files">' + html + "</div>" : "";
  }

  function content(message, ctx) {
    return tasks(message.tasks, ctx) +
      (str(message.markdown) ? '<div class="sk-markdown">' + markdown(message.markdown, ctx.names, ctx.opts) + "</div>" : "") +
      blocks(message.blocks, ctx, 1) + part("sk-text", message.text, ctx);
  }

  function inner(message, opts) {
    var ctx = { names: arr(message.names), opts: opts || {} };
    var sender = message.sender && typeof message.sender === "object" ? message.sender : {};
    var name = str(sender.name);
    if (message.from === "person") {
      return (name ? '<span class="sk-sr">' + esc(name) + "</span>" : "") + '<div class="sk-bubble">' +
        content(message, ctx) + files(message.files, ctx.opts) + "</div>";
    }
    var avatar = imageSrc(sender.avatar);
    var at = typeof message.at === "number" && Math.abs(message.at) < 8.64e15 ? message.at : null;
    var time = "";
    if (at !== null) {
      try {
        time = '<time class="sk-time" datetime="' + esc(new Date(at).toISOString()) + '">' + esc(DATE_TOKENS.time(at, ctx.opts)) + "</time>";
      } catch (_) { /* an unknown time zone draws no time */ }
    }
    return '<div class="sk-avatar">' +
      (avatar ? '<img src="' + esc(avatar) + '" alt="">' : '<span class="sk-avatar-blank" aria-hidden="true">' + esc(name.charAt(0)) + "</span>") +
      '</div><div class="sk-main"><div class="sk-head"><span class="sk-name">' + esc(name) + '</span><span class="sk-app">APP</span>' + time + "</div>" +
      '<div class="sk-body' + (message.streaming === true ? " sk-streaming" : "") + '">' + content(message, ctx) + "</div>" +
      files(message.files, ctx.opts) + reactions(message.reactions) + "</div>";
  }

  function className(message) { return "sk-msg " + (message.from === "person" ? "sk-msg-person" : "sk-msg-agent"); }

  function message(value, opts) {
    var display = value && typeof value === "object" ? value : {};
    var html = inner(display, opts);
    return '<div class="' + className(display) + '" data-sk-drawn="' + drawn(html) + '">' + html + "</div>";
  }

  function each(items, visit) {
    for (var i = 0; i < items.length; i++) visit(items[i], i);
  }

  function choices(control) {
    return control.tagName === "SELECT" ? { items: control.options, on: "selected", initial: "defaultSelected" }
      : control.tagName === "FIELDSET" ? { items: control.querySelectorAll("input"), on: "checked", initial: "defaultChecked" }
      : null;
  }

  function typed(control) { return control.tagName === "INPUT" || control.tagName === "TEXTAREA"; }

  // A choice's place can change between two drawings, so each goes by how the display
  // model defines its option, and which one it is among the options defined that way.
  function eachChoice(set, visit) {
    var seen = new Map();
    each(set.items, function (item) {
      var option = item.getAttribute("data-sk-choice") || "";
      var nth = seen.get(option) || 0;
      seen.set(option, nth + 1);
      visit(item, nth + " " + option);
    });
  }

  // What the viewer changed in a control since it was drawn, or null.
  function edited(control) {
    var set = choices(control);
    var same = control.getAttribute("data-sk-same");
    if (!set) return typed(control) && control.value !== control.defaultValue ? { same: same, value: control.value } : null;
    var picked = new Set();
    var changed = false;
    eachChoice(set, function (item, key) {
      if (item[set.on]) picked.add(key);
      if (item[set.on] !== item[set.initial]) changed = true;
    });
    return changed ? { same: same, picked: picked } : null;
  }

  // A control token is a position, and a new message can put another control there.
  // What the viewer entered returns only to a control the display model defines the same way.
  function restore(control, state) {
    var set = choices(control);
    if (state.same !== control.getAttribute("data-sk-same")) return;
    if (set) eachChoice(set, function (item, key) { item[set.on] = state.picked.has(key); });
    else control.value = state.value;
  }

  var FOCUSABLE = "a,button,input,select,textarea,summary";

  function capture(node) {
    var kept = { controls: {}, open: [], focus: null, previews: {} };
    each(node.querySelectorAll("[data-sk-preview]"), function (image) { kept.previews[image.parentNode.getAttribute("href")] = image; });
    each(node.querySelectorAll("[data-sk-control]"), function (control) {
      var state = edited(control);
      if (state) kept.controls[control.getAttribute("data-sk-control")] = state;
    });
    each(node.querySelectorAll("details"), function (details) { kept.open.push(details.open); });
    var active = node.ownerDocument ? node.ownerDocument.activeElement : null;
    each(active && node.contains(active) ? node.querySelectorAll(FOCUSABLE) : [], function (candidate, index) {
      if (candidate === active) {
        kept.focus = { index: index, tag: active.tagName, control: active.getAttribute("data-sk-control"), start: active.selectionStart, end: active.selectionEnd };
      }
    });
    return kept;
  }

  // An image preview reads its whole file, so it loads only once it is near the view, and at
  // most PREVIEWS_AT_ONCE load together. A redraw keeps the node of a preview it still shows,
  // so a file is read once for the page however often its message is redrawn.
  var PREVIEWS_AT_ONCE = 2;
  var previewsLoading = 0;
  var previewsWaiting = [];
  var previewsWatched = null;

  function loadPreviews() {
    while (previewsLoading < PREVIEWS_AT_ONCE && previewsWaiting.length) {
      var image = previewsWaiting.shift();
      if (image.isConnected === false) continue;
      previewsLoading += 1;
      image.onload = image.onerror = function () {
        this.onload = this.onerror = null;
        previewsLoading -= 1;
        loadPreviews();
      };
      image.setAttribute("src", image.parentNode.getAttribute("href"));
    }
  }

  function watchPreview(image) {
    if (typeof root.IntersectionObserver !== "function") {
      previewsWaiting.push(image);
      return loadPreviews();
    }
    previewsWatched = previewsWatched || new root.IntersectionObserver(function (entries) {
      each(entries, function (entry) {
        if (!entry.isIntersecting) return;
        previewsWatched.unobserve(entry.target);
        previewsWaiting.push(entry.target);
      });
      loadPreviews();
    }, { rootMargin: "200px" });
    previewsWatched.observe(image);
  }

  // Gives up a preview that has not loaded: unwatched, out of the queue, and a load under way stopped.
  function forgetPreview(image) {
    if (previewsWatched) previewsWatched.unobserve(image);
    var at = previewsWaiting.indexOf(image);
    if (at >= 0) previewsWaiting.splice(at, 1);
    if (!image.onload) return;
    image.onload = image.onerror = null;
    image.removeAttribute("src");
    previewsLoading -= 1;
  }

  // The page calls this before it discards or hides `node`, so no preview under it starts or stays watched.
  function forget(node) {
    each(node.querySelectorAll("[data-sk-preview]"), forgetPreview);
    loadPreviews();
  }

  // The page calls this when it shows `node` again after hiding it: each preview not yet loaded is watched again.
  function watch(node) {
    each(node.querySelectorAll("[data-sk-preview]"), function (image) {
      if (!image.getAttribute("src")) watchPreview(image);
    });
    loadPreviews();
  }

  function previews(node, kept) {
    each(node.querySelectorAll("[data-sk-preview]"), function (image) {
      var link = image.parentNode;
      var href = link.getAttribute("href");
      if (!own(kept, href)) return watchPreview(image);
      link.replaceChild(kept[href], image);
      delete kept[href];
    });
    for (var href in kept) if (own(kept, href)) forgetPreview(kept[href]);
    loadPreviews();
  }

  function release(node, kept) {
    previews(node, kept.previews);
    each(node.querySelectorAll("[data-sk-control]"), function (control) {
      var name = control.getAttribute("data-sk-control");
      if (own(kept.controls, name)) restore(control, kept.controls[name]);
    });
    var details = node.querySelectorAll("details");
    if (details.length === kept.open.length) each(details, function (entry, index) { entry.open = kept.open[index]; });
    var target = kept.focus ? node.querySelectorAll(FOCUSABLE)[kept.focus.index] : null;
    if (!target || target.tagName !== kept.focus.tag || target.getAttribute("data-sk-control") !== kept.focus.control) return;
    target.focus();
    try {
      if (typeof kept.focus.start === "number") target.setSelectionRange(kept.focus.start, kept.focus.end);
    } catch (_) { /* a field of this type has no caret to place */ }
  }

  // Redraws one message in place, and only when its HTML changed, so a poll
  // that brings nothing new touches nothing. A redraw keeps what the viewer
  // typed or chose, which sections they opened, and where their focus is.
  function repaint(node, value, opts) {
    var display = value && typeof value === "object" ? value : {};
    var html = inner(display, opts);
    var mark = drawn(html);
    if (node.getAttribute("data-sk-drawn") === mark) return false;
    var kept = capture(node);
    node.className = className(display);
    node.innerHTML = html;
    node.setAttribute("data-sk-drawn", mark);
    release(node, kept);
    return true;
  }

  function status(text) {
    return str(text) ? '<div class="sk-status" role="status"><span class="sk-status-dots" aria-hidden="true"></span>' + plain(text) + "</div>" : "";
  }

  root.ChickpeaSlackRender = {
    TYPES: TYPES,
    message: message,
    repaint: repaint,
    forget: forget,
    watch: watch,
    status: status,
    mrkdwn: mrkdwn,
    markdown: markdown,
    plain: plain
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
