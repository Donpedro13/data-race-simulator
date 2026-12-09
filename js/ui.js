(function (RS) {
  "use strict";

  const MAX_THREADS = 6;
  const MUTEX_NAMES = ["m", "n", "p", "q", "r", "s"];
  const ERASER_STATES = ["Virgin", "Exclusive", "Shared", "Shared-Modified"];

  const $ = selector => document.querySelector(selector);

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    node.append(...children.filter(child => child !== null && child !== undefined));
    return node;
  }

  const app = {
    trace: null,
    errors: [],
    parseErrors: [],
    results: null,
    step: 0,
    tab: RS.detectors[0].id,
    timer: null,
    textTimer: null,
    code: null,
    copyTimer: null,
  };

  const stepText = step => `${step.thread} ${RS.stepLabel(step)}`;

  // ------------------------------------------------------------ trace state

  function markCustomTrace() {
    $("#preset").value = "";
    renderCustomDescription();
    clearShareLink();
  }

  function traceEdited() {
    markCustomTrace();
    traceChanged();
  }

  function traceChanged(fromText = false) {
    if (!fromText) {
      clearTimeout(app.textTimer);
      $("#text").value = RS.serialize(app.trace);
      app.parseErrors = [];
    }
    app.errors = RS.validate(app.trace);
    app.results = null;
    if (!app.errors.length) {
      app.results = {};
      RS.detectors.forEach(d => { app.results[d.id] = d.run(app.trace); });
      app.code = RS.generateC(app.trace);
    }
    app.step = Math.min(app.step, app.trace.steps.length);
    renderEditor();
    renderSimulation();
  }

  function loadPreset(index) {
    const preset = RS.presets[index];
    $("#preset").value = String(index);
    $("#preset-description").textContent = preset.description;
    $("#share-form").reset();
    clearShareLink();
    clearInterval(app.timer);
    app.timer = null;
    app.step = 0;
    app.trace = RS.parse(preset.text).trace;
    traceChanged();
  }

  function onTextInput() {
    markCustomTrace();
    clearTimeout(app.textTimer);
    app.textTimer = setTimeout(() => {
      const { trace, errors } = RS.parse($("#text").value);
      app.parseErrors = errors;
      if (errors.length) {
        renderErrors();
        return;
      }
      app.trace = trace;
      traceChanged(true);
    }, 300);
  }

  // ---------------------------------------------------------- shared traces

  function renderCustomDescription() {
    const name = $("#share-name").value.trim();
    const description = $("#share-description").value.trim();
    const summary = $("#preset-description");
    summary.replaceChildren();
    if (name) summary.append(el("strong", { textContent: name }));
    if (name && description) summary.append(el("br"));
    if (description) summary.append(description);
  }

  function loadSharedTrace(params) {
    const text = params.get("trace");
    const { trace, errors } = RS.parse(text);
    if (errors.length) loadPreset(0);
    $("#share").open = true;
    $("#share-name").value = params.get("name") || "";
    $("#share-description").value = params.get("description") || "";
    markCustomTrace();
    $("#text").value = text;
    app.parseErrors = errors;
    if (errors.length) {
      renderErrors();
    } else {
      app.trace = trace;
      traceChanged(true);
    }
  }

  function clearShareLink() {
    $("#share-result").hidden = true;
    $("#share-status").textContent = "";
  }

  async function shareTrace(event) {
    event.preventDefault();
    const url = new URL(window.location.href);
    url.searchParams.set("trace", $("#text").value);
    for (const key of ["name", "description"]) {
      const value = $(`#share-${key}`).value;
      if (value.trim()) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    const field = $("#share-url");
    const result = $("#share-result");
    const status = $("#share-status");
    field.value = url.href;
    result.hidden = false;
    status.textContent = "";
    const copied = await copyText(url.href);
    if (result.hidden || field.value !== url.href) return;
    status.textContent = copied ? "Share link copied." : "Copy the URL from the field above.";
    if (!copied) {
      field.focus();
      field.select();
    }
  }

  // --------------------------------------------------------- editor actions

  function sayMutex(message) {
    $("#mutex-message").textContent = message;
  }

  function addThread() {
    const used = new Set(app.trace.threads);
    let k = 1;
    while (used.has(`T${k}`)) k++;
    app.trace.threads.push(`T${k}`);
    traceEdited();
  }

  function removeThread(thread) {
    const involves = s => s.thread === thread || ((s.op === "fork" || s.op === "join") && s.arg === thread);
    const affected = app.trace.steps.filter(involves).length;
    if (affected && !confirm(`Remove ${thread} and the ${affected} step(s) that involve it?`)) return;
    app.trace.threads = app.trace.threads.filter(t => t !== thread);
    app.trace.steps = app.trace.steps.filter(s => !involves(s));
    traceEdited();
  }

  function addMutex() {
    const input = $("#mutex-name");
    const taken = name => app.trace.mutexes.includes(name) || app.trace.threads.includes(name);
    let name = input.value.trim();
    if (!name) {
      name = MUTEX_NAMES.find(n => !taken(n));
      for (let k = 2; !name; k++) if (!taken(`m${k}`)) name = `m${k}`;
    }
    const problem = RS.nameProblem(name);
    if (problem) return sayMutex(problem);
    if (taken(name)) return sayMutex(`${name} is already in use`);
    app.trace.mutexes.push(name);
    input.value = "";
    sayMutex("");
    traceEdited();
  }

  function removeMutex(mutex) {
    const users = [];
    app.trace.steps.forEach((s, i) => {
      if ((s.op === "lock" || s.op === "unlock") && s.arg === mutex) users.push(i + 1);
    });
    if (users.length) return sayMutex(`${mutex} is still used by step${users.length > 1 ? "s" : ""} ${users.join(", ")}`);
    app.trace.mutexes = app.trace.mutexes.filter(m => m !== mutex);
    sayMutex("");
    traceEdited();
  }

  function setCell(index, thread, value) {
    if (!value) return;
    app.trace.steps[index] = RS.stepFromLabel(thread, value).step;
    traceEdited();
  }

  function editSteps(change) {
    change(app.trace.steps);
    traceEdited();
  }

  const newStep = thread => ({ thread, op: "write", arg: RS.LOCATION });

  // ---------------------------------------------------------- editor views

  function renderEditor() {
    $("#add-thread").disabled = app.trace.threads.length >= MAX_THREADS;
    renderMutexes();
    renderGrid();
    renderErrors();
  }

  function renderMutexes() {
    $("#mutex-list").replaceChildren(...app.trace.mutexes.map(m => el("span", { className: "chip" }, m,
      el("button", { type: "button", className: "icon", title: `Remove mutex ${m}`, textContent: "×", onclick: () => removeMutex(m) }))));
    if (!app.trace.mutexes.length) $("#mutex-list").append(el("span", { className: "muted", textContent: "none" }));
  }

  function stepChoices(thread) {
    const { mutexes, threads } = app.trace;
    const label = (op, arg, order) => RS.stepLabel({ op, arg, order });
    const atomics = RS.LOCATIONS.flatMap(v => ["load", "store", "rmw"].flatMap(op => RS.OP_ORDERS[op].map(o => label(op, v, o))));
    return [
      ["Plain accesses", RS.LOCATIONS.flatMap(v => [`read ${v}`, `write ${v}`])],
      ["Atomic accesses", atomics],
      ["Fences", RS.OP_ORDERS.fence.map(o => label("fence", null, o))],
      ["Mutexes", mutexes.flatMap(m => [`lock ${m}`, `unlock ${m}`])],
      ["Threads", threads.filter(u => u !== thread).flatMap(u => [`fork ${u}`, `join ${u}`])],
    ].filter(([, choices]) => choices.length);
  }

  function renderGrid() {
    const { threads, steps } = app.trace;
    const errorAt = new Map(app.errors.map(e => [e.step, e.message]));

    const head = el("tr", {},
      el("th", { textContent: "#" }),
      ...threads.map(t => el("th", {}, t, threads.length > 1
        ? el("button", { type: "button", className: "icon", title: `Remove thread ${t}`, textContent: "×", onclick: () => removeThread(t) })
        : null)),
      el("th", {}));

    const rows = steps.map((step, i) => {
      const cells = threads.map(t => {
        const active = step.thread === t;
        const select = el("select", {
          title: active ? stepText(step) : `Give this step to ${t}`,
          onchange: e => setCell(i, t, e.target.value),
        });
        select.setAttribute("aria-label", `Step ${i + 1}, ${t}`);
        if (!active) select.append(el("option", { value: "", textContent: "" }));
        stepChoices(t).forEach(([group, choices]) => select.append(el("optgroup", { label: group },
          ...choices.map(choice => el("option", { value: choice, textContent: choice })))));
        select.value = active ? RS.stepLabel(step) : "";
        return el("td", { className: active ? "active" : "" }, select);
      });
      const actions = el("td", { className: "actions" },
        el("button", { type: "button", title: "Move up", textContent: "↑", disabled: i === 0,
          onclick: () => editSteps(s => s.splice(i - 1, 2, s[i], s[i - 1])) }),
        el("button", { type: "button", title: "Move down", textContent: "↓", disabled: i === steps.length - 1,
          onclick: () => editSteps(s => s.splice(i, 2, s[i + 1], s[i])) }),
        el("button", { type: "button", title: "Insert a step below", textContent: "+",
          onclick: () => editSteps(s => s.splice(i + 1, 0, newStep(step.thread))) }),
        el("button", { type: "button", title: "Delete step", textContent: "×",
          onclick: () => editSteps(s => s.splice(i, 1)) }));
      return el("tr", { className: errorAt.has(i) ? "error" : "", title: errorAt.get(i) || "" },
        el("td", { className: "num", textContent: i + 1 }), ...cells, actions);
    });

    if (!rows.length) {
      rows.push(el("tr", {}, el("td", { colSpan: threads.length + 2, className: "muted", textContent: "No steps yet." })));
    }
    $("#grid").replaceChildren(el("thead", {}, head), el("tbody", {}, ...rows));
  }

  function renderErrors() {
    const list = $("#errors");
    list.replaceChildren();
    app.parseErrors.forEach(e => list.append(el("li", { textContent: `Text line ${e.line}: ${e.message}` })));
    if (app.parseErrors.length) {
      list.append(el("li", { className: "note", textContent: "Until the text is fixed, the grid and the simulation show the last valid trace." }));
    }
    app.errors.forEach(e => list.append(el("li", {
      textContent: `Step ${e.step + 1} (${stepText(app.trace.steps[e.step])}): ${e.message}`,
    })));
    $("#text").classList.toggle("invalid", app.parseErrors.length > 0);
  }

  // -------------------------------------------------------------- playback

  function setStep(k) {
    app.step = Math.max(0, Math.min(k, app.trace.steps.length));
    renderSimulation();
  }

  function stop() {
    clearInterval(app.timer);
    app.timer = null;
    renderControls();
  }

  function togglePlay() {
    if (app.timer) return stop();
    if (app.step >= app.trace.steps.length) app.step = 0;
    app.timer = setInterval(() => {
      if (!app.results || app.step >= app.trace.steps.length) return stop();
      setStep(app.step + 1);
      if (app.step >= app.trace.steps.length) stop();
    }, Number($("#speed").value));
    renderSimulation();
  }

  // ------------------------------------------------------ simulation views

  const racyCount = result => result.snapshots.filter(s => s.races.length).length;

  function stepLink(index) {
    return el("button", {
      type: "button",
      className: "link",
      textContent: `step ${index + 1} (${stepText(app.trace.steps[index])})`,
      onclick: () => setStep(index + 1),
    });
  }

  function raceSummary(race) {
    if (race.kind === "lockset") {
      return el("span", {}, `no common lock protects ${race.location}`,
        race.prevStep === null ? null : el("span", {}, "; last access by another thread: ", stepLink(race.prevStep)));
    }
    return el("span", {}, `${race.kind} race on ${race.location} with `, stepLink(race.prevStep));
  }

  function renderTabs() {
    $("#tabs").replaceChildren(...RS.detectors.map(d => {
      const count = app.results ? racyCount(app.results[d.id]) : null;
      const tab = el("button", {
        type: "button",
        className: d.id === app.tab ? "tab selected" : "tab",
        onclick: () => { app.tab = d.id; renderSimulation(); },
      }, d.name, el("span", {
        className: count ? "badge racy" : "badge",
        textContent: count === null ? "–" : `${count} race${count === 1 ? "" : "s"}`,
        title: "Number of steps flagged as racy in the whole trace",
      }));
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(d.id === app.tab));
      return tab;
    }));
  }

  function renderControls() {
    const n = app.trace.steps.length, off = !app.results;
    const slider = $("#slider");
    slider.max = n;
    slider.value = app.step;
    slider.disabled = off;
    $("#first").disabled = $("#back").disabled = off || app.step === 0;
    $("#next").disabled = $("#last").disabled = off || app.step === n;
    $("#play").disabled = off || n === 0;
    $("#play").textContent = app.timer ? "Pause" : "Play";
    $("#position").textContent = `Step ${app.step} / ${n}`;
  }

  function renderSimulation() {
    renderTabs();
    renderControls();
    $("#algo-description").textContent = RS.detectors.find(d => d.id === app.tab).description;
    if (!app.results) {
      $("#sim-message").textContent = "The trace has errors (listed above). Fix them to run the detectors.";
      $("#sim-body").hidden = true;
      return;
    }
    $("#sim-message").textContent = "";
    $("#sim-body").hidden = false;

    const result = app.results[app.tab];
    const snap = result.snapshots[app.step];
    const prev = app.step > 0 ? result.snapshots[app.step - 1].state : null;
    renderTimeline(result, snap);
    renderCode(result, snap);
    renderExplanation(snap);
    $("#state").replaceChildren(...STATE_VIEWS[app.tab](snap.state, prev));
    renderRaceLog(result);
  }

  function renderTimeline(result, snap) {
    const { threads, steps } = app.trace;
    const conflicts = new Set(snap.races.map(r => r.prevStep));
    const head = el("tr", {}, el("th", { textContent: "#" }), ...threads.map(t => el("th", { textContent: t })));
    const start = el("tr", { className: app.step === 0 ? "current" : "", onclick: () => setStep(0) },
      el("td", { className: "num", textContent: "0" }),
      el("td", { className: "start", colSpan: threads.length, textContent: "initial state" }));
    const rows = steps.map((step, i) => {
      const k = i + 1, classes = [];
      if (k === app.step) classes.push("current");
      if (k > app.step) classes.push("future");
      if (k <= app.step && result.snapshots[k].races.length) classes.push("racy");
      if (conflicts.has(i)) classes.push("conflict");
      return el("tr", { className: classes.join(" "), onclick: () => setStep(k) },
        el("td", { className: "num", textContent: k }),
        ...threads.map(t => el("td", { textContent: step.thread === t ? RS.stepLabel(step) : "" })));
    });
    $("#timeline").replaceChildren(el("thead", {}, head), el("tbody", {}, start, ...rows));
  }

  function renderExplanation(snap) {
    const step = app.step > 0 ? app.trace.steps[app.step - 1] : null;
    const box = $("#explanation");
    box.className = snap.races.length ? "explanation racy" : "explanation";
    box.replaceChildren(
      el("h3", {}, step ? `Step ${app.step}: ${stepText(step)}` : "Initial state",
        snap.rule ? el("span", { className: "rule", textContent: snap.rule }) : null),
      el("p", { textContent: snap.note }),
      ...snap.races.map(race => el("p", { className: "race-line" }, "Race: ", raceSummary(race))));
  }

  function renderRaceLog(result) {
    const items = [];
    result.snapshots.forEach((snap, k) => {
      if (k === 0 || k > app.step || !snap.races.length) return;
      const parts = [];
      snap.races.forEach((race, j) => parts.push(j ? "; " : "", raceSummary(race)));
      items.push(el("li", {}, stepLink(k - 1), ": ", ...parts));
    });
    if (!items.length) {
      const text = app.step < app.trace.steps.length ? "No races reported up to this step." : "No races reported.";
      items.push(el("li", { className: "none", textContent: text }));
    }
    $("#race-log").replaceChildren(...items);
  }

  // ------------------------------------------------------------ code view

  const TOKEN = /(#include\s*<[^>]*>)|\b(void|int|return|volatile|if|_Alignas)\b|\b(NULL|stderr|__ATOMIC_\w+)\b|\b(pthread_\w+|PTHREAD_\w+|__atomic_\w+|fprintf)\b|\b(\d+)\b/g;
  const TOKEN_CLASSES = [null, "tok-pre", "tok-kw", "tok-const", "tok-fn", "tok-num"];

  function highlight(text) {
    const comment = text.indexOf("//");
    const code = comment < 0 ? text : text.slice(0, comment);
    const nodes = [];
    let last = 0;
    for (const match of code.matchAll(TOKEN)) {
      nodes.push(code.slice(last, match.index));
      const group = match.findIndex((g, i) => i > 0 && g !== undefined);
      nodes.push(el("span", { className: TOKEN_CLASSES[group], textContent: match[0] }));
      last = match.index + match[0].length;
    }
    nodes.push(code.slice(last));
    if (comment >= 0) nodes.push(el("span", { className: "tok-com", textContent: text.slice(comment) }));
    return nodes;
  }

  function renderCode(result, snap) {
    const conflicts = new Set(snap.races.map(r => r.prevStep));
    let current = null;
    const lines = app.code.lines.map((line, n) => {
      const classes = ["line"];
      const k = line.step === null ? null : line.step + 1;
      if (k !== null) {
        classes.push("step");
        if (k === app.step) classes.push("current");
        if (k <= app.step && result.snapshots[k].races.length) classes.push("racy");
        if (conflicts.has(line.step)) classes.push("conflict");
      }
      const node = el("span", { className: classes.join(" ") },
        el("span", { className: "gutter", textContent: n + 1 }), ...highlight(line.text));
      if (k !== null) {
        node.title = `Go to step ${k}`;
        node.onclick = () => setStep(k);
      }
      if (k === app.step) current = node;
      return node;
    });
    const box = $("#code");
    box.replaceChildren(el("code", {}, ...lines));
    // Scroll only the code box, never the page.
    if (current) {
      const top = current.offsetTop, bottom = top + current.offsetHeight;
      if (top < box.scrollTop || bottom > box.scrollTop + box.clientHeight) {
        box.scrollTop = top - box.clientHeight / 2;
      }
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = el("textarea", { value: text });
      document.body.append(area);
      area.select();
      try {
        return document.execCommand("copy");
      } catch {
        return false;
      } finally {
        area.remove();
      }
    }
  }

  async function copyCode() {
    const ok = await copyText(app.code ? app.code.text : "");
    const button = $("#copy-code");
    button.textContent = ok ? "Copied" : "Copy failed";
    clearTimeout(app.copyTimer);
    app.copyTimer = setTimeout(() => { button.textContent = "Copy"; }, 1500);
  }

  // ----------------------------------------------------------- state views

  const sub = (base, index) => el("span", {}, base, el("sub", { textContent: index }));

  // Cells whose text differs from the previous step's are highlighted.
  function table(caption, head, rows, prevRows) {
    return el("table", { className: "state" },
      el("caption", { textContent: caption }),
      el("thead", {}, el("tr", {}, ...head.map(h => el("th", {}, h)))),
      el("tbody", {}, ...rows.map((row, r) => el("tr", {},
        el("th", {}, row[0]),
        ...row.slice(1).map((value, c) => el("td", {
          className: prevRows && prevRows[r] && prevRows[r][c + 1] !== value ? "changed" : "",
          textContent: value,
        }))))));
  }

  function eraserMachine(state, v) {
    const loc = state.vars[v];
    const racy = loc.state === "Shared-Modified" && loc.C.length === 0;
    const parts = [el("span", { className: "muted", textContent: `State of ${v}:` })];
    ERASER_STATES.forEach((name, i) => {
      if (i) parts.push(el("span", { className: "machine-arrow", textContent: "→" }));
      const current = name === loc.state;
      parts.push(el("span", { className: `machine-state${current ? " current" : ""}${current && racy ? " racy" : ""}`, textContent: name }));
    });
    return el("div", { className: "machine" }, ...parts);
  }

  function clockTables(state, prev) {
    const { threads, mutexes } = app.trace;
    const vcRow = (label, vc) => [label, ...threads.map(t => String(vc[t]))];
    const threadRows = s => threads.map(t => vcRow(sub("C", t), s.C[t]));
    const lockRows = s => mutexes.map(m => vcRow(sub("L", m), s.L[m]));
    const tables = [table("Thread clocks", ["", ...threads], threadRows(state), prev && threadRows(prev))];
    if (mutexes.length) tables.push(table("Lock clocks", ["", ...threads], lockRows(state), prev && lockRows(prev)));
    return { tables, vcRow };
  }

  const STATE_VIEWS = {
    eraser(state, prev) {
      const threads = app.trace.threads, locations = RS.locationsOf(app.trace);
      const heldRows = s => threads.map(t => [t, RS.format.set(s.held[t])]);
      const locRows = s => locations.map(v => {
        const loc = s.vars[v];
        return [v, loc.state, loc.owner || "–", loc.C ? RS.format.set(loc.C) : "–"];
      });
      return [
        ...locations.map(v => eraserMachine(state, v)),
        table("Locks held", ["Thread", "Locks held"], heldRows(state), prev && heldRows(prev)),
        table("Locations", ["", "State", "Owner", "C(v)"], locRows(state), prev && locRows(prev)),
      ];
    },
    djit(state, prev) {
      const { tables, vcRow } = clockTables(state, prev);
      const locations = RS.locationsOf(app.trace);
      const locRows = s => locations.flatMap(v => [vcRow(sub("R", v), s.R[v]), vcRow(sub("W", v), s.W[v])]);
      return [...tables, table("Locations", ["", ...app.trace.threads], locRows(state), prev && locRows(prev))];
    },
    fasttrack(state, prev) {
      const { tables } = clockTables(state, prev);
      const locations = RS.locationsOf(app.trace);
      const read = r => (r.mode === "vc" ? RS.format.vc(r.vc, app.trace.threads) : RS.format.epoch(r));
      const locRows = s => locations.flatMap(v => [
        [sub("W", v), RS.format.epoch(s.W[v]), "epoch"],
        [sub("R", v), read(s.R[v]), s.R[v].mode === "vc" ? "vector clock (shared reads)" : "epoch"],
      ]);
      return [...tables, table("Locations", ["", "Value", "Kind"], locRows(state), prev && locRows(prev))];
    },
    tsan(state, prev) {
      const T = RS.tsan;
      const sids = state.slots.map(s => s.sid);
      const clockText = clock => (clock ? `⟨${sids.map(s => clock[s]).join(", ")}⟩` : "–");
      const queueText = q => (q.length > 8 ? `${q.slice(0, 8).join(", ")}, … (${q.length})` : q.join(", ") || "empty");
      const contextRows = s => [
        ["Global epoch", String(s.globalEpoch)],
        ["Slot queue", queueText(s.queue)],
      ];
      const slotRows = s => s.slots.map(slot => [String(slot.sid), slot.owner || "–", String(slot.epoch),
        slot.exhausted ? "exhausted" : "", slot.journal.join(", ")]);
      const threadRows = s => s.threads.map(t => [t.name, String(t.tid), t.sid === null ? "–" : String(t.sid), String(t.epoch),
        t.status === "running" && !t.owns ? "running, no slot" : t.status, String(t.tracePos), ...sids.map(sid => String(t.clock[sid]))]);
      const cellRows = g => g.cells.map((cell, i) => [`cell ${i}`, T.hex(cell.raw), T.cellText(cell.raw, g.name),
        cell.origin === null ? "–" : `step ${cell.origin + 1}`]);
      const syncRows = s => s.sync.map(x => [x.label, clockText(x.clock), x.label.startsWith("M_") ? clockText(x.readClock) : ""]);
      const granuleCaption = name => (name.startsWith("&") ? `Shadow of mutex ${name.slice(1)}` : `Shadow of granule ${name.split(" ").join(" | ")}`);

      return [
        tsanSettings(),
        table("Context", ["", ""], contextRows(state), prev && contextRows(prev)),
        table("Slots", ["sid", "Owner", "Epoch", "", "Journal"], slotRows(state), prev && slotRows(prev)),
        table("Threads (vector clocks are indexed by slot)", ["", "tid", "sid", "Epoch", "Status", "Trace pos", ...sids.map(s => `C[${s}]`)],
          threadRows(state), prev && threadRows(prev)),
        ...state.granules.map((g, i) => table(granuleCaption(g.name), ["", "Raw", "Shadow value", "From"],
          cellRows(g), prev && prev.granules[i] && cellRows(prev.granules[i]))),
        ...(state.sync.length ? [table(`Sync objects (${sids.map(s => `sid ${s}`).join(", ")})`, ["", "Clock", "Read clock"],
          syncRows(state), prev && syncRows(prev))] : []),
      ];
    },
  };

  function tsanSettings() {
    const input = (key, label) => {
      const [field, min, max] = RS.TSAN_SETTINGS[key];
      const box = el("input", { type: "number", min, max, value: app.trace.tsan[field] });
      box.addEventListener("change", () => {
        const value = Number(box.value);
        if (!Number.isInteger(value) || value < min || value > max) {
          box.value = app.trace.tsan[field];
          return;
        }
        app.trace.tsan[field] = value;
        traceEdited();
      });
      return el("label", {}, `${label} `, box);
    };
    return el("div", { className: "tsan-settings" },
      input("slots", "Thread slots"), input("epoch_bits", "Epoch bits"),
      el("span", { className: "muted", textContent: `Real TSan: ${RS.TSAN_DEFAULTS.slots} slots, ${RS.TSAN_DEFAULTS.epochBits} epoch bits.` }));
  }

  // ------------------------------------------------------------------ init

  function init() {
    const presetSelect = $("#preset");
    RS.presets.forEach((p, i) => presetSelect.append(el("option", { value: String(i), textContent: p.name })));
    presetSelect.addEventListener("change", () => loadPreset(Number(presetSelect.value)));

    $("#share-form").addEventListener("submit", shareTrace);
    $("#share-form").addEventListener("input", () => {
      if (presetSelect.value === "") renderCustomDescription();
      clearShareLink();
    });
    $("#text").addEventListener("input", onTextInput);
    $("#add-thread").addEventListener("click", addThread);
    $("#add-mutex").addEventListener("click", addMutex);
    $("#mutex-name").addEventListener("keydown", e => { if (e.key === "Enter") addMutex(); });
    $("#add-step").addEventListener("click", () => editSteps(s => {
      s.push(newStep(s.length ? s[s.length - 1].thread : app.trace.threads[0]));
    }));

    $("#first").addEventListener("click", () => setStep(0));
    $("#back").addEventListener("click", () => setStep(app.step - 1));
    $("#next").addEventListener("click", () => setStep(app.step + 1));
    $("#last").addEventListener("click", () => setStep(app.trace.steps.length));
    $("#slider").addEventListener("input", e => setStep(Number(e.target.value)));
    $("#play").addEventListener("click", togglePlay);
    $("#copy-code").addEventListener("click", copyCode);
    $("#speed").addEventListener("change", () => {
      if (app.timer) { stop(); togglePlay(); }
    });

    const params = new URLSearchParams(window.location.search);
    if (params.has("trace")) loadSharedTrace(params);
    else loadPreset(0);
  }

  init();
})(window.RaceSim);
