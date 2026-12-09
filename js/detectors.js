window.RaceSim = window.RaceSim || {};

(function (RS) {
  "use strict";

  const clone = value => JSON.parse(JSON.stringify(value));
  const setText = items => (items.length ? `{${items.join(", ")}}` : "∅");
  const vcText = (vc, threads) => `⟨${threads.map(t => vc[t]).join(", ")}⟩`;
  const epochText = e => (e.t === null ? "⊥" : `${e.c}@${e.t}`);

  function zeroVC(threads) {
    const vc = {};
    threads.forEach(t => { vc[t] = 0; });
    return vc;
  }

  function joinInto(target, other) {
    for (const t in other) target[t] = Math.max(target[t], other[t]);
  }

  function snapshot(state, note, rule, races) {
    return { state: clone(state), note, rule, races };
  }

  // ---------------------------------------------------------------- Eraser

  function runEraser(trace) {
    const state = { held: {}, vars: {} };
    trace.threads.forEach(t => { state.held[t] = []; });
    const lastAccess = {};
    RS.LOCATIONS.forEach(v => {
      state.vars[v] = { state: "Virgin", owner: null, C: null };
      lastAccess[v] = {};
    });
    const snapshots = [snapshot(state,
      "Every location starts Virgin. Eraser only tracks which locks each thread holds and, once a location v is shared, its candidate set C(v) of locks that protected every access so far.",
      null, [])];

    trace.steps.forEach((step, index) => {
      const t = step.thread, held = state.held[t];
      let note, rule = null;
      const races = [];

      if (step.op === "lock") {
        held.push(step.arg);
        note = `${t} acquires ${step.arg}. Locks held by ${t}: ${setText(held)}.`;
      } else if (step.op === "unlock") {
        held.splice(held.indexOf(step.arg), 1);
        note = `${t} releases ${step.arg}. Locks held by ${t}: ${setText(held)}.`;
      } else if (step.op === "fork" || step.op === "join") {
        note = `${t} ${step.op}s ${step.arg}. Eraser ignores fork and join: they change no lock set, so the ordering they create is invisible to it.`;
      } else if (step.op === "fence") {
        note = `${t} issues a ${step.order} fence. Eraser ignores fences: they change no lock set.`;
      } else {
        const v = step.arg, loc = state.vars[v], write = RS.isWrite(step), before = loc.state;
        switch (loc.state) {
          case "Virgin":
            loc.state = "Exclusive";
            loc.owner = t;
            note = `First access to ${v}: it becomes Exclusive to ${t}. Accesses by a single thread (e.g. initialization) need no lock, so nothing is checked.`;
            break;
          case "Exclusive":
            if (loc.owner === t) {
              note = `${v} is still Exclusive to ${t}: nothing is checked.`;
              break;
            }
            loc.state = write ? "Shared-Modified" : "Shared";
            loc.owner = null;
            loc.C = [...held];
            note = `${t} is a second thread accessing ${v}, so ${v} becomes ${loc.state}. C(${v}) starts as the locks ${t} holds: ${setText(loc.C)}.`;
            break;
          default:
            loc.C = loc.C.filter(m => held.includes(m));
            if (write) loc.state = "Shared-Modified";
            note = `C(${v}) := C(${v}) ∩ locks held by ${t} = ${setText(loc.C)}.`;
            if (before === "Shared" && write) note += ` The write moves ${v} to Shared-Modified.`;
        }
        note += plainNote(step);
        rule = `${loc.state} (${v})`;

        if (loc.state === "Shared-Modified" && loc.C.length === 0) {
          let prev = null;
          for (const u in lastAccess[v]) {
            if (u !== t && (prev === null || lastAccess[v][u].step > prev.step)) prev = { ...lastAccess[v][u], thread: u };
          }
          races.push({ kind: "lockset", location: v, prevStep: prev && prev.step, prevThread: prev && prev.thread, prevOp: prev && prev.op });
          note += ` C(${v}) is empty while ${v} is Shared-Modified: no single lock protects every access to ${v}, so Eraser reports a race.`;
        } else if (loc.state === "Shared" && loc.C.length === 0) {
          note += ` C(${v}) is empty, but ${v} has only been read since it became shared, so there is no warning.`;
        }
        lastAccess[v][t] = { step: index, op: step.op };
      }
      snapshots.push(snapshot(state, note, rule, races));
    });
    return { snapshots };
  }

  // ------------------------------------- clock rules shared by DJIT+ and FastTrack

  function initialClocks(trace) {
    const C = {}, L = {};
    trace.threads.forEach(t => { C[t] = zeroVC(trace.threads); C[t][t] = 1; });
    trace.mutexes.forEach(m => { L[m] = zeroVC(trace.threads); });
    return { C, L };
  }

  const ACTION = { read: "reads", write: "writes", load: "loads", store: "stores to", rmw: "does a read-modify-write on" };
  const accessText = step => `${ACTION[step.op]} ${step.arg}`;
  const plainNote = step => (RS.isAtomic(step)
    ? ` The algorithm has no notion of atomics, so this ${step.order} ${step.op} counts as a plain ${RS.isWrite(step) ? "write" : "read"}.`
    : "");

  function applySync(state, step, threads) {
    const t = step.thread, u = step.arg, C = state.C;
    const vc = v => vcText(v, threads);
    switch (step.op) {
      case "lock":
        joinInto(C[t], state.L[u]);
        return `${t} acquires ${u} and learns what the last releaser knew: C_${t} := C_${t} ⊔ L_${u} = ${vc(C[t])}.`;
      case "unlock":
        state.L[u] = { ...C[t] };
        C[t][t] += 1;
        return `${t} releases ${u}: L_${u} := C_${t} = ${vc(state.L[u])}. Then ${t} starts a new epoch: C_${t}[${t}] = ${C[t][t]}.`;
      case "fork":
        joinInto(C[u], C[t]);
        C[t][t] += 1;
        return `${t} forks ${u}: C_${u} := C_${u} ⊔ C_${t} = ${vc(C[u])}, so everything ${t} did so far happens before ${u}. Then C_${t}[${t}] = ${C[t][t]}.`;
      case "join":
        joinInto(C[t], C[u]);
        C[u][u] += 1;
        return `${t} joins ${u}: C_${t} := C_${t} ⊔ C_${u} = ${vc(C[t])}, so everything ${u} did happens before ${t}'s next steps.`;
      case "fence":
        return `${t} issues a ${step.order} fence. The algorithm has no notion of fences, so nothing changes.`;
    }
  }

  const INITIAL_CLOCKS_NOTE = "Each thread's clock starts with its own entry at 1 and all other entries at 0. Lock clocks start at zero.";

  // ----------------------------------------------------------------- DJIT+

  function runDjit(trace) {
    const threads = trace.threads;
    const vc = clock => vcText(clock, threads);
    const state = { ...initialClocks(trace), R: {}, W: {} };
    const origin = {};
    RS.LOCATIONS.forEach(v => {
      state.R[v] = zeroVC(threads);
      state.W[v] = zeroVC(threads);
      origin[v] = { R: {}, W: {} };
    });
    const snapshots = [snapshot(state,
      `${INITIAL_CLOCKS_NOTE} Each location v keeps a full vector clock of its reads (R_v) and of its writes (W_v), all zero.`,
      null, [])];

    trace.steps.forEach((step, index) => {
      if (!RS.isAccess(step)) {
        snapshots.push(snapshot(state, applySync(state, step, threads), step.op, []));
        return;
      }
      const t = step.thread, v = step.arg, Ct = state.C[t], write = RS.isWrite(step);
      const keys = write ? ["W", "R"] : ["W"];
      const races = [], failures = [];
      keys.forEach(key => threads.forEach(u => {
        const clock = state[key][v];
        if (clock[u] > Ct[u]) {
          const prevStep = origin[v][key][u], prevOp = trace.steps[prevStep].op;
          races.push({ kind: `${prevOp}-${step.op}`, location: v, prevStep, prevThread: u, prevOp });
          failures.push(`${key}_${v}[${u}] = ${clock[u]} > C_${t}[${u}] = ${Ct[u]}`);
        }
      }));

      const condition = keys.map(key => `${key}_${v} ${vc(state[key][v])} ⊑ C_${t}`).join(" and ");
      let note = `${t} ${accessText(step)} with C_${t} = ${vc(Ct)}.${plainNote(step)} Check ${condition}: `;
      note += races.length
        ? `fails (${failures.join("; ")}), so an earlier conflicting access is concurrent with this one.`
        : "holds, so every earlier conflicting access happens before this one.";
      const key = write ? "W" : "R";
      state[key][v][t] = Ct[t];
      origin[v][key][t] = index;
      note += ` Record ${key}_${v}[${t}] := ${Ct[t]}.`;
      snapshots.push(snapshot(state, note, write ? "write check" : "read check", races));
    });
    return { snapshots };
  }

  // ------------------------------------------------------------- FastTrack

  const BOTTOM = { c: 0, t: null };
  const epochLeq = (e, vc) => e.t === null || e.c <= vc[e.t];

  function epochCheck(name, e, Ct, t) {
    if (e.t === null) return { ok: true, text: `${name} = ⊥: there is no earlier access to compare with.` };
    if (epochLeq(e, Ct)) return { ok: true, text: `${name} = ${epochText(e)} ⪯ C_${t}, since ${e.c} ≤ C_${t}[${e.t}] = ${Ct[e.t]}.` };
    return { ok: false, text: `${name} = ${epochText(e)} is not ⪯ C_${t}, since ${e.c} > C_${t}[${e.t}] = ${Ct[e.t]}: race.` };
  }

  function runFastTrack(trace) {
    const threads = trace.threads;
    const vc = clock => vcText(clock, threads);
    const state = { ...initialClocks(trace), W: {}, R: {} };
    const wOrigin = {}, rOrigin = {}, rOrigins = {};
    RS.LOCATIONS.forEach(v => {
      state.W[v] = { ...BOTTOM };
      state.R[v] = { mode: "epoch", ...BOTTOM };
      rOrigins[v] = {};
    });
    const snapshots = [snapshot(state,
      `${INITIAL_CLOCKS_NOTE} Each location v stores only the epoch c@t of its last write (W_v), and of its last read (R_v) while reads are totally ordered. ⊥ means no access yet.`,
      null, [])];

    trace.steps.forEach((step, index) => {
      if (!RS.isAccess(step)) {
        snapshots.push(snapshot(state, applySync(state, step, threads), step.op, []));
        return;
      }
      const t = step.thread, v = step.arg, Ct = state.C[t];
      const E = { c: Ct[t], t }, Etext = epochText(E);
      const W = state.W[v], R = state.R[v], Wn = `W_${v}`, Rn = `R_${v}`;
      const races = [], parts = [`${t} ${accessText(step)} at epoch ${Etext} (C_${t} = ${vc(Ct)}).${plainNote(step)}`];
      const race = prevStep => {
        const prev = trace.steps[prevStep];
        races.push({ kind: `${prev.op}-${step.op}`, location: v, prevStep, prevThread: prev.thread, prevOp: prev.op });
      };
      let rule;

      if (!RS.isWrite(step)) {
        if (R.mode === "epoch" && R.t === t && R.c === E.c) {
          rule = "READ SAME EPOCH";
          parts.push(`${Rn} is already ${Etext}: nothing to check or update.`);
        } else if (R.mode === "vc" && R.vc[t] === E.c) {
          rule = "READ SHARED SAME EPOCH";
          parts.push(`${Rn}[${t}] is already ${E.c}: nothing to check or update.`);
        } else {
          const w = epochCheck(Wn, W, Ct, t);
          parts.push(w.text);
          if (!w.ok) race(wOrigin[v]);
          if (R.mode === "vc") {
            rule = "READ SHARED";
            R.vc[t] = E.c;
            rOrigins[v][t] = index;
            parts.push(`${Rn} is a vector clock of concurrent reads: ${Rn}[${t}] := ${E.c}, giving ${vc(R.vc)}.`);
          } else if (epochLeq(R, Ct)) {
            rule = "READ EXCLUSIVE";
            parts.push(R.t === null
              ? `No earlier read, so ${Rn} := ${Etext}.`
              : `The previous read ${epochText(R)} happens before this one, so ${Rn} stays an epoch: ${Rn} := ${Etext}.`);
            state.R[v] = { mode: "epoch", ...E };
            rOrigin[v] = index;
          } else {
            rule = "READ SHARE";
            const shared = zeroVC(threads);
            shared[R.t] = R.c;
            shared[t] = E.c;
            rOrigins[v] = { [R.t]: rOrigin[v], [t]: index };
            parts.push(`The previous read ${epochText(R)} is concurrent with this one, so ${Rn} switches to a vector clock holding both reads: ${vc(shared)}.`);
            state.R[v] = { mode: "vc", vc: shared };
          }
        }
      } else if (W.t === t && W.c === E.c) {
        rule = "WRITE SAME EPOCH";
        parts.push(`${Wn} is already ${Etext}: nothing to check or update.`);
      } else {
        const w = epochCheck(Wn, W, Ct, t);
        parts.push(w.text);
        if (!w.ok) race(wOrigin[v]);
        if (R.mode === "epoch") {
          rule = "WRITE EXCLUSIVE";
          const r = epochCheck(Rn, R, Ct, t);
          parts.push(r.text);
          if (!r.ok) race(rOrigin[v]);
        } else {
          rule = "WRITE SHARED";
          const late = threads.filter(u => R.vc[u] > Ct[u]);
          late.forEach(u => race(rOrigins[v][u]));
          parts.push(late.length
            ? `${Rn} ${vc(R.vc)} is not ⊑ C_${t} (${late.map(u => `${Rn}[${u}] = ${R.vc[u]} > ${Ct[u]}`).join("; ")}): race.`
            : `${Rn} ${vc(R.vc)} ⊑ C_${t}: all shared reads happen before this write.`);
          parts.push(`${Rn} goes back to an epoch, ⊥: later accesses only need to be compared with this write.`);
          state.R[v] = { mode: "epoch", ...BOTTOM };
          rOrigin[v] = null;
        }
        state.W[v] = { ...E };
        wOrigin[v] = index;
        parts.push(`${Wn} := ${Etext}.`);
      }
      snapshots.push(snapshot(state, parts.join(" "), rule, races));
    });
    return { snapshots };
  }

  RS.format = { set: setText, vc: vcText, epoch: epochText };
  RS.detectors = [
    {
      id: "eraser",
      name: "Eraser",
      run: runEraser,
      description: "Lockset algorithm (Savage et al., 1997). Eraser checks a locking discipline instead of the actual ordering: some lock must be held at every access to a shared location. It can catch races that this schedule happened to avoid, but it reports false alarms when threads are ordered by other means, such as fork and join.",
    },
    {
      id: "djit",
      name: "DJIT+",
      run: runDjit,
      description: "Happens-before detector (Pozniansky & Schuster, 2003) using vector clocks. Every thread, lock and location keeps one clock entry per thread. An access is a race if an earlier conflicting access does not happen before it. It gives no false alarms, but it only sees races that this interleaving exposes.",
    },
    {
      id: "fasttrack",
      name: "FastTrack",
      run: runFastTrack,
      description: "Happens-before detector (Flanagan & Freund, 2009), as precise as DJIT+. It stores the last write, and usually the last read, of a location as a single epoch c@t instead of a full vector clock. The read record becomes a vector clock only while reads are concurrent.",
    },
  ];
})(window.RaceSim);
