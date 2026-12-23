// The Triggers tab of an Agent's page in Admin: the work it starts when another
// app sends an event. Admin (admin.js) draws the tab's panel with html() and
// passes it the clicks and edits inside the tab. See docs/design/event-triggers.md.
(function (root) {
  "use strict";

  // How each sender is named, and where its owner finds what it asks for.
  // `issued` senders sign with a secret that Chickpea makes. The others show
  // their own secret once they have the address. Those with a `nameHeader` say
  // there what an event is called, and do not sign it. The samples are made up,
  // in the shape that each sender documents.
  var SENDERS = {
    github: {
      label: "GitHub", issued: true, types: "issues.opened, pull_request.*", field: "issue.number", nameHeader: "X-GitHub-Event",
      add: "In the repository or organization, add a webhook. Paste the address and the secret, and choose application/json.",
      docs: "https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks",
      samples: [
        { label: "New issue", name: "issues", event: {
          action: "opened",
          issue: { number: 1347, title: "Login button does nothing on Safari", state: "open", body: "I press Log in and the page stays as it is.",
            html_url: "https://github.com/octo-org/shop/issues/1347", user: { login: "octocat" }, labels: [{ name: "bug" }] },
          repository: { name: "shop", full_name: "octo-org/shop", private: true }, sender: { login: "octocat" }
        } },
        { label: "New pull request", name: "pull_request", event: {
          action: "opened", number: 42,
          pull_request: { number: 42, title: "Fix the login button on Safari", state: "open", draft: false, body: "Fixes #1347.",
            html_url: "https://github.com/octo-org/shop/pull/42", user: { login: "octocat" }, labels: [], head: { ref: "fix-login" }, base: { ref: "main" } },
          repository: { name: "shop", full_name: "octo-org/shop", private: true }, sender: { login: "octocat" }
        } }
      ]
    },
    stripe: {
      label: "Stripe", types: "charge.dispute.created, invoice.*", field: "data.object.customer",
      add: "Add a webhook endpoint with this address, and choose its events. Stripe then shows its signing secret.",
      docs: "https://docs.stripe.com/webhooks",
      samples: [
        { label: "Disputed payment", event: {
          id: "evt_sample", object: "event", created: 1790000000, livemode: false, type: "charge.dispute.created",
          data: { object: { id: "du_sample", object: "dispute", amount: 4200, currency: "usd", charge: "ch_sample", reason: "fraudulent", status: "needs_response" } }
        } },
        { label: "Failed invoice payment", event: {
          id: "evt_sample", object: "event", created: 1790000000, livemode: false, type: "invoice.payment_failed",
          data: { object: { id: "in_sample", object: "invoice", customer: "cus_sample", customer_email: "sam@example.com", amount_due: 4200, currency: "usd", attempt_count: 1, status: "open" } }
        } }
      ]
    },
    sentry: {
      label: "Sentry", types: "issue.created, event_alert.*", field: "data.issue.id", nameHeader: "Sentry-Hook-Resource",
      add: "Create an internal integration with this address as its webhook URL. Its client secret is the signing secret.",
      docs: "https://docs.sentry.io/integrations/integration-platform/webhooks/",
      samples: [
        { label: "New issue", name: "issue", event: {
          action: "created", installation: { uuid: "00000000-0000-4000-8000-000000000000" }, actor: { id: "sentry", name: "Sentry", type: "application" },
          data: { issue: { id: "1234567890", shortId: "SHOP-1F", title: "TypeError: cart is undefined", culprit: "checkout/total", level: "error", status: "unresolved",
            platform: "javascript", project: { name: "shop", slug: "shop" }, web_url: "https://example-org.sentry.io/issues/1234567890/" } }
        } },
        { label: "Alert", name: "event_alert", event: {
          action: "triggered", installation: { uuid: "00000000-0000-4000-8000-000000000000" }, actor: { id: "sentry", name: "Sentry", type: "application" },
          data: { triggered_rule: "Checkout errors", event: { event_id: "e4874d664c3540c1a32eab185f12c5ab", issue_id: "1234567890", culprit: "checkout/total", level: "error",
            platform: "javascript", web_url: "https://example-org.sentry.io/issues/1234567890/" } }
        } }
      ]
    },
    linear: {
      label: "Linear", types: "Issue.create, Comment.*", field: "data.id",
      add: "In the API settings, create a webhook with this address. Linear then shows its signing secret.",
      docs: "https://linear.app/developers/webhooks",
      samples: [
        { label: "New issue", event: {
          action: "create", type: "Issue", createdAt: "2026-01-23T12:53:18.084Z", url: "https://linear.app/example/issue/SHOP-12", webhookTimestamp: 1790000000000,
          actor: { id: "user-sample", type: "user", name: "Sam" },
          data: { id: "issue-sample", identifier: "SHOP-12", number: 12, title: "Login button does nothing on Safari", description: "I press Log in and the page stays as it is.",
            priority: 2, priorityLabel: "High", state: { name: "Triage", type: "triage" }, team: { key: "SHOP", name: "Shop" }, labels: [{ name: "Bug" }] }
        } },
        { label: "New comment", event: {
          action: "create", type: "Comment", createdAt: "2026-01-23T12:53:18.084Z", url: "https://linear.app/example/issue/SHOP-12#comment-sample", webhookTimestamp: 1790000000000,
          actor: { id: "user-sample", type: "user", name: "Sam" },
          data: { id: "comment-sample", body: "It happens on the iPad too.", issueId: "issue-sample", userId: "user-sample" }
        } }
      ]
    },
    zendesk: {
      label: "Zendesk", types: "zen:event-type:ticket.created", field: "detail.id",
      add: "Create a webhook with this address, using POST and JSON. Zendesk then shows its signing secret.",
      docs: "https://developer.zendesk.com/documentation/webhooks/creating-and-monitoring-webhooks/",
      samples: [
        { label: "New ticket", event: {
          id: "event-sample", type: "zen:event-type:ticket.created", subject: "zen:ticket:5158", time: "2026-01-08T10:12:07Z", account_id: 1, zendesk_event_version: "2022-11-06",
          detail: { id: "5158", subject: "I was charged twice", description: "My card shows two payments for one order.", status: "OPEN", priority: "HIGH", type: "PROBLEM",
            requester_id: "1001", is_public: true, tags: ["billing"], via: { channel: "email" } },
          event: { meta: { sequence: { id: "sequence-sample", position: 1 } } }
        } }
      ]
    },
    standard_webhooks: {
      label: "Another app", issued: true, types: "order.created, order.*", field: "data.id",
      add: "Give the app this address and secret. It must sign its requests the Standard Webhooks way.",
      docs: "https://www.standardwebhooks.com/",
      samples: [
        { label: "New order", event: { type: "order.created", timestamp: "2026-01-08T10:12:07Z", data: { id: "order_1001", total: 42, currency: "usd", customer: "Sam" } } }
      ]
    }
  };
  var OPS = { is: "is", is_not: "is not", contains: "contains", exists: "is present" };
  var STATUS = { active: ["active", "Active"], paused: ["paused", "Paused"], needs_attention: ["attention", "Needs attention"] };
  var MAX_CONDITIONS = 5;

  function attach(host) {
    var esc = host.esc;
    var state = empty("");

    // `form`: the trigger being made or edited. `setup`: the one whose address and secret are showing.
    // Each keeps the trigger as it was when it opened, so a refresh behind it changes nothing it shows or sends.
    function empty(agentId) {
      return { agentId: agentId, available: true, triggers: [], connections: [], loaded: false, busy: "", error: "", notice: "", confirm: "", form: null, setup: null };
    }

    function path(rest) { return "/admin/api/agents/" + encodeURIComponent(state.agentId) + "/triggers" + (rest || ""); }
    function byId(id) { return state.triggers.find(function (trigger) { return trigger.id === id; }); }
    function key() {
      return "admin-ui:trigger:" + Date.now() + ":" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    function said(error, otherwise) {
      if (error && (error.status === 403 || error.status === 404) && !error.serverMessage) return "This trigger is gone, or you can no longer change it.";
      return error && error.serverMessage || otherwise;
    }

    // A list read before a change was made says nothing of the change, so a change makes it too old to use.
    var reads = 0;
    /** Resolves true when the list on the page is what the server just said. */
    function load(agentId) {
      if (state.agentId !== agentId) state = empty(agentId);
      var asked = state;
      var read = reads += 1;
      host.render();
      return host.api(path(), { cache: "no-store" }).then(function (body) {
        if (state !== asked || read !== reads) return;
        Object.assign(state, { available: body.available, triggers: body.triggers, connections: body.connections, loaded: true });
        host.render();
        return true;
      }, function (error) {
        if (state !== asked || read !== reads) return;
        state.error = said(error, "Could not load triggers.");
        host.render();
      });
    }

    // The page now shows this Agent's triggers, or something else. A secret goes as its page does. A form stays
    // while the person looks at the Agent's other tabs, and Admin asks before they leave the Agent with one.
    var shown = "";
    function show(agentId) {
      var left = shown;
      shown = agentId;
      if (left && left !== agentId && state.agentId === left) {
        state = Object.assign(empty(left), { available: state.available, triggers: state.triggers, connections: state.connections, loaded: state.loaded, form: state.form });
      }
    }

    // One change at a time. `done` and `failed` may name what to focus.
    function send(busy, method, rest, body, done, failed, sameKey) {
      if (state.busy) return Promise.resolve();
      var asked = state;
      Object.assign(state, { busy: busy, error: "", notice: "" });
      reads += 1;
      host.render();
      var settle = function (then) {
        return function (answer) {
          if (state !== asked) {
            // They looked elsewhere meanwhile. If it is this Agent's list they came back to, it may be older than the change.
            if (state.agentId === asked.agentId) load(state.agentId);
            return;
          }
          reads += 1;
          state.busy = "";
          var focus = then(answer);
          host.render();
          if (focus) host.focus(focus);
        };
      };
      return host.api(path(rest), {
        method: method, headers: { "content-type": "application/json", "idempotency-key": sameKey || key() }, body: JSON.stringify(body)
      }).then(settle(done), settle(failed));
    }

    function keep(trigger) {
      var at = state.triggers.findIndex(function (other) { return other.id === trigger.id; });
      if (at < 0) state.triggers.push(trigger);
      else state.triggers[at] = trigger;
    }

    // ---- Making and editing ------------------------------------------------

    function draft(trigger) {
      return {
        version: trigger.version, name: trigger.name, task: trigger.task, types: trigger.filter.types.join(", "),
        conditions: trigger.filter.conditions.map(function (rule) { return Object.assign({ value: "" }, rule); }),
        groupBy: trigger.groupBy || "", connections: trigger.connectionAccountIds.slice()
      };
    }

    // What a person may have typed, to tell whether they did and whether somebody else changed the same.
    function typed(form) {
      return JSON.stringify([form.sender, form.channelId, form.name, form.task, form.types, form.conditions, form.groupBy, form.connections.slice().sort()]);
    }

    function openForm(trigger) {
      var channels = host.channels();
      Object.assign(state, { error: "", notice: "", confirm: "", setup: null });
      state.form = Object.assign({ id: "", sender: "github", channelId: channels.length === 1 ? channels[0].id : "", channelName: "", error: "", newer: null, attempt: null, sample: null },
        draft({ version: 0, name: "", task: "", filter: { types: [], conditions: [] }, connectionAccountIds: [] }),
        trigger ? Object.assign({ id: trigger.id, sender: trigger.sender, channelId: trigger.channel.id, channelName: trigger.channel.name }, draft(trigger)) : {});
      state.form.opened = typed(state.form);
      host.render();
      host.focus("trigger-name");
    }

    function dirty(agentId) { return state.agentId === agentId && Boolean(state.form) && typed(state.form) !== state.form.opened; }

    function formBody(form) {
      return {
        name: form.name.trim(), task: form.task.trim(), groupBy: form.groupBy.trim() || null, connectionAccountIds: form.connections,
        filter: {
          types: form.types.split(/[\s,]+/).filter(Boolean),
          conditions: form.conditions.filter(function (rule) { return rule.path.trim(); }).map(function (rule) {
            return Object.assign({ path: rule.path.trim(), op: rule.op }, rule.op === "exists" ? {} : { value: rule.value });
          })
        }
      };
    }

    // The server checks everything again. These are the slips a person can fix without asking it.
    function slip(form, body) {
      if (!body.name) return ["trigger-name", "Give this trigger a name."];
      if (!body.task) return ["trigger-task", "Say what the Agent should do."];
      if (!form.channelId) return ["trigger-channel", "Choose the Channel it posts in."];
      return filterSlip(form, body);
    }

    function filterSlip(form, body) {
      var fieldPath = /^[A-Za-z0-9_$-]{1,64}(\.[A-Za-z0-9_$-]{1,64}){0,7}$/;
      if (!body.filter.types.every(function (type) { return /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}(\.\*)?$/.test(type); })) {
        return ["trigger-types", "Separate event names with commas. A name may end in .* to take every event under it."];
      }
      for (var i = 0; i < form.conditions.length; i += 1) {
        var rule = form.conditions[i];
        if (!fieldPath.test(rule.path.trim())) return ["trigger-condition-path-" + i, "Write a field with dots, such as " + SENDERS[form.sender].field + "."];
        if (rule.op !== "exists" && !rule.value) return ["trigger-condition-value-" + i, "Say what the field is compared with."];
      }
      if (body.groupBy && !fieldPath.test(body.groupBy)) return ["trigger-group", "Write a field with dots, such as " + SENDERS[form.sender].field + "."];
      return null;
    }

    function saveForm() {
      var form = state.form;
      var body = formBody(form);
      var wrong = slip(form, body);
      if (wrong) {
        form.error = wrong[1];
        host.render();
        host.focus(wrong[0]);
        return Promise.resolve();
      }
      form.error = "";
      if (form.id) body.expectedVersion = form.version;
      else Object.assign(body, { sender: form.sender, channelId: form.channelId, timezone: host.timezone() });
      // A repeat of the same request carries the same key, so it is made once.
      var request = JSON.stringify(body);
      if (!form.attempt || form.attempt.request !== request) form.attempt = { request: request, key: key() };
      return send("save", form.id ? "PUT" : "POST", form.id ? "/" + encodeURIComponent(form.id) : "", body, function (answer) {
        keep(answer.trigger);
        state.form = null;
        if (!form.id) return openSetup(answer.trigger, answer.secret);
        state.notice = "Trigger saved.";
        return "trigger-edit-" + form.id;
      }, function (error) {
        form.error = said(error, "The trigger could not be saved. Try again.");
        if (error && error.message === "routine_version_conflict") catchUp(form);
        return "trigger-form-save";
      }, form.attempt.key);
    }

    // Somebody changed the trigger while this form was open. Pausing it is no reason to lose what was typed.
    function catchUp(form) {
      form.error = "This trigger changed since you opened it.";
      form.newer = null;
      var id = form.id;
      load(state.agentId).then(function (fresh) {
        var latest = byId(id);
        if (!fresh || state.form !== form || !latest || !latest.actions.edit) return;
        if (typed(Object.assign({}, form, draft(latest))) === form.opened) {
          form.version = latest.version;
          form.error = "This trigger was paused or resumed since you opened it. Save again to keep your changes.";
        } else {
          form.newer = latest;
          form.error = "Somebody else's changes to this trigger were saved since you opened it.";
        }
        host.render();
      });
    }

    // ---- Trying a sample -------------------------------------------------------

    // `at` is a sample's place in its sender's list, or "own" for an event the person pastes.
    function sampleOf(sender, at) {
      var sample = SENDERS[sender].samples[at];
      return { at: String(at), name: sample && sample.name || "", text: sample ? JSON.stringify(sample.event, null, 2) : "", error: "", asked: "", answer: null };
    }

    function sampleBody(form) {
      var body = formBody(form);
      return { sender: form.sender, filter: body.filter, groupBy: body.groupBy, eventName: form.sample.name.trim(), event: form.sample.text };
    }

    // What the person was told is about the form as it was, so it goes once the filter or the sample says something else.
    function asking(form) { return JSON.stringify([sampleBody(form), form.conditions]); }
    function told(form) { return Boolean(form.sample && (form.sample.answer || form.sample.error)) && form.sample.asked === asking(form); }

    function checkSample() {
      var form = state.form;
      var sample = form.sample;
      var body = sampleBody(form);
      var wrong = filterSlip(form, body) ||
        (SENDERS[form.sender].nameHeader && !body.eventName ? ["trigger-sample-name", "Say what the event is called."] : null) ||
        (body.event.trim() ? null : ["trigger-sample-event", "Paste an event first."]);
      Object.assign(sample, { asked: asking(form), error: wrong ? wrong[1] : "", answer: null });
      if (wrong) {
        host.render();
        host.focus(wrong[0]);
        return Promise.resolve();
      }
      return send("sample", "POST", "/check", body, function (answer) {
        sample.answer = answer;
        return "trigger-sample-check";
      }, function (error) {
        sample.error = said(error, "The event could not be checked. Try again.");
        return "trigger-sample-check";
      });
    }

    // ---- The address and its secret ------------------------------------------

    function openSetup(trigger, secret) {
      Object.assign(state, { form: null, error: "", notice: "", confirm: "" });
      state.setup = { trigger: trigger, secret: secret || "", pasted: "", saved: false, error: "" };
      return SENDERS[trigger.sender].issued ? "trigger-address" : "trigger-secret";
    }

    function saveSecret() {
      var setup = state.setup;
      var issued = SENDERS[setup.trigger.sender].issued;
      if (!issued && !setup.pasted.trim()) {
        setup.error = "Paste the signing secret first.";
        host.render();
        host.focus("trigger-secret");
        return Promise.resolve();
      }
      setup.error = "";
      return send("secret", "POST", "/" + encodeURIComponent(setup.trigger.id) + "/secret",
        Object.assign({ expectedSecretVersion: setup.trigger.secretVersion }, issued ? {} : { secret: setup.pasted.trim() }), function (answer) {
          keep(answer.trigger);
          Object.assign(setup, { trigger: answer.trigger, pasted: "", secret: answer.secret || "", saved: !issued });
          return issued ? "trigger-issued" : "trigger-setup-done";
        }, function (error) {
          setup.error = said(error, "The secret could not be saved. Try again.");
          if (!error || error.message !== "secret_changed") return "trigger-secret-save";
          // They are told that somebody replaced it. Only then may pressing the button again replace that one.
          load(state.agentId).then(function (fresh) {
            var latest = byId(setup.trigger.id);
            if (fresh && state.setup === setup && latest && latest.actions.replaceSecret) setup.trigger = latest;
          });
          return "trigger-secret-save";
        });
    }

    function copy(button) {
      var field = root.document.getElementById(button.getAttribute("data-copy"));
      if (!field) return;
      var label = button.innerHTML;
      var show = function (said) {
        button.textContent = said;
        setTimeout(function () { button.innerHTML = label; }, 2000);
      };
      var failed = function () { field.select(); show("Press \u2318C or Ctrl+C"); };
      try { root.navigator.clipboard.writeText(field.value).then(function () { show("Copied"); }, failed); } catch (_) { failed(); }
    }

    function control(id, action) {
      var trigger = byId(id);
      if (!trigger) return Promise.resolve();
      return send(id + ":" + action, "POST", "/" + encodeURIComponent(id) + "/control", { action: action, expectedVersion: trigger.version }, function (answer) {
        state.confirm = "";
        if (action === "delete") state.triggers = state.triggers.filter(function (other) { return other.id !== id; });
        else keep(answer.trigger);
        state.notice = { pause: "Trigger paused.", resume: "Trigger resumed.", delete: "Trigger deleted." }[action];
        return action === "delete" ? "trigger-new" : "trigger-control-" + id;
      }, function (error) {
        state.confirm = "";
        state.error = error && error.message === "routine_version_conflict" ? "This trigger changed meanwhile. Look at it, and try again."
          : said(error, "The trigger could not be changed. Try again.");
        load(state.agentId);
        return (action === "delete" ? "trigger-delete-" : "trigger-control-") + id;
      });
    }

    // ---- What Admin passes on --------------------------------------------------

    function click(action, target) {
      if (!action || action.indexOf("trigger-") !== 0) return false;
      var id = target.getAttribute("data-trigger-id") || "";
      var at = Number(target.getAttribute("data-at"));
      if (action === "trigger-retry") { state.error = ""; load(state.agentId); }
      if (state.busy) return true;
      if (action === "trigger-new") openForm(null);
      if (action === "trigger-edit" && byId(id)) openForm(byId(id));
      if (action === "trigger-form-cancel") { state.form = null; host.render(); host.focus("trigger-new"); }
      if (action === "trigger-form-save" && state.form) saveForm();
      if (action === "trigger-form-newer" && state.form && state.form.newer) openForm(state.form.newer);
      if (action === "trigger-condition-add" && state.form) {
        state.form.conditions.push({ path: "", op: "is", value: "" });
        host.render();
        host.focus("trigger-condition-path-" + (state.form.conditions.length - 1));
      }
      if (action === "trigger-condition-remove" && state.form) { state.form.conditions.splice(at, 1); host.render(); host.focus("trigger-condition-add"); }
      if (action === "trigger-sample-open" && state.form) { state.form.sample = sampleOf(state.form.sender, 0); host.render(); host.focus("trigger-sample"); }
      if (action === "trigger-sample-check" && state.form && state.form.sample) checkSample();
      if (action === "trigger-setup" && byId(id)) {
        var first = openSetup(byId(id));
        host.render();
        host.focus(first);
      }
      if (action === "trigger-setup-done") { state.setup = null; host.render(); host.focus("trigger-new"); }
      if (action === "trigger-secret-save" && state.setup) saveSecret();
      if (action === "trigger-copy") copy(target);
      if (action === "trigger-control") control(id, target.getAttribute("data-control"));
      if (action === "trigger-delete-ask") { state.confirm = id; host.render(); host.focus("trigger-delete-cancel"); }
      if (action === "trigger-delete-cancel") { state.confirm = ""; host.render(); host.focus("trigger-delete-" + id); }
      return true;
    }

    // Both `input` and `change` events. What a person typed stays through every redraw.
    function input(action, target) {
      if (!action || action.indexOf("trigger-") !== 0) return false;
      if (action === "trigger-secret" && state.setup) state.setup.pasted = target.value;
      var form = state.form;
      if (!form) return true;
      var wasTold = told(form);
      var field = { "trigger-name": "name", "trigger-task": "task", "trigger-channel": "channelId", "trigger-types": "types", "trigger-group": "groupBy" }[action];
      if (field) form[field] = target.value;
      var rule = form.conditions[Number(target.getAttribute("data-at"))];
      if (action === "trigger-condition-path" && rule) rule.path = target.value;
      if (action === "trigger-condition-value" && rule) rule.value = target.value;
      if (action === "trigger-condition-op" && rule && rule.op !== target.value) { rule.op = target.value; host.render(); }
      if (action === "trigger-sender" && form.sender !== target.value) {
        form.sender = target.value;
        if (form.sample) form.sample = sampleOf(form.sender, 0);
        host.render();
      }
      if (action === "trigger-sample" && form.sample && form.sample.at !== target.value) { form.sample = sampleOf(form.sender, target.value); host.render(); }
      if (action === "trigger-sample-name" && form.sample) form.sample.name = target.value;
      if (action === "trigger-sample-event" && form.sample) form.sample.text = target.value;
      if (action === "trigger-connection") {
        form.connections = form.connections.filter(function (id) { return id !== target.value; }).concat(target.checked ? [target.value] : []);
      }
      if (wasTold && !told(form)) host.render();
      return true;
    }

    // ---- Drawing -----------------------------------------------------------------

    function button(action, label, options) {
      var o = options || {};
      return '<button type="button" class="btn ' + (o.style || "btn-soft") + (o.small === false ? "" : " btn-sm") + '" data-action="' + action + '"' +
        (o.id ? ' id="' + esc(o.id) + '"' : "") + (o.attrs || "") + (o.name ? ' aria-label="' + esc(label + " " + o.name) + '"' : "") +
        (state.busy ? " disabled" : "") + ">" + esc(o.busy && state.busy === o.busy ? o.busyLabel : label) + "</button>";
    }

    function select(id, options, chosen) {
      return '<span class="select-wrap"><select class="input" id="' + id + '" data-action="' + id + '"' + (state.busy ? " disabled" : "") + ">" + options.map(function (option) {
        return '<option value="' + esc(option[0]) + '"' + (option[0] === chosen ? " selected" : "") + ">" + esc(option[1]) + "</option>";
      }).join("") + '</select><span class="select-caret">' + host.icon("chevron-down") + "</span></span>";
    }

    function text(id, value, placeholder, extra) {
      return '<input class="input" type="text" autocomplete="off" spellcheck="false" id="' + id + '" value="' + esc(value) + '" placeholder="' + esc(placeholder || "") + '"' +
        (extra || ' data-action="' + id + '"') + (state.busy ? " disabled" : "") + ">";
    }

    function field(id, label, control, hint) {
      return '<div class="field"><label class="field-label" for="' + id + '">' + label + "</label>" + control + (hint ? '<p class="hint">' + hint + "</p>" : "") + "</div>";
    }

    function rowHtml(trigger) {
      var name = trigger.name || "Restricted trigger";
      var status = STATUS[trigger.status];
      var id = ' data-trigger-id="' + esc(trigger.id) + '"';
      var facts = !trigger.name ? ["You can't see this trigger's Channel"] : [
        SENDERS[trigger.sender].label,
        trigger.filter.types.length ? trigger.filter.types.slice(0, 3).join(", ") + (trigger.filter.types.length > 3 ? " and " + (trigger.filter.types.length - 3) + " more" : "") : "Every event",
        "#" + (trigger.channel.name || "Channel"),
        trigger.lastRunAt ? "Last run " + host.date(trigger.lastRunAt) : "No runs yet"
      ];
      var needs = {
        secret: "It takes no events until its signing secret is saved. Open Set up.",
        connection: "It waits for a connection to work again. Reconnect it in Connections, or edit the trigger.",
        edit: "Its last edit wasn't finished. Open Edit, and save it again.",
        access: "The person it runs as lost access to its Channel or to this Agent. Once they have it back, they can open Edit and save it again."
      }[trigger.needs];
      var actions = trigger.actions;
      var asking = state.confirm === trigger.id;
      return '<article class="agent-schedule-row"><div class="agent-schedule-copy"><div class="agent-schedule-heading"><span class="agent-schedule-name">' + esc(name) +
        '</span><span class="agent-schedule-status agent-schedule-status-' + status[0] + '">' + status[1] + '</span></div><div class="agent-schedule-meta">' +
        facts.map(function (fact) { return '<span class="agent-schedule-meta-item">' + esc(fact) + "</span>"; })
          .join('<span class="agent-schedule-separator" aria-hidden="true">&middot;</span>') + "</div>" +
        (needs ? '<p class="hint">' + needs + "</p>" : "") +
        (asking ? '<p class="hint" role="alert">Delete it? Its address and secret stop working at once. This cannot be undone.</p>' : "") +
        '</div><div class="agent-schedule-actions trigger-actions">' + (asking
          ? button("trigger-delete-cancel", "Cancel", { id: "trigger-delete-cancel", style: "btn-ghost", attrs: id }) +
            button("trigger-control", "Delete", { style: "btn-danger", attrs: id + ' data-control="delete"', name: name, busy: trigger.id + ":delete", busyLabel: "Deleting\u2026" })
          : (actions.replaceSecret ? button("trigger-setup", "Set up", { id: "trigger-setup-" + trigger.id, attrs: id, name: name }) : "") +
            (actions.edit ? button("trigger-edit", "Edit", { id: "trigger-edit-" + trigger.id, attrs: id, name: name }) : "") +
            (actions.pause ? button("trigger-control", "Pause", { id: "trigger-control-" + trigger.id, attrs: id + ' data-control="pause"', name: name, busy: trigger.id + ":pause", busyLabel: "Pausing\u2026" }) : "") +
            (actions.resume ? button("trigger-control", "Resume", { id: "trigger-control-" + trigger.id, attrs: id + ' data-control="resume"', name: name, busy: trigger.id + ":resume", busyLabel: "Resuming\u2026" }) : "") +
            (actions.delete ? button("trigger-delete-ask", "Delete", { id: "trigger-delete-" + trigger.id, style: "btn-ghost agent-schedule-delete", attrs: id, name: name }) : "")) +
        "</div></article>";
    }

    function conditionHtml(rule, at) {
      var data = function (name) { return ' data-action="trigger-condition-' + name + '" data-at="' + at + '"'; };
      return '<div class="trigger-condition">' +
        text("trigger-condition-path-" + at, rule.path, SENDERS[state.form.sender].field, data("path") + ' aria-label="Field"') +
        '<span class="select-wrap"><select class="input" aria-label="Comparison"' + data("op") + ' id="trigger-condition-op-' + at + '"' + (state.busy ? " disabled" : "") + ">" + Object.keys(OPS).map(function (op) {
          return '<option value="' + op + '"' + (op === rule.op ? " selected" : "") + ">" + OPS[op] + "</option>";
        }).join("") + '</select><span class="select-caret">' + host.icon("chevron-down") + "</span></span>" +
        (rule.op === "exists" ? "<span></span>" : text("trigger-condition-value-" + at, rule.value, "Value", data("value") + ' aria-label="Value"')) +
        button("trigger-condition-remove", "Remove", { style: "btn-ghost", attrs: ' data-at="' + at + '"' }) + "</div>";
    }

    function connectionsHtml(form) {
      var offered = state.connections.concat(form.connections.filter(function (id) {
        return !state.connections.some(function (account) { return account.id === id; });
      }).map(function (id) { return { id: id, label: "A connection that isn't ready", personal: false }; }));
      return '<fieldset class="field trigger-connections"><legend class="field-label">Connections it may use</legend>' + (offered.length ? offered.map(function (account) {
        return '<label class="trigger-connection"><input type="checkbox" id="trigger-connection-' + esc(account.id) + '" data-action="trigger-connection" value="' + esc(account.id) + '"' +
          (form.connections.indexOf(account.id) >= 0 ? " checked" : "") + (state.busy ? " disabled" : "") + "><span>" + esc(account.label) + (account.personal ? " (yours)" : "") + "</span></label>";
      }).join("") : '<p class="hint">This Agent has no connections you can use.</p>') +
        '<p class="hint">Its runs act as you. An event can carry text from strangers that tries to steer the Agent, so choose only what the task needs.</p></fieldset>';
    }

    function answerHtml(form) {
      var answer = told(form) && form.sample.answer;
      if (!answer) return "";
      var asked = JSON.parse(form.sample.asked)[0];
      if (answer.ping) return "<p>This is about the webhook itself, not an event in " + SENDERS[form.sender].label + ". It starts nothing.</p>";
      if (answer.starts) {
        return "<p><strong>This event would start a run.</strong>" + (answer.grouped === null ? "" : answer.grouped
          ? " Later events with the same " + esc(asked.groupBy) + " would share its Slack thread."
          : " It has nothing to group by in " + esc(asked.groupBy) + ", so it would be handled on its own.") + "</p>";
      }
      var reasons = (answer.type.wanted ? [] : [(answer.type.name === "other" ? "Chickpea counts it as " : "It is called ") + answer.type.name + ", which isn't one of the events you chose."])
        .concat(asked.filter.conditions.map(function (rule, at) {
          var made = answer.conditions[at];
          return made.holds ? "" : made.missing ? "It has no " + rule.path + "."
            : "\u201c" + [rule.path, OPS[rule.op]].concat(rule.op === "exists" ? [] : rule.value).join(" ") + "\u201d isn't true of it.";
        }).filter(Boolean));
      return "<p><strong>This event would be ignored.</strong></p><ul>" + reasons.map(function (reason) { return "<li>" + esc(reason) + "</li>"; }).join("") + "</ul>";
    }

    function sampleHtml(form) {
      var sample = form.sample;
      if (!sample) {
        return '<div class="field"><div>' + button("trigger-sample-open", "Try with a sample", { id: "trigger-sample-open" }) +
          '</div><p class="hint">See whether an event would start a run. Nothing is started or posted.</p></div>';
      }
      var sender = SENDERS[form.sender];
      return '<div class="trigger-sample">' +
        field("trigger-sample", "Sample event", select("trigger-sample", sender.samples.map(function (each, at) { return [String(at), each.label]; }).concat([["own", "Paste an event"]]), sample.at)) +
        (sender.nameHeader ? field("trigger-sample-name", "Event name", text("trigger-sample-name", sample.name, sender.samples[0].name), sender.label + " sends it in the " + sender.nameHeader + " header. Chickpea adds the event's action to it.") : "") +
        field("trigger-sample-event", "Event", '<textarea class="textarea mono" spellcheck="false" id="trigger-sample-event" data-action="trigger-sample-event" placeholder="{ }"' + (state.busy ? " disabled" : "") + ">" + esc(sample.text) + "</textarea>",
          "You can change it. Nothing is started or posted.") +
        (sample.error && told(form) ? '<p class="field-error" role="alert">' + esc(sample.error) + "</p>" : "") +
        '<div class="trigger-answer" id="trigger-answer" role="status">' + answerHtml(form) + "</div><div>" +
        button("trigger-sample-check", "Check this event", { id: "trigger-sample-check", attrs: ' aria-describedby="trigger-answer"', busy: "sample", busyLabel: "Checking\u2026" }) + "</div></div>";
    }

    function formHtml(form) {
      var sender = SENDERS[form.sender];
      var channels = host.channels();
      return '<div class="trigger-form"><h4 class="trigger-title">' + (form.id ? "Edit trigger" : "New trigger") + '</h4><div class="form-grid">' +
        (form.id
          ? '<div class="field"><span class="field-label">Events come from</span><p>' + sender.label + '</p></div><div class="field"><span class="field-label">Posts in</span><p>#' + esc(form.channelName || "Channel") + "</p></div>"
          : field("trigger-sender", "Events come from", select("trigger-sender", Object.keys(SENDERS).map(function (key) { return [key, SENDERS[key].label]; }), form.sender)) +
            field("trigger-channel", "Post in", select("trigger-channel", (form.channelId ? [] : [["", "Choose a Channel"]]).concat(channels.map(function (channel) { return [channel.id, "#" + channel.name]; })), form.channelId),
              channels.length ? "" : "Add this Agent to a Channel first.")) +
        "</div>" +
        field("trigger-name", "Name", text("trigger-name", form.name, "Triage new issues")) +
        field("trigger-task", "What should the Agent do?", '<textarea class="textarea" id="trigger-task" data-action="trigger-task" placeholder="Say what the issue is about and how urgent it looks. Post nothing if it is a duplicate."' + (state.busy ? " disabled" : "") + ">" + esc(form.task) + "</textarea>",
          "It reads the event, and does this each time one arrives." + (host.billed ? " A run that posts a result counts as one task. A run with nothing to report doesn't." : "")) +
        field("trigger-types", "Which events?", text("trigger-types", form.types, sender.types),
          "Leave this empty to take every event." + (sender.nameHeader ? " " + sender.label + " doesn't sign event names, so use a condition for a rule that must hold." : "")) +
        '<div class="field"><span class="field-label">Only when</span>' + form.conditions.map(conditionHtml).join("") +
        (form.conditions.length < MAX_CONDITIONS ? "<div>" + button("trigger-condition-add", "Add a condition", { id: "trigger-condition-add" }) + "</div>" : "") +
        '<p class="hint">All of them must hold. Other events are ignored, and the Agent never sees them.</p></div>' +
        field("trigger-group", "Handle together (optional)", text("trigger-group", form.groupBy, sender.field), "Events with the same value in this field share one Slack thread, and those that wait together go to one run.") +
        sampleHtml(form) +
        connectionsHtml(form) +
        (form.error ? '<p class="field-error" role="alert">' + esc(form.error) + "</p>" : "") +
        (form.newer ? "<div>" + button("trigger-form-newer", "Discard my changes and show theirs") + "</div>" : "") +
        '<div class="trigger-foot">' + button("trigger-form-cancel", "Cancel", { style: "btn-ghost", small: false }) + '<span class="spacer"></span>' +
        button("trigger-form-save", form.id ? "Save" : "Create trigger", { id: "trigger-form-save", style: "btn-primary", small: false, busy: "save", busyLabel: "Saving\u2026" }) + "</div></div>";
    }

    function copyRowHtml(id, label, value) {
      return '<div class="field"><label class="field-label" for="' + id + '">' + label + '</label><div class="trigger-copy"><input class="input mono" readonly spellcheck="false" id="' + id + '" value="' + esc(value) + '">' +
        '<button type="button" class="btn btn-soft" data-action="trigger-copy" data-copy="' + id + '">Copy<span class="sr-only"> ' + label.toLowerCase() + "</span></button></div></div>";
    }

    function setupHtml(setup) {
      var trigger = setup.trigger;
      var sender = SENDERS[trigger.sender];
      var missing = trigger.needs === "secret";
      var secret = setup.secret
        ? copyRowHtml("trigger-issued", "Signing secret", setup.secret) + '<p class="hint">Copy it now. It isn\'t shown again.</p>'
        : sender.issued
          ? '<div class="field"><span class="field-label">Signing secret</span><p class="hint">' + (missing ? "This trigger has no secret yet." : "It was shown once. If you lost it, make a new one. The old one stops working at once.") + "</p><div>" +
            button("trigger-secret-save", "Make a new secret", { id: "trigger-secret-save", busy: "secret", busyLabel: "Making\u2026" }) + "</div></div>"
          : '<div class="field"><label class="field-label" for="trigger-secret">Signing secret from ' + sender.label + '</label><div class="trigger-copy"><input class="input mono" type="password" autocomplete="off" spellcheck="false" id="trigger-secret" data-action="trigger-secret" value="' + esc(setup.pasted) + '"' + (state.busy ? " disabled" : "") + ">" +
            button("trigger-secret-save", missing ? "Save" : "Replace", { id: "trigger-secret-save", small: false, busy: "secret", busyLabel: "Saving\u2026" }) + '</div><p class="hint">' +
            (setup.saved ? "Saved. " + sender.label + " can send events now." : missing ? "The trigger takes no events until this is saved." : "One is saved. A new one replaces it at once.") + "</p></div>";
      return '<div class="trigger-form"><h4 class="trigger-title">Connect ' + esc(trigger.name) + " to " + (trigger.sender === "standard_webhooks" ? "your app" : sender.label) + "</h4>" +
        "<p>" + sender.add + ' <a class="hint-link" href="' + sender.docs + '" target="_blank" rel="noopener noreferrer">How to</a></p>' +
        copyRowHtml("trigger-address", "Address", trigger.address) + secret +
        (setup.error ? '<p class="field-error" role="alert">' + esc(setup.error) + "</p>" : "") +
        '<div class="trigger-foot"><span class="spacer"></span>' + button("trigger-setup-done", "Done", { id: "trigger-setup-done", style: "btn-primary", small: false }) + "</div></div>";
    }

    function html(agentId) {
      if (state.agentId !== agentId || (!state.loaded && !state.error)) return '<div class="empty"><p class="hint">Loading triggers&hellip;</p></div>';
      if (state.form) return formHtml(state.form);
      if (state.setup) return setupHtml(state.setup);
      var live = '<p class="agent-schedule-live' + (state.error ? " error" : "") + '" role="' + (state.error ? "alert" : "status") + '">' + esc(state.error || state.notice) +
        (state.error && !state.loaded ? " " + button("trigger-retry", "Retry") : "") + "</p>";
      if (!state.loaded) return live;
      var add = state.available ? button("trigger-new", "New trigger", { id: "trigger-new", style: "btn-primary" }) : "";
      if (!state.triggers.length) {
        return live + '<div class="empty"><p class="field-label">No triggers</p><p class="hint">' +
          (state.available ? "Start this Agent when GitHub, Stripe or another app sends an event." : "Triggers aren't available in this workspace yet.") + "</p>" + add + "</div>";
      }
      return live + (add ? '<div class="trigger-head">' + add + "</div>" : "") + '<div class="agent-schedule-list">' + state.triggers.map(rowHtml).join("") + "</div>" +
        '<p class="hint agent-schedule-privacy-note">A trigger starts at most 50 runs a day. Events past that wait for up to a day.' +
        (host.billed ? " Each run that posts a result counts as one task." : "") + "</p>";
    }

    return {
      load: load,
      show: show,
      html: html,
      dirty: dirty,
      // Somebody tried to leave the Agent with a form that is not saved.
      keepEditing: function () { state.form.error = "Save or cancel this trigger before you leave."; },
      click: click,
      input: input,
      count: function (agentId) { return state.agentId === agentId ? state.triggers.length : 0; },
      attention: function (agentId) { return state.agentId === agentId && Boolean(state.form || state.error); }
    };
  }

  root.ChickpeaTriggers = { attach: attach };
})(typeof window !== "undefined" ? window : globalThis);
