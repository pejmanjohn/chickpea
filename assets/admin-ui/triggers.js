// The Triggers tab of an Agent's page in Admin: the work it starts when another
// app sends an event. Admin (admin.js) draws the tab's panel with html() and the
// dialog over it with dialog(), and passes on the clicks and edits inside both. See docs/design/event-triggers.md.
(function (root) {
  "use strict";

  // What can happen in each app, said the way a person would say it. A trigger keeps only `types`, `conditions` and
  // `groupBy`, so one made anywhere else is still read, and one that nothing here says is shown by its event names.
  //   says, gives: what happens, and what the Agent then does with the task that comes with it.
  //   name, one, many: in the list of triggers, and for one or more of them.
  //   repeats: several can come about one thing, `about`, which `groupBy` keeps in one Slack thread. It is the app's own
  //   id of that thing: an organization sends the events of all its repositories, and each has an issue 1.
  //   tick: what its owner chooses in the app, which sends nothing else. `steps` say where, in each app's own words.
  //   They are written into the page as they are, so what they are given is escaped before.
  //   fields: what "only some" can be told by. sample: made up, in the shape that the app documents.
  // `issued` senders sign with a secret that Chickpea makes. The others show their own once they have the address.
  // Those with a `nameHeader` say there what an event is called, and do not sign it.
  // `page` is where an app's webhooks are kept. GitHub has one for each repository, so it is made from its name.
  var ISSUE = { id: 2400000001, number: 1347, title: "Login button does nothing on Safari", state: "open", body: "I press Log in and the page stays as it is.",
    html_url: "https://github.com/octo-org/shop/issues/1347", user: { login: "octocat" }, labels: [{ name: "bug" }] };
  var PULL = { id: 2400000002, number: 42, title: "Fix the login button on Safari", state: "open", draft: false, merged: false, body: "Fixes #1347.",
    html_url: "https://github.com/octo-org/shop/pull/42", user: { login: "octocat" }, labels: [{ name: "bug" }], head: { ref: "fix-login" }, base: { ref: "main" } };
  var REPOSITORY = { name: "shop", full_name: "octo-org/shop", private: true };
  var PULL_FIELDS = [["the label", "pull_request.labels.name"], ["the title", "pull_request.title"], ["the repository", "repository.name"],
    ["the author", "pull_request.user.login"], ["the target branch", "pull_request.base.ref"]];
  function github(more) { return Object.assign({ repository: REPOSITORY, sender: { login: "octocat" } }, more); }
  function stripe(type, object) { return { id: "evt_sample", object: "event", created: 1790000000, livemode: false, type: type, data: { object: object } }; }
  function sentry(action, data) {
    return { action: action, installation: { uuid: "00000000-0000-4000-8000-000000000000" }, actor: { id: "sentry", name: "Sentry", type: "application" }, data: data };
  }
  function linear(type, url, data) {
    return { action: "create", type: type, createdAt: "2026-01-23T12:53:18.084Z", url: url, webhookTimestamp: 1790000000000, actor: { id: "user-sample", type: "user", name: "Sam" }, data: data };
  }
  var SENDERS = {
    github: {
      label: "GitHub", issued: true, nameHeader: "X-GitHub-Event", types: "issues.opened, pull_request.*",
      docs: "https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks", sent: "GitHub keeps the ones it sent under Recent Deliveries.",
      steps: function (tick, names) {
        return [["Open the webhook page of your repository or organization. It's under <b>Settings</b>, <b>Webhooks</b>, <b>Add webhook</b>.", "repository"], ["Paste this as the <b>Payload URL</b>.", "address"],
          ["Paste this secret, and set the content type to <b>application/json</b>.", "secret"],
          ["Choose " + (tick ? "<b>Let me select individual events</b>, tick <b>" + tick + "</b>" : names ? "<b>Let me select individual events</b>, tick those for " + names : "which events to send") + ", and press <b>Add webhook</b>."]];
      },
      happens: [
        { id: "issue_opened", says: "a new issue is opened", gives: "says what it's about and how urgent it looks", name: "New issues", one: "issue", many: "issues", tick: "Issues", types: ["issues.opened"], groupBy: "issue.id",
          fields: [["the label", "issue.labels.name"], ["the title", "issue.title"], ["the repository", "repository.name"], ["the author", "issue.user.login"]],
          task: "Say what the issue is about and how urgent it looks. Stay quiet if it's a duplicate.",
          sample: { title: "#1347 Login button does nothing on Safari", name: "issues", event: github({ action: "opened", issue: ISSUE }) } },
        { id: "commented", repeats: true, about: "conversation", says: "someone comments on an issue or pull request", gives: "tells you if the comment changes anything", name: "New comments", one: "comment", many: "comments", tick: "Issue comments", types: ["issue_comment.created"], groupBy: "issue.id",
          fields: [["the comment", "comment.body"], ["the author", "comment.user.login"], ["the repository", "repository.name"]],
          task: "Tell us if the comment changes anything. Stay quiet if it doesn't.",
          sample: { title: "\u201cIt happens on the iPad too.\u201d on #1347", name: "issue_comment", event: github({ action: "created", issue: ISSUE,
            comment: { id: 1, body: "It happens on the iPad too.", html_url: ISSUE.html_url + "#issuecomment-1", user: { login: "octocat" } } }) } },
        { id: "pull_opened", says: "a pull request is opened", gives: "sums it up and says what to review", name: "New pull requests", one: "pull request", many: "pull requests", tick: "Pull requests", types: ["pull_request.opened"], groupBy: "pull_request.id",
          fields: PULL_FIELDS, task: "Sum up what it changes and what a reviewer should look at.",
          sample: { title: "#42 Fix the login button on Safari", name: "pull_request", event: github({ action: "opened", number: 42, pull_request: PULL }) } },
        { id: "pull_merged", says: "a pull request is merged", gives: "writes one line that support can pass on", name: "Merged pull requests", one: "pull request", many: "pull requests", tick: "Pull requests", types: ["pull_request.closed"],
          conditions: [{ path: "pull_request.merged", op: "is", value: "true" }], groupBy: "pull_request.id",
          fields: PULL_FIELDS, task: "Write one line that support can pass on to customers.",
          sample: { title: "#42 Fix the login button on Safari", name: "pull_request", event: github({ action: "closed", number: 42, pull_request: Object.assign({}, PULL, { state: "closed", merged: true }) }) } },
        { id: "workflow_failed", repeats: true, says: "a workflow fails", gives: "says what failed and on which branch", name: "Failed workflows", one: "workflow", many: "workflows", tick: "Workflow runs", types: ["workflow_run.completed"],
          conditions: [{ path: "workflow_run.conclusion", op: "is", value: "failure" }], groupBy: "workflow_run.id",
          fields: [["the workflow", "workflow_run.name"], ["the branch", "workflow_run.head_branch"], ["the repository", "repository.name"]],
          task: "Say what failed and on which branch.",
          sample: { title: "Tests failed on main", name: "workflow_run", event: github({ action: "completed", workflow_run: { id: 30433642, name: "Tests", head_branch: "main", status: "completed", conclusion: "failure",
            display_title: "Fix the login button on Safari", html_url: "https://github.com/octo-org/shop/actions/runs/30433642" } }) } }
      ]
    },
    stripe: {
      label: "Stripe", types: "charge.dispute.created, invoice.*",
      docs: "https://docs.stripe.com/webhooks", page: "https://dashboard.stripe.com/webhooks", sent: "Stripe keeps the ones it sent under Event deliveries.",
      // A thin event has none of the details that a trigger filters by and the Agent reads.
      steps: function (tick, names) {
        return [["In Stripe's <b>Webhooks</b> tab, press <b>Create an event destination</b>, and choose <b>Your account</b>."],
          ["Choose the <b>Snapshot</b> format, not Thin, and select " + (tick ? "the event <b>" + tick + "</b>." : names || "the events to send") + (tick ? "" : ".")],
          ["Continue, choose <b>Webhook endpoint</b>, paste this as the <b>Endpoint URL</b>, and create it.", "address"], ["Press <b>Reveal secret</b>, and bring the secret back here.", "secret"]];
      },
      happens: [
        { id: "disputed", says: "a payment is disputed", gives: "says how much, why, and what to send", name: "Disputed payments", one: "dispute", many: "disputes", tick: "charge.dispute.created", types: ["charge.dispute.created"], groupBy: "data.object.id",
          fields: [["the reason", "data.object.reason"], ["the currency", "data.object.currency"]],
          task: "Say how much it's for, why it's disputed and what we need to send.",
          sample: { title: "$42.00, marked as fraudulent", event: stripe("charge.dispute.created", { id: "du_sample", object: "dispute", amount: 4200, currency: "usd", charge: "ch_sample", reason: "fraudulent", status: "needs_response" }) } },
        { id: "invoice_failed", repeats: true, says: "an invoice payment fails", gives: "says who it is and whether anyone needs to act", name: "Failed invoice payments", one: "invoice", many: "invoices", tick: "invoice.payment_failed", types: ["invoice.payment_failed"], groupBy: "data.object.id",
          fields: [["the customer's email", "data.object.customer_email"], ["the currency", "data.object.currency"]],
          task: "Say who it is and whether anyone needs to act.",
          sample: { title: "$42.00 for sam@example.com, first try", event: stripe("invoice.payment_failed", { id: "in_sample", object: "invoice", customer: "cus_sample", customer_email: "sam@example.com", amount_due: 4200, currency: "usd", attempt_count: 1, status: "open" }) } },
        { id: "subscribed", says: "a subscription is created", gives: "says what they subscribed to", name: "New subscriptions", one: "subscription", many: "subscriptions", tick: "customer.subscription.created", types: ["customer.subscription.created"], groupBy: "data.object.id",
          fields: [["the currency", "data.object.currency"], ["the status", "data.object.status"]],
          task: "Say what they subscribed to, in one line.",
          sample: { title: "$25.00 a month", event: stripe("customer.subscription.created", { id: "sub_sample", object: "subscription", customer: "cus_sample", currency: "usd", status: "active",
            items: { data: [{ quantity: 1, price: { unit_amount: 2500, currency: "usd", recurring: { interval: "month" } } }] } }) } }
      ]
    },
    sentry: {
      label: "Sentry", nameHeader: "Sentry-Hook-Resource", types: "issue.created, event_alert.*",
      docs: "https://docs.sentry.io/integrations/integration-platform/webhooks/", page: "https://sentry.io/orgredirect/organizations/:orgslug/settings/developer-settings/", sent: "",
      steps: function (tick, names, after) {
        return [["In <b>Organization Settings</b>, open <b>Integrations</b>, then <b>Custom Integrations</b>, and create an internal one."],
          ["Paste this as its webhook URL.", "address"], [tick || "Choose which webhooks it sends" + (names ? ", for " + names : "") + ", and save it."], ["Bring its client secret back here.", "secret"]].concat(after ? [[after]] : []);
      },
      happens: [
        { id: "error_new", says: "a new issue appears", gives: "explains it in plain words and says who it affects", name: "New issues", one: "issue", many: "issues", tick: "Under webhooks, tick <b>issue</b>, and save it.", types: ["issue.created"], groupBy: "data.issue.id",
          fields: [["the level", "data.issue.level"], ["the project", "data.issue.project.slug"], ["the title", "data.issue.title"]],
          task: "Explain the issue in plain words and say who it affects.",
          sample: { title: "TypeError: cart is undefined", name: "issue", event: sentry("created", { issue: { id: "1234567890", shortId: "SHOP-1F", title: "TypeError: cart is undefined", culprit: "checkout/total",
            level: "error", status: "unresolved", platform: "javascript", project: { name: "shop", slug: "shop" }, web_url: "https://example-org.sentry.io/issues/1234567890/" } }) } },
        { id: "alert", repeats: true, about: "issue", says: "an issue alert goes off", gives: "says whether anyone should look now", name: "Issue alerts", one: "alert", many: "alerts", tick: "Turn on <b>Alert Action</b>, and save it.", after: "In your alert, add the action that sends a notification through this integration.", types: ["event_alert.triggered"], groupBy: "data.event.issue_id",
          fields: [["the rule", "data.triggered_rule"], ["the level", "data.event.level"]],
          task: "Say what the alert is about and whether anyone should look now.",
          sample: { title: "Checkout errors", name: "event_alert", event: sentry("triggered", { triggered_rule: "Checkout errors", event: { event_id: "e4874d664c3540c1a32eab185f12c5ab", issue_id: "1234567890",
            culprit: "checkout/total", level: "error", platform: "javascript", web_url: "https://example-org.sentry.io/issues/1234567890/" } }) } }
      ]
    },
    linear: {
      label: "Linear", types: "Issue.create, Comment.*",
      docs: "https://linear.app/developers/webhooks", page: "https://linear.app/settings/api", sent: "",
      steps: function (tick, names) {
        return [["In Linear's <b>Settings</b>, open <b>API</b>, and press <b>New webhook</b>. Only a workspace admin can."], ["Paste this address.", "address"],
          ["Under data changes, choose " + (tick ? "<b>" + tick + "</b>" : names ? "those for " + names : "what to send") + "."], ["Save it, open it again, and bring its signing secret back here.", "secret"]];
      },
      happens: [
        { id: "issue_created", says: "an issue is created", gives: "says what it's about and which team should take it", name: "New issues", one: "issue", many: "issues", tick: "Issues", types: ["Issue.create"], groupBy: "data.id",
          fields: [["the label", "data.labels.name"], ["the priority", "data.priorityLabel"], ["the team", "data.team.name"], ["the state", "data.state.name"]],
          task: "Say what it's about and which team should take it.",
          sample: { title: "SHOP-12 Login button does nothing on Safari", event: linear("Issue", "https://linear.app/example/issue/SHOP-12", { id: "issue-sample", identifier: "SHOP-12", number: 12,
            title: "Login button does nothing on Safari", description: "I press Log in and the page stays as it is.", priority: 2, priorityLabel: "High", state: { name: "Triage", type: "triage" },
            team: { key: "SHOP", name: "Shop" }, labels: [{ name: "Bug" }] }) } },
        { id: "commented", repeats: true, about: "issue", says: "someone comments on an issue", gives: "tells you if the comment changes anything", name: "New comments", one: "comment", many: "comments", tick: "Issue comments", types: ["Comment.create"], groupBy: "data.issueId",
          fields: [["the comment", "data.body"]],
          task: "Tell us if the comment changes anything. Stay quiet if it doesn't.",
          sample: { title: "\u201cIt happens on the iPad too.\u201d on SHOP-12", event: linear("Comment", "https://linear.app/example/issue/SHOP-12#comment-sample", { id: "comment-sample", body: "It happens on the iPad too.", issueId: "issue-sample", userId: "user-sample" }) } }
      ]
    },
    zendesk: {
      label: "Zendesk", types: "zen:event-type:ticket.created",
      docs: "https://support.zendesk.com/hc/en-us/articles/4408839108378-Creating-webhooks-to-interact-with-third-party-systems", sent: "",
      steps: function (tick, names) {
        return [["In Admin Center, open <b>Apps and integrations</b>, then <b>Webhooks</b>, and press <b>Create webhook</b>."],
          ["Choose <b>Zendesk events</b>, select " + (tick ? "the event for " + tick : names || "the events to send") + ", and press <b>Next</b>."],
          ["Name it, paste this as the <b>Endpoint URL</b>, and create it. It needs no authentication, because Zendesk signs what it sends.", "address"],
          ["Open the webhook, and bring its signing secret back here.", "secret"]];
      },
      happens: [
        { id: "ticket_created", says: "a ticket is created", gives: "sums it up and suggests a first reply", name: "New tickets", one: "ticket", many: "tickets", tick: "a ticket being created", types: ["zen:event-type:ticket.created"], groupBy: "detail.id",
          fields: [["the priority", "detail.priority"], ["the tag", "detail.tags"], ["the subject", "detail.subject"], ["the status", "detail.status"]],
          task: "Sum up the ticket and suggest a first reply.",
          sample: { title: "\u201cI was charged twice\u201d", event: { id: "event-sample", type: "zen:event-type:ticket.created", subject: "zen:ticket:5158", time: "2026-01-08T10:12:07Z", account_id: 1, zendesk_event_version: "2022-11-06",
            detail: { id: "5158", subject: "I was charged twice", description: "My card shows two payments for one order.", status: "OPEN", priority: "HIGH", type: "PROBLEM",
              requester_id: "1001", is_public: true, tags: ["billing"], via: { channel: "email" } }, event: { meta: { sequence: { id: "sequence-sample", position: 1 } } } } } },
        { id: "ticket_commented", repeats: true, about: "ticket", says: "a comment is added to a ticket", gives: "tells you if it needs an answer today", name: "New ticket comments", one: "comment", many: "comments", tick: "a comment being added to a ticket", types: ["zen:event-type:ticket.comment_added"], groupBy: "detail.id",
          fields: [["the comment", "event.comment.body"], ["public", "event.comment.is_public"], ["the priority", "detail.priority"], ["the tag", "detail.tags"]],
          task: "Tell us if the comment needs an answer today. Stay quiet if it doesn't.",
          sample: { title: "\u201cAny news on my refund?\u201d on #5158", event: { id: "event-sample", type: "zen:event-type:ticket.comment_added", subject: "zen:ticket:5158", time: "2026-01-08T11:02:41Z", account_id: 1, zendesk_event_version: "2022-11-06",
            detail: { id: "5158", subject: "I was charged twice", status: "OPEN", priority: "HIGH", tags: ["billing"] },
            event: { comment: { id: "2002", body: "Any news on my refund?", is_public: true, author: { id: "1001", is_staff: false } } } } } }
      ]
    },
    standard_webhooks: {
      label: "another app", issued: true, types: "order.created, order.*",
      docs: "https://www.standardwebhooks.com/", sent: "",
      steps: function (tick, names) {
        return [["Open the webhook settings of your app. It has to sign its requests the Standard Webhooks way."], ["Paste this address.", "address"], ["Paste this secret.", "secret"]].concat(names ? [["Have it send " + names + "."]] : []);
      },
      happens: [],
      sample: { title: "order_1001, 42.00 from Sam", event: { type: "order.created", timestamp: "2026-01-08T10:12:07Z", data: { id: "order_1001", total: 42, currency: "usd", customer: "Sam" } } }
    }
  };
  // Every app can also send all it has, or events that only its owner can name.
  Object.keys(SENDERS).forEach(function (key) {
    var sender = SENDERS[key];
    var common = { one: "event", many: "events", tick: "", types: [], groupBy: "", fields: [], task: "Say what happened, in one line.", sample: sender.sample || sender.happens[0].sample };
    sender.happens = sender.happens.concat([
      Object.assign({ id: "any", says: "anything happens", name: "Every event" }, common),
      Object.assign({ id: "other", says: "one of your events arrives", name: "" }, common)
    ]);
    sender.happens.forEach(function (happening) { happening.conditions = happening.conditions || []; });
  });

  var OPS = { is: "is", is_not: "isn't", contains: "contains", exists: "is there" };
  var STATUS = { active: ["active", "Active"], paused: ["paused", "Paused"], needs_attention: ["attention", "Needs attention"] };
  var MAX_CONDITIONS = 5;
  // What a post can carry beside its text, as a preview names it.
  var POST_PARTS = { cards: "cards", table: "a table", chart: "a chart", details: "a section to open" };
  // Connecting is watched this often, and for about ten minutes.
  var WATCH_MS = 3000;
  var WATCHES = 200;
  // A preview is stopped after 15 minutes. One that gets no answer this many times in a row is given up.
  var LOST_ANSWERS = 10;

  var UNFINISHED = "Finish this trigger or close it first. Closing it throws away what you wrote.";

  function same(one, other) { return JSON.stringify(one) === JSON.stringify(other); }

  // What a saved filter says in words. What is left of its conditions is what its owner added.
  function happeningOf(sender, filter) {
    var all = SENDERS[sender].happens;
    return all.find(function (each) {
      return each.id !== "other" && same(each.types, filter.types) && each.conditions.every(function (rule, at) { return same(rule, filter.conditions[at]); });
    }) || all[all.length - 1];
  }

  function attach(host) {
    var esc = host.esc;
    var state = empty("");

    // `form`: the trigger being made or edited. `setup`: the one being connected to its app.
    // Each keeps the trigger as it was when it opened, so a refresh behind it changes nothing it shows or sends.
    function empty(agentId) {
      return { agentId: agentId, available: true, preview: false, triggers: [], connections: [], loaded: false, busy: "", error: "", notice: "", confirm: "", form: null, setup: null };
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
    function appName(sender) { return sender === "standard_webhooks" ? "your app" : SENDERS[sender].label; }
    function agentName() { return host.agent().name || "the Agent"; }
    function capital(text) { return text.charAt(0).toUpperCase() + text.slice(1); }
    function andList(names) { return names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]; }
    function channelName(id, otherwise) {
      var found = host.channels().find(function (channel) { return channel.id === id; });
      return found && found.name || otherwise || "its Channel";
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
        Object.assign(state, { available: body.available, preview: body.preview === true, triggers: body.triggers, connections: body.connections, loaded: true });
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
        state = Object.assign(empty(left), { available: state.available, preview: state.preview, triggers: state.triggers, connections: state.connections, loaded: state.loaded, form: state.form });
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

    function happening(form) { return SENDERS[form.sender].happens.find(function (each) { return each.id === form.event; }); }

    // A condition's `known` is false once its owner writes the field's own name.
    function shownRule(event, rule) {
      return Object.assign({ value: "", known: event.fields.some(function (field) { return field[1] === rule.path; }) }, rule);
    }

    function draft(trigger) {
      var event = happeningOf(trigger.sender, trigger.filter);
      return {
        version: trigger.version, name: trigger.name, task: trigger.task, event: event.id, types: trigger.filter.types.join(", "),
        conditions: trigger.filter.conditions.slice(event.conditions.length).map(function (rule) { return shownRule(event, rule); }),
        groupBy: trigger.groupBy || "", connections: trigger.connectionAccountIds.slice()
      };
    }

    // What a person may have chosen or typed, to tell whether they did and whether somebody else changed the same.
    function typed(form) {
      return JSON.stringify([form.sender, form.channelId, form.name, form.task, form.event, form.event === "other" ? form.types : "", form.conditions.map(function (rule) {
        return [rule.path, rule.op, rule.op === "exists" ? "" : rule.value];
      }), form.groupBy, form.connections.slice().sort()]);
    }

    // `step` is the page of the dialog: "app", "event" or "task". One that is edited starts at its task.
    // `picked` is false until the person chooses what happens. `naming` is true while they write events by name, and
    // `names` is what they wrote so far: it becomes `types` once they go on, and is dropped if they go back.
    function openForm(trigger) {
      var channels = host.channels();
      Object.assign(state, { error: "", notice: "", confirm: "", setup: null });
      state.form = Object.assign({ id: "", sender: "github", channelId: channels.length === 1 ? channels[0].id : "", channelName: "", error: "", newer: null, attempt: null, own: null, asked: "", tried: null, kept: {}, more: false },
        trigger ? Object.assign({ id: trigger.id, sender: trigger.sender, channelId: trigger.channel.id, channelName: trigger.channel.name, step: "task", picked: true }, draft(trigger))
          : { version: 0, name: "", task: "", event: SENDERS.github.happens[0].id, types: "", conditions: [], groupBy: "", connections: [], step: "app", picked: false });
      Object.assign(state.form, { naming: Boolean(trigger) && !happening(state.form).gives, suggested: trigger ? happening(state.form).task : "", more: Boolean(trigger) && used(state.form), names: state.form.types });
      state.form.opened = typed(state.form);
      host.render();
      host.focus("trigger-page");
    }

    function turn(form, step) {
      Object.assign(form, { step: step, error: "", names: form.types, naming: form.picked && !happening(form).gives });
      host.render();
      host.focus("trigger-page");
    }

    function goBack(form) { turn(form, form.step === "task" ? "event" : form.id ? "task" : "app"); }

    // Nothing is lost with a new trigger until something is written in it, so what is only chosen is no reason to ask.
    function chosen(form, change) {
      var untouched = !unsaved(form);
      if (form.picked) form.kept[form.sender + " " + form.event] = { conditions: form.conditions, groupBy: form.groupBy };
      Object.assign(form, change, { own: null, tried: null, regrouped: false });
      if (untouched && !form.id) form.opened = typed(form);
    }

    function pickApp(form, sender) {
      if (sender !== form.sender) chosen(form, { sender: sender, event: SENDERS[sender].happens[0].id, picked: false, naming: false, types: "", conditions: [], groupBy: "" });
      turn(form, "event");
    }

    // Events by name, or all of them when none is named.
    function pickNamed(form) {
      var names = form.names.trim();
      var wrong = typesSlip(namesIn(names));
      if (wrong) {
        form.error = wrong[1];
        host.render();
        host.focus(wrong[0]);
        return;
      }
      choose(form, names ? "other" : "any", names);
      turn(form, "task");
    }

    // The Channel a new trigger would post in. One that went meanwhile is not chosen any more.
    function channelOf(form) {
      return form.id || host.channels().some(function (channel) { return channel.id === form.channelId; }) ? form.channelId : "";
    }

    function unsaved(form) { return typed(form) !== form.opened || form.names !== form.types; }
    function dirty(agentId) { return state.agentId === agentId && Boolean(state.form) && unsaved(state.form); }

    function namesIn(text) { return text.split(/[\s,]+/).filter(Boolean); }

    // What was said about the last choice is kept for when it is chosen again. Of its rules, those stay that the new one
    // has too, such as the label. Every event, and events by name, can have them all: a trigger must not come to take more
    // than its owner sees. Naming the events that the last choice stood for keeps what that choice stood for as well.
    function choose(form, id, names) {
      var was = happening(form);
      var event = SENDERS[form.sender].happens.find(function (each) { return each.id === id; });
      if (form.picked && id === was.id) { form.types = names; return; }
      var listed = Boolean(event.gives);
      var renamed = form.picked && id === "other" && was.gives && same(namesIn(names), was.types);
      var stays = renamed ? was.conditions.concat(form.conditions).map(function (rule) { return Object.assign({ value: "" }, rule, { known: false }); }) : form.conditions.map(function (rule) {
        var name = was.fields.find(function (field) { return field[1] === rule.path; });
        var here = name && event.fields.find(function (field) { return field[0] === name[0]; });
        return here ? Object.assign({}, rule, { path: here[1] }) : !listed || !rule.known ? Object.assign({}, rule, { known: false }) : null;
      }).filter(Boolean);
      chosen(form, Object.assign({}, form.kept[form.sender + " " + id] || { conditions: stays, groupBy: renamed || !listed && form.groupBy !== was.groupBy ? form.groupBy : event.groupBy }, {
        event: id, types: names, picked: true, suggested: event.task,
        // The task that came with the last choice goes with it, unless they made it their own.
        task: !form.task.trim() || form.task === form.suggested ? event.task : form.task
      }));
    }

    function formBody(form) {
      var event = happening(form);
      return {
        name: form.name.trim() || (event.name ? event.name + " in " + appName(form.sender) : capital(SENDERS[form.sender].label) + " events").slice(0, 80),
        task: form.task.trim(), groupBy: form.groupBy.trim() || null, connectionAccountIds: form.connections,
        filter: {
          types: event.id === "other" ? namesIn(form.types) : event.types,
          conditions: event.conditions.concat(form.conditions.map(function (rule) {
            return Object.assign({ path: rule.path.trim(), op: rule.op }, rule.op === "exists" ? {} : { value: rule.value });
          }))
        }
      };
    }

    // The server checks everything again. These are the slips a person can fix without asking it.
    function slip(form, body) {
      if (form.id && !form.name.trim()) return ["trigger-name", "Give this trigger a name."];
      if (!body.task) return ["trigger-task", "Say what " + agentName() + " should do."];
      return channelSlip(form) || filterSlip(form, body);
    }

    function channelSlip(form) {
      if (channelOf(form)) return null;
      return host.channels().length ? ["trigger-channel", "Choose the Channel it posts in."] : ["trigger-form-save", "Add this Agent to a Channel first."];
    }

    function typesSlip(types) {
      return types.every(function (type) { return /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}(\.\*)?$/.test(type); }) ? null
        : ["trigger-types", "Separate event names with commas. A name may end in .* to take every event under it."];
    }

    function filterSlip(form, body) {
      var fieldPath = /^[A-Za-z0-9_$-]{1,64}(\.[A-Za-z0-9_$-]{1,64}){0,7}$/;
      var example = exampleField(form);
      for (var i = 0; i < form.conditions.length; i += 1) {
        var rule = form.conditions[i];
        if (!fieldPath.test(rule.path.trim())) return ["trigger-condition-path-" + i, "Write a field with dots, such as " + example + "."];
        if (rule.op !== "exists" && !rule.value) return ["trigger-condition-value-" + i, "Say what " + fieldName(form, rule.path) + " is compared with."];
      }
      if (body.groupBy && !fieldPath.test(body.groupBy)) return ["trigger-group", "Write a field with dots, such as " + example + "."];
      return null;
    }

    function exampleField(form) { return happening(form).groupBy || SENDERS[form.sender].happens[0].groupBy || "data.id"; }

    function fieldName(form, at) {
      var field = happening(form).fields.find(function (each) { return each[1] === at; });
      return field ? field[0] : at;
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
      else Object.assign(body, { sender: form.sender, channelId: channelOf(form), timezone: host.timezone() });
      // A repeat of the same request carries the same key, so it is made once.
      var request = JSON.stringify(body);
      if (!form.attempt || form.attempt.request !== request) form.attempt = { request: request, key: key() };
      return send("save", form.id ? "PUT" : "POST", form.id ? "/" + encodeURIComponent(form.id) : "", body, function (answer) {
        keep(answer.trigger);
        state.form = null;
        if (!form.id) return openSetup(answer.trigger, answer.secret, true);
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

    // ---- Trying it on an event ----------------------------------------------

    // The example that comes with what was chosen, or an event the person pastes.
    function tryBody(form) {
      var body = formBody(form);
      var sample = happening(form).sample;
      return {
        sender: form.sender, filter: body.filter, groupBy: body.groupBy, eventName: asksName(form) ? form.own.name.trim() : sample.name || "",
        event: form.own ? form.own.text : JSON.stringify(sample.event)
      };
    }

    // A real event may be another kind than what was chosen, and only its header says so.
    function asksName(form) { return Boolean(form.own && SENDERS[form.sender].nameHeader); }

    // Their own event starts as the example, to change or to replace.
    function ownEvent(form) {
      var event = happening(form);
      return event.id === "other" ? { text: "", name: "" } : { text: JSON.stringify(event.sample.event, null, 2), name: event.types.length ? event.sample.name || "" : "" };
    }

    function previewBody(form) {
      var body = formBody(form);
      return Object.assign(tryBody(form), {
        name: body.name, task: body.task, connectionAccountIds: body.connectionAccountIds, channelId: channelOf(form), timezone: host.timezone(), triggerId: form.id || null
      });
    }

    // What came back is about the form as it was, so it goes once anything that the answer was about has changed.
    function asking(form) { return JSON.stringify(state.preview ? previewBody(form) : tryBody(form)); }
    function tried(form) { return form.tried && form.asked === asking(form) ? form.tried : null; }

    function tryIt() {
      var form = state.form;
      var body = state.preview ? previewBody(form) : tryBody(form);
      var wrong = state.preview && slip(form, formBody(form)) || filterSlip(form, formBody(form)) ||
        (form.own && !form.own.text.trim() ? ["trigger-own", "Paste an event first."] : null) ||
        (asksName(form) && !body.eventName ? ["trigger-own-name", "Say what the event is called."] : null);
      Object.assign(form, { asked: asking(form), tried: wrong ? { error: wrong[1] } : null });
      if (wrong) {
        host.render();
        host.focus(wrong[0]);
        return Promise.resolve();
      }
      return send("try", "POST", state.preview ? "/preview" : "/check", body, function (answer) {
        form.tried = { check: state.preview ? answer.check : answer, preview: answer.preview || null };
        if (answer.preview) follow(form, form.tried);
        return "trigger-try";
      }, function (error) {
        form.tried = { error: said(error, "That didn't work. Try again.") };
        return "trigger-try";
      });
    }

    // Asks how a preview goes until it ends, and stops when nobody can see the answer any more.
    function follow(form, trying) {
      var preview = trying.preview;
      if (preview.state !== "running") return;
      if (trying.lost >= LOST_ANSWERS) {
        Object.assign(preview, { state: "failed", message: "Chickpea stopped answering. Try again in a minute." });
        host.render();
        return;
      }
      setTimeout(function () {
        if (state.form !== form || tried(form) !== trying) return;
        host.api(path("/preview/" + encodeURIComponent(preview.token)), { cache: "no-store" }).then(function (body) {
          trying.lost = 0;
          Object.assign(preview, body.preview);
        }, function (error) {
          trying.lost = (trying.lost || 0) + 1;
          if (error && error.status === 404) Object.assign(preview, { state: "failed", message: "This preview is gone. Try again." });
        }).then(function () {
          if (state.form !== form || tried(form) !== trying) return;
          if (preview.state !== "running") host.render();
          follow(form, trying);
        });
      }, 2000);
    }

    // ---- Connecting it to its app ----------------------------------------------

    // `made`: it was made just now, so this is the last page of making it.
    function openSetup(trigger, secret, made) {
      Object.assign(state, { form: null, error: "", notice: "", confirm: "" });
      state.setup = { trigger: trigger, secret: secret || "", pasted: "", repository: "", made: made === true, saved: false, error: "", watching: 0 };
      watch(state.setup);
      return "trigger-page";
    }

    // Until the app gets through. It cannot before it has a secret.
    function watch(setup) {
      if (setup.trigger.connected || !setup.trigger.secretVersion) return;
      if (setup.watching >= WATCHES) {
        setup.stopped = true;
        host.render();
        return;
      }
      setup.stopped = false;
      setup.watching += 1;
      var version = setup.trigger.secretVersion;
      setTimeout(function () {
        if (state.setup !== setup || setup.trigger.secretVersion !== version) return;
        host.api(path("/" + encodeURIComponent(setup.trigger.id) + "/connected"), { cache: "no-store" }).then(function (body) { return body.connected === true; }, function () { return false; }).then(function (connected) {
          if (state.setup !== setup || setup.trigger.secretVersion !== version) return;
          if (!connected) return watch(setup);
          setup.trigger = Object.assign({}, setup.trigger, { connected: true });
          keep(setup.trigger);
          host.render();
        });
      }, WATCH_MS);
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
          Object.assign(setup, { trigger: answer.trigger, pasted: "", secret: answer.secret || "", saved: !issued, watching: 0 });
          watch(setup);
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

    // GitHub keeps webhooks with each repository, or with an organization for all of its own.
    function openRepository(setup) {
      var parts = setup.repository.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").split(/[/?#]/).filter(Boolean);
      var known = parts.length && /^[A-Za-z0-9-]{1,39}$/.test(parts[0]) && (parts.length < 2 || /^[A-Za-z0-9._-]{1,100}$/.test(parts[1]));
      setup.error = known ? "" : "Write the repository as owner/name, such as acme/shop.";
      host.render();
      host.focus(known ? "trigger-repository-open" : "trigger-repository");
      if (known) root.open("https://github.com/" + (parts.length > 1 ? parts[0] + "/" + parts[1].replace(/\.git$/, "") : "organizations/" + parts[0]) + "/settings/hooks/new", "_blank", "noopener");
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

    // Back to the list, at what opened the dialog.
    function close() {
      var back = state.form && state.form.id ? "trigger-edit-" + state.form.id : state.setup && !state.setup.made ? "trigger-setup-" + state.setup.trigger.id : "trigger-new";
      Object.assign(state, { form: null, setup: null });
      host.render();
      host.focus(back);
    }

    // The Escape key. What somebody wrote is not lost to one key.
    function escape() {
      if (state.busy) return;
      if (!state.form || !unsaved(state.form)) return close();
      state.form.error = UNFINISHED;
      host.render();
    }

    function click(action, target) {
      if (!action || action.indexOf("trigger-") !== 0) return false;
      var id = target.getAttribute("data-trigger-id") || "";
      var at = Number(target.getAttribute("data-at"));
      var form = state.form;
      var focus = function (id) { host.render(); host.focus(id); };
      if (action === "trigger-retry") { state.error = ""; load(state.agentId); }
      if (state.busy) return true;
      if (action === "trigger-new") openForm(null);
      if (action === "trigger-edit" && byId(id)) openForm(byId(id));
      if (action === "trigger-app" && form && SENDERS[target.getAttribute("data-app")]) pickApp(form, target.getAttribute("data-app"));
      if (action === "trigger-happening" && form) { choose(form, target.getAttribute("data-happening"), ""); turn(form, "task"); }
      if (action === "trigger-naming" && form) { form.naming = true; focus("trigger-types"); }
      if (action === "trigger-named" && form) pickNamed(form);
      if (action === "trigger-step" && form) turn(form, target.getAttribute("data-step"));
      if (action === "trigger-back" && form) goBack(form);
      if (action === "trigger-more" && form) { form.more = !form.more; focus("trigger-more"); }
      if (action === "trigger-form-cancel") close();
      if (action === "trigger-form-save" && form) saveForm();
      if (action === "trigger-form-newer" && form && form.newer) openForm(form.newer);
      if (action === "trigger-condition-add" && form && room(form)) {
        var field = happening(form).fields[0];
        form.conditions.push({ path: field ? field[1] : "", op: "is", value: "", known: Boolean(field) });
        form.tried = null;
        form.more = true;
        focus((field ? "trigger-condition-field-" : "trigger-condition-path-") + (form.conditions.length - 1));
      }
      if (action === "trigger-condition-remove" && form) { form.conditions.splice(at, 1); Object.assign(form, { more: true, tried: null }); focus("trigger-condition-add"); }
      if (action === "trigger-try" && form) tryIt();
      if (action === "trigger-own-open" && form) { Object.assign(form, { own: ownEvent(form), tried: null }); focus("trigger-own"); }
      if (action === "trigger-own-close" && form) { Object.assign(form, { own: null, tried: null, more: true }); focus("trigger-own-open"); }
      if (action === "trigger-setup" && byId(id)) focus(openSetup(byId(id)));
      if (action === "trigger-setup-done") close();
      if (action === "trigger-repository-open" && state.setup) openRepository(state.setup);
      if (action === "trigger-secret-save" && state.setup) saveSecret();
      if (action === "trigger-watch" && state.setup) { state.setup.watching = 0; watch(state.setup); focus("trigger-setup-done"); }
      if (action === "trigger-copy") copy(target);
      if (action === "trigger-control") control(id, target.getAttribute("data-control"));
      if (action === "trigger-delete-ask") { state.confirm = id; focus("trigger-delete-cancel"); }
      if (action === "trigger-delete-cancel") { state.confirm = ""; focus("trigger-delete-" + id); }
      return true;
    }

    // Both `input` and `change` events. What a person typed stays through every redraw.
    function input(action, target) {
      if (!action || action.indexOf("trigger-") !== 0) return false;
      if (action === "trigger-secret" && state.setup) state.setup.pasted = target.value;
      if (action === "trigger-repository" && state.setup) state.setup.repository = target.value;
      var form = state.form;
      if (!form) return true;
      var answered = tried(form);
      var draw = false;
      var field = { "trigger-name": "name", "trigger-task": "task", "trigger-types": "names", "trigger-group": "groupBy" }[action];
      if (field) form[field] = target.value;
      // The rest is chosen, and what is chosen changes the words around it.
      if (action === "trigger-channel" && form.channelId !== target.value) { form.channelId = target.value; draw = true; }
      // What they were using stays in sight, whatever they chose there.
      if (action === "trigger-together" || action === "trigger-connection") form.more = true;
      if (action === "trigger-together") Object.assign(form, { groupBy: target.checked ? happening(form).groupBy : "", regrouped: true });
      var rule = form.conditions[Number(target.getAttribute("data-at"))];
      if (action === "trigger-condition-field" && rule && (rule.known ? rule.path : "") !== target.value) { Object.assign(rule, { path: target.value, known: target.value !== "", value: "" }); draw = true; }
      if (action === "trigger-condition-path" && rule) rule.path = target.value;
      if (action === "trigger-condition-value" && rule) rule.value = target.value;
      if (action === "trigger-condition-op" && rule && rule.op !== target.value) { rule.op = target.value; draw = true; }
      if (action === "trigger-own" && form.own) form.own.text = target.value;
      if (action === "trigger-own-name" && form.own) form.own.name = target.value;
      if (action === "trigger-connection") {
        form.connections = form.connections.filter(function (id) { return id !== target.value; }).concat(target.checked ? [target.value] : []);
      }
      // An answer about the form as it was is gone for good, or typing the old words again would bring it back unfinished.
      if (answered && !tried(form)) { form.tried = null; draw = true; }
      if (draw) host.render();
      return true;
    }

    // ---- Drawing -----------------------------------------------------------------

    function off() { return state.busy ? " disabled" : ""; }

    function button(action, label, options) {
      var o = options || {};
      return '<button type="button" class="btn ' + (o.style || "btn-soft") + (o.small === false ? "" : " btn-sm") + '" data-action="' + action + '"' +
        (o.id ? ' id="' + esc(o.id) + '"' : "") + (o.attrs || "") + (o.name ? ' aria-label="' + esc(label + " " + o.name) + '"' : "") + off() + ">" + esc(o.busy && state.busy === o.busy ? o.busyLabel : label) + "</button>";
    }

    function select(id, options, chosen, more) {
      return '<span class="select-wrap trigger-select"><select class="input" id="' + id + '"' + (more || ' data-action="' + id + '"') + off() + ">" + options.map(function (option) {
        return '<option value="' + esc(option[0]) + '"' + (option[0] === chosen ? " selected" : "") + ">" + esc(option[1]) + "</option>";
      }).join("") + '</select><span class="select-caret" aria-hidden="true">' + host.icon("chevron-down") + "</span></span>";
    }

    function text(id, value, placeholder, extra) {
      return '<input class="input" type="text" autocomplete="off" spellcheck="false" id="' + id + '" value="' + esc(value) + '" placeholder="' + esc(placeholder || "") + '"' + (extra || ' data-action="' + id + '"') + off() + ">";
    }

    function eventLabel(trigger) {
      var event = happeningOf(trigger.sender, trigger.filter);
      var types = trigger.filter.types;
      return event.name || types.slice(0, 3).join(", ") + (types.length > 3 ? " and " + (types.length - 3) + " more" : "");
    }

    function rowHtml(trigger) {
      var name = trigger.name || "Restricted trigger";
      var status = STATUS[trigger.status];
      var id = ' data-trigger-id="' + esc(trigger.id) + '"';
      var facts = !trigger.name ? ["You can't see this trigger's Channel"] : [
        capital(SENDERS[trigger.sender].label), eventLabel(trigger), "#" + (trigger.channel.name || "Channel"),
        trigger.lastRunAt ? "Last run " + host.date(trigger.lastRunAt) : "No runs yet"
      ];
      var needs = {
        secret: "It takes no events until its signing secret is saved. Open Set up.",
        connection: "It waits for a connection to work again. Reconnect it in Connections, or edit the trigger.",
        edit: "Its last edit wasn't finished. Open Edit, and save it again.",
        access: "The person it runs as lost access to its Channel or to this Agent. Once they have it back, they can open Edit and save it again."
      }[trigger.needs] || (trigger.name && trigger.status === "active" && trigger.connected === false && !trigger.lastRunAt
        ? "Nothing has come from " + SENDERS[trigger.sender].label + " yet." + (trigger.actions.replaceSecret ? " Open Set up if it isn't connected." : "") : "");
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

    function room(form) { return form.conditions.length + happening(form).conditions.length < MAX_CONDITIONS; }

    function conditionHtml(form, rule, at) {
      var data = function (name) { return ' data-action="trigger-condition-' + name + '" data-at="' + at + '"'; };
      var fields = happening(form).fields;
      var rank = "Rule " + (at + 1) + ": ";
      return '<div class="trigger-line"><span>' + (at ? "and" : "Only when") + "</span>" +
        (fields.length ? select("trigger-condition-field-" + at, fields.map(function (field) { return [field[1], field[0]]; }).concat([["", "another field"]]), rule.known ? rule.path : "", data("field") + ' aria-label="' + rank + 'what is compared"') : "") +
        (rule.known ? "" : text("trigger-condition-path-" + at, rule.path, exampleField(form), data("path") + ' aria-label="' + rank + 'field"')) +
        select("trigger-condition-op-" + at, Object.keys(OPS).map(function (op) { return [op, OPS[op]]; }), rule.op, data("op") + ' aria-label="' + rank + 'how it is compared"') +
        (rule.op === "exists" ? "" : text("trigger-condition-value-" + at, rule.value, "", data("value") + ' aria-label="' + rank + 'value"')) +
        button("trigger-condition-remove", "Remove", { style: "btn-ghost", attrs: ' data-at="' + at + '"', name: "rule " + (at + 1) }) + "</div>";
    }

    // The connections a person could let its runs use, and any it has that they could not choose now.
    function offeredTools(form) {
      return state.connections.concat(form.connections.filter(function (id) {
        return !state.connections.some(function (account) { return account.id === id; });
      }).map(function (id) { return { id: id, label: "A connection that isn't ready", personal: false }; }));
    }

    function toolsHtml(form) {
      return '<fieldset class="trigger-line"><legend class="sr-only">Connections it may use</legend><span aria-hidden="true">' + esc(capital(agentName())) + " may use</span>" + offeredTools(form).map(function (account) {
        return '<label class="trigger-connection"><input type="checkbox" id="trigger-connection-' + esc(account.id) + '" data-action="trigger-connection" value="' + esc(account.id) + '"' +
          (form.connections.indexOf(account.id) >= 0 ? " checked" : "") + off() + "><span>" + esc(account.label) + (account.personal ? " (yours)" : "") + "</span></label>";
      }).join("") + '<p class="hint">It acts as you. Events can carry text from strangers, so allow only what this needs.</p></fieldset>';
    }

    // Whether several can come about one thing, as far as anyone can tell.
    function shares(form) { return Boolean(happening(form).repeats) || !happening(form).groupBy; }

    // Events about one thing share a Slack thread, and those that wait together share a run, unless their owner says otherwise.
    function threadsHtml(form) {
      var event = happening(form);
      if (event.groupBy && (!form.groupBy || form.groupBy === event.groupBy)) {
        return '<div class="trigger-line"><label class="trigger-connection"><input type="checkbox" id="trigger-together" data-action="trigger-together"' + (form.groupBy ? " checked" : "") + off() +
          "><span>Handle what comes about the same " + (event.about || event.one) + " together, in one Slack thread</span></label></div>";
      }
      return '<div class="trigger-line"><label for="trigger-group">Handle together, in one Slack thread, when this field is the same</label>' + text("trigger-group", form.groupBy, exampleField(form)) + "</div>";
    }

    // ---- What came of trying it

    function whyIgnored(form, answer) {
      var event = happening(form);
      var asked = JSON.parse(form.asked).filter.conditions;
      var reasons = answer.type.wanted ? [] : [answer.type.name === "other" ? "its name can't be read" : event.id === "other" ? "it's called " + answer.type.name : "it's another kind of event"];
      asked.forEach(function (rule, at) {
        var made = answer.conditions[at];
        if (made.holds) return;
        var name = fieldName(form, rule.path);
        if (at < event.conditions.length) { if (answer.type.wanted) reasons.push("it's another kind of event"); }
        else if (made.missing) reasons.push("it doesn't have " + name);
        else if (rule.op === "exists") reasons.push(name + " is empty");
        else reasons.push(name + { is: " isn't ", is_not: " is ", contains: " doesn't contain " }[rule.op] + "\u201c" + rule.value + "\u201d");
      });
      return andList(reasons);
    }

    function answerHtml(form) {
      var trying = tried(form);
      if (!trying) return "";
      if (trying.error) return '<p class="field-error">' + esc(trying.error) + "</p>";
      var name = capital(agentName());
      if (trying.check.ping) return "<p>This is " + esc(SENDERS[form.sender].label) + "'s own test. It starts nothing.</p>";
      if (!trying.check.starts) return "<p>" + esc(name + " would ignore this one, because " + whyIgnored(form, trying.check) + ".") + "</p>";
      var preview = trying.preview;
      if (!preview) return "<p>" + esc(name) + " would take this one.</p>";
      if (preview.state === "running") return "<p>" + esc(name) + " is reading it\u2026</p>";
      if (preview.state === "failed") return '<p class="field-error">' + esc(preview.message) + "</p>";
      return postHtml(form, trying.check, preview);
    }

    function postHtml(form, check, preview) {
      var draw = root.ChickpeaSlackRender;
      var agent = host.agent();
      var parts = preview.parts.map(function (part) { return POST_PARTS[part] || part; });
      var posts = preview.state === "posts";
      var notes = [(posts ? "This is what #" + channelName(channelOf(form), form.channelName) + " would see. " : "") + "Nothing was posted."]
        .concat(parts.length ? ["It would come with " + andList(parts) + "."] : [])
        .concat(posts && check.grouped && shares(form) ? ["A later one about the same " + (happening(form).about || "thing") + " would go in its thread, and say only what is new."] : [])
        .concat(posts && check.grouped === false ? ["It has nothing in " + form.groupBy.trim() + ", so it would be handled on its own."] : [])
        .concat(preview.checked.length ? ["It would also make a change in " + andList(preview.checked) + ". Here that was only checked."] : [])
        .concat(preview.unchecked.length ? ["It would try a change in " + andList(preview.unchecked) + " that didn't pass its check here."] : [])
        .concat(preview.limited.length ? ["Trying it only reads, so it couldn't use all of " + andList(preview.limited) + ". The real one may differ."] : []);
      return (posts ? preview.posts.map(function (post) {
        return '<div class="sk-msg trigger-post">' + (agent.avatar ? '<img src="' + esc(agent.avatar) + '" alt="">' : '<span class="trigger-post-face" aria-hidden="true">' + host.icon("robot") + "</span>") +
          '<div class="sk-body"><p class="trigger-post-who"><b>' + esc(capital(agentName())) + "</b> <span>APP</span></p>" + (draw ? draw.markdown(post) : "<p>" + esc(post) + "</p>") + "</div></div>";
      }).join("") : "<p>" + esc(capital(agentName())) + " would stay quiet about this one.</p>") + '<p class="hint">' + notes.map(esc).join(" ") + "</p>";
    }

    // Without a preview, an example that nothing narrows down has nothing to tell.
    function tryHtml(form) {
      var sender = SENDERS[form.sender];
      var event = happening(form);
      var trying = tried(form);
      if (!form.own && event.id === "other") return '<div class="trigger-try"><div>' + button("trigger-own-open", "Try it on an event", { id: "trigger-own-open", small: false }) + "</div></div>";
      if (!form.own && !state.preview && !form.conditions.length) return "";
      return '<div class="trigger-try">' + (form.own ? (asksName(form) ? '<div class="field"><label class="field-label" for="trigger-own-name">What its ' + sender.nameHeader + " header says</label>" + text("trigger-own-name", form.own.name, event.sample.name) + "</div>" : "") +
          '<div class="field"><label class="field-label" for="trigger-own">Your event</label><textarea class="textarea mono" spellcheck="false" id="trigger-own" data-action="trigger-own" placeholder="Paste it here. ' + esc(sender.sent) + '"' + off() + ">" + esc(form.own.text) + "</textarea></div>" : "") +
        '<div class="trigger-example">' + button("trigger-try", trying && !trying.error ? "Try again" : !state.preview ? "Check " + (form.own ? "it" : "an example") : form.own ? "See the post" : "See an example post",
          { id: "trigger-try", small: false, attrs: ' aria-describedby="trigger-answer"', busy: "try", busyLabel: state.preview ? "Starting\u2026" : "Checking\u2026" }) +
        '<p class="hint">' + (form.own ? "" : "For " + esc(event.sample.title) + ". ") + (host.billed && state.preview ? "Counts like a chat: one task if " + esc(agentName()) + " uses its tools." : "") + "</p></div>" +
        '<div class="trigger-answer" id="trigger-answer" role="status">' + answerHtml(form) + "</div>" +
        (form.own ? "<div>" + button("trigger-own-close", event.id === "other" ? "Don't try it" : "Use the example", { style: "btn-ghost trigger-link" }) + "</div>" : "") + "</div>";
    }

    // ---- The pages of the dialog

    var STEPS = [["app", "App"], ["event", "Event"], ["task", "Task"], ["connect", "Connect"]];

    // The way through making one. Pages already seen can be gone back to, until the trigger is made.
    function stepsHtml(step) {
      var at = STEPS.findIndex(function (each) { return each[0] === step; });
      return '<ol class="trigger-path">' + STEPS.map(function (each, n) {
        var inside = "<i" + (n < at ? ' aria-hidden="true">\u2713' : ">" + (n + 1)) + "</i><span>" + each[1] + "</span>";
        return '<li class="' + (n === at ? "on" : n < at ? "done" : "") + '"' + (n === at ? ' aria-current="step"' : "") + ">" + (n < at && step !== "connect"
          ? '<button type="button" data-action="trigger-step" data-step="' + each[0] + '"' + off() + ">" + inside + "</button>" : "<div>" + inside + "</div>") + "</li>";
      }).join("") + "</ol>";
    }

    function questionHtml(words) { return '<h3 class="trigger-question" id="trigger-page" tabindex="-1">' + words + "</h3>"; }

    function errorHtml(words) { return words ? '<p class="field-error" role="alert">' + esc(words) + "</p>" : ""; }

    function footHtml(left, right, between) {
      return '<div class="modal-foot">' + left + '<span class="spacer hint">' + (between || "") + "</span>" + right + "</div>";
    }

    function appHtml(form) {
      return questionHtml("Which app?") + '<div class="trigger-apps">' + Object.keys(SENDERS).filter(function (key) { return key !== "standard_webhooks"; }).map(function (key) {
        return '<button type="button" data-action="trigger-app" data-app="' + key + '">' + host.logo(key) + "<span>" + SENDERS[key].label + "</span></button>";
      }).join("") + "</div>" + button("trigger-app", "Something else\u2026", { style: "btn-soft trigger-else", small: false, attrs: ' data-app="standard_webhooks"' }) + errorHtml(form.error);
    }

    function eventHtml(form) {
      var sender = SENDERS[form.sender];
      var known = sender.happens.filter(function (each) { return each.gives; });
      var naming = form.naming || !known.length;
      return questionHtml("What happens in " + esc(appName(form.sender)) + "?") +
        (known.length ? '<div class="trigger-happens">' + known.map(function (each) {
          return '<button type="button" data-action="trigger-happening" data-happening="' + each.id + '"' + (form.picked && form.event === each.id ? ' aria-current="true"' : "") + off() + "><span><b>" + capital(each.says) + "</b><small>" +
            esc(capital(agentName())) + " " + each.gives + "</small></span>" + host.icon("chevron-right") + "</button>";
        }).join("") + "</div>" : "") +
        (naming ? '<div class="field"><label class="field-label" for="trigger-types">Event names</label>' + text("trigger-types", form.names, sender.types, ' data-action="trigger-types" aria-describedby="trigger-types-note"') +
          '<p class="hint" id="trigger-types-note">Leave it empty to start on every event.' + (sender.nameHeader ? " " + sender.label + " doesn't sign event names, so where it matters, add a rule about something in the event." : "") + "</p></div>"
          : button("trigger-naming", "Something else\u2026", { style: "btn-soft trigger-else", small: false })) +
        errorHtml(form.error) +
        footHtml(button("trigger-back", "Back", { style: "btn-ghost", small: false }), naming ? button("trigger-named", "Next", { style: "btn-primary", small: false }) : "");
    }

    // What is set there keeps the options open, so nothing works unseen.
    function used(form) { return Boolean(form.conditions.length || form.connections.length || form.own) || form.groupBy !== happening(form).groupBy; }

    function moreHtml(form) {
      var event = happening(form);
      var open = form.more || used(form);
      return (used(form) ? "" : "<div>" + button("trigger-more", open ? "Fewer options" : "More options", { id: "trigger-more", style: "btn-ghost trigger-link", attrs: ' aria-expanded="' + open + '"' }) + "</div>") + (!open ? "" : '<div class="trigger-options">' +
        form.conditions.map(function (rule, at) { return conditionHtml(form, rule, at); }).join("") +
        (room(form) ? "<div>" + button("trigger-condition-add", form.conditions.length ? "Add another rule" : "Only some " + event.many, { id: "trigger-condition-add", style: "btn-soft trigger-add" }) + "</div>" : "") +
        (offeredTools(form).length ? toolsHtml(form) : "") +
        (shares(form) || form.regrouped || form.groupBy !== event.groupBy ? threadsHtml(form) : "") +
        (event.id !== "other" && !form.own ? "<div>" + button("trigger-own-open", "Try it on my own event", { id: "trigger-own-open", style: "btn-ghost trigger-link" }) + "</div>" : "") + "</div>");
    }

    function taskHtml(form) {
      var event = happening(form);
      var channels = host.channels();
      var channel = channelOf(form);
      return '<div class="trigger-when" id="trigger-page" tabindex="-1">' + host.logo(form.sender) + "<p>When " + (event.id === "other"
          ? "<b>" + esc(namesIn(form.types).join(", ")) + "</b> arrives from " : "<b>" + event.says + "</b> in ") + esc(appName(form.sender)) + "</p>" +
          (form.id ? button("trigger-back", "Change", { name: "what starts it" }) : "") + "</div>" +
        (form.id ? '<div class="field"><label class="field-label" for="trigger-name">Name</label>' + text("trigger-name", form.name, "") + "</div>" : "") +
        '<div class="field"><label class="field-label" for="trigger-task">What should ' + esc(agentName()) + ' do?</label><textarea class="textarea" id="trigger-task" data-action="trigger-task" placeholder="' + esc(event.task) + '"' + off() + ">" + esc(form.task) + "</textarea></div>" +
        (form.id ? '<p class="trigger-posts">It posts in <b>#' + esc(form.channelName || "Channel") + "</b>.</p>"
          : '<div class="field"><label class="field-label" for="trigger-channel">Where should ' + esc(agentName()) + " post?</label>" + (channels.length
            ? select("trigger-channel", (channel ? [] : [["", "Choose a Channel"]]).concat(channels.map(function (each) { return [each.id, "#" + each.name]; })), channel)
            : '<p class="hint">Add this Agent to a Channel first.</p>') + "</div>") +
        tryHtml(form) + moreHtml(form) + errorHtml(form.error) +
        (form.newer ? "<div>" + button("trigger-form-newer", "Discard my changes and show theirs") + "</div>" : "") +
        footHtml(form.id ? button("trigger-form-cancel", "Cancel", { style: "btn-ghost", small: false }) : button("trigger-back", "Back", { style: "btn-ghost", small: false }),
          button("trigger-form-save", form.id ? "Save" : "Next", { id: "trigger-form-save", style: "btn-primary", small: false, busy: "save", busyLabel: "Saving\u2026" }), host.billed ? "Each run that posts a result is one task." : "");
    }

    function copyRowHtml(id, label, value) {
      return '<div class="trigger-copy"><input class="input mono" readonly spellcheck="false" id="' + id + '" aria-label="' + label + '" value="' + esc(value) + '">' +
        '<button type="button" class="btn btn-soft" data-action="trigger-copy" data-copy="' + id + '">Copy<span class="sr-only"> ' + label.toLowerCase() + "</span></button></div>";
    }

    function secretHtml(setup) {
      var issued = SENDERS[setup.trigger.sender].issued;
      if (setup.secret) return copyRowHtml("trigger-issued", "Signing secret", setup.secret) + '<p class="hint">Copy it now. It isn\'t shown again.</p>';
      if (issued) {
        return '<p class="hint">' + (setup.trigger.needs === "secret" ? "This trigger has no secret yet." : "It was shown once. If you lost it, make a new one. The old one stops working at once.") + "</p><div>" +
          button("trigger-secret-save", "Make a new secret", { id: "trigger-secret-save", busy: "secret", busyLabel: "Making\u2026" }) + "</div>";
      }
      var saved = setup.trigger.needs !== "secret";
      return '<div class="trigger-copy"><input class="input mono" type="password" autocomplete="off" spellcheck="false" id="trigger-secret" aria-label="Signing secret" placeholder="' + (saved ? "" : "Paste it here") + '" data-action="trigger-secret" value="' + esc(setup.pasted) + '"' + off() + ">" +
        button("trigger-secret-save", saved ? "Replace" : "Save", { id: "trigger-secret-save", small: false, busy: "secret", busyLabel: "Saving\u2026" }) + "</div>" +
        (setup.saved ? '<p class="hint">Saved.</p>' : saved ? '<p class="hint">One is saved. A new one replaces it at once.</p>' : "");
    }

    // The page where the app keeps its webhooks, so that nobody has to look for it.
    function pageHtml(setup, step) {
      var sender = SENDERS[setup.trigger.sender];
      if (step[1] === "repository") {
        return '<div class="trigger-copy"><span class="trigger-repository"><span aria-hidden="true">github.com/</span>' + text("trigger-repository", setup.repository, "acme/shop", ' data-action="trigger-repository" aria-label="Your repository on GitHub, as owner and name"') + "</span>" +
          button("trigger-repository-open", "Open", { id: "trigger-repository-open", small: false }) + "</div>";
      }
      return sender.page ? '<div><a class="btn btn-soft btn-sm" href="' + sender.page + '" target="_blank" rel="noopener noreferrer">Open ' + sender.label + "</a></div>" : "";
    }

    function setupHtml(setup) {
      var trigger = setup.trigger;
      var sender = SENDERS[trigger.sender];
      var app = appName(trigger.sender);
      var event = happeningOf(trigger.sender, trigger.filter);
      var waits = trigger.needs === "secret";
      var rules = trigger.filter.conditions.length > event.conditions.length;
      var names = event.id === "other" ? trigger.filter.types.map(function (type) { return "<b>" + esc(type) + "</b>"; }).join(", ") : "";
      // That it is connected says nothing of whether it runs, or of what the Agent then makes of an event.
      var hello = trigger.connected ? capital(app) + " is connected" + (trigger.status === "paused" ? ", but this trigger is paused." : trigger.status !== "active" ? ", but this trigger needs attention. Its row says what to do."
          : ". From now on, " + agentName() + " starts when " + (event.id === "other" ? "one of your events comes" : event.says) + (rules ? " and your rules hold" : "") + ".")
        : setup.stopped ? "Nothing has come from " + app + " yet, and this page has stopped looking."
        : waits ? capital(app) + " can't get through until its secret is saved here."
        : "Waiting for " + app + "'s first message\u2026" + (trigger.sender === "github" ? "" : " It comes the first time something happens there.");
      return questionHtml("Connect " + esc(app)) + '<ol class="trigger-steps">' + sender.steps(event.tick, names, event.after).map(function (step, at) {
        return "<li><p>" + step[0] + "</p>" + (at ? "" : pageHtml(setup, step)) +
          (step[1] === "address" ? copyRowHtml("trigger-address", "Address", trigger.address) : step[1] === "secret" ? secretHtml(setup) : "") + "</li>";
      }).join("") + "</ol>" + errorHtml(setup.error) +
        '<p class="trigger-hello' + (trigger.connected ? " on" : waits || setup.stopped ? " off" : "") + '" role="status">' + esc(hello) + "</p>" +
        footHtml('<a class="hint-link" href="' + sender.docs + '" target="_blank" rel="noopener noreferrer">' + (trigger.sender === "standard_webhooks" ? "Standard Webhooks" : sender.label + " help") + "</a>",
          (setup.stopped && !trigger.connected ? button("trigger-watch", "Look again", { style: "btn-ghost", small: false }) : "") +
          button("trigger-setup-done", trigger.connected ? "Done" : "Finish later", { id: "trigger-setup-done", style: trigger.connected ? "btn-primary" : "btn-soft", small: false }));
    }

    // Making, editing and connecting are done in a dialog over the list. Empty while none is open.
    function dialog(agentId) {
      var form = state.form;
      var setup = state.setup;
      if (state.agentId !== agentId || !form && !setup) return "";
      var step = form ? form.step : "connect";
      var making = form ? !form.id : setup.made;
      return '<div class="modal-backdrop"><div class="modal-card trigger-dialog" role="dialog" aria-modal="true" aria-labelledby="trigger-dialog-title" tabindex="-1" data-role="trigger-dialog" data-step="' + step + '">' +
        '<div class="trigger-top"><h2 class="modal-title" id="trigger-dialog-title">' + (making ? "New trigger" : form ? "Edit trigger" : "Set up trigger") + '</h2><button type="button" class="trigger-close" data-action="' + (form ? "trigger-form-cancel" : "trigger-setup-done") +
        '" aria-label="Close"' + off() + ">" + host.icon("x-mark") + "</button></div>" + (making ? stepsHtml(step) : "") +
        '<div class="trigger-page">' + (setup ? setupHtml(setup) : step === "app" ? appHtml(form) : step === "event" ? eventHtml(form) : taskHtml(form)) + "</div></div></div>";
    }

    function html(agentId) {
      if (state.agentId !== agentId || (!state.loaded && !state.error)) return '<div class="empty"><p class="hint">Loading triggers&hellip;</p></div>';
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
      dialog: dialog,
      escape: escape,
      dirty: dirty,
      // Somebody tried to leave the Agent with a form that is not saved.
      keepEditing: function () { state.form.error = UNFINISHED; },
      click: click,
      input: input,
      count: function (agentId) { return state.agentId === agentId ? state.triggers.length : 0; },
      attention: function (agentId) { return state.agentId === agentId && Boolean(state.form || state.error); }
    };
  }

  root.ChickpeaTriggers = { attach: attach, SENDERS: SENDERS };
})(typeof window !== "undefined" ? window : globalThis);
