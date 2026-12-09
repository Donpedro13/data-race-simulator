window.RaceSim = window.RaceSim || {};

(function (RS) {
  "use strict";

  const LOCATION = "x1";
  const LOCATIONS = ["x1", "x2", "y"];
  const OPS = ["read", "write", "load", "store", "rmw", "fence", "lock", "unlock", "fork", "join"];
  const ORDERS = ["relaxed", "acquire", "release", "acq_rel", "seq_cst"];
  const DEFAULT_ORDER = "seq_cst";
  const OP_ORDERS = {
    load: ["relaxed", "acquire", "seq_cst"],
    store: ["relaxed", "release", "seq_cst"],
    rmw: ORDERS,
    fence: ["acquire", "release", "acq_rel", "seq_cst"],
  };
  const NAME = /^[A-Za-z_]\w*$/;
  const TSAN_DEFAULTS = { slots: 256, epochBits: 14 };
  // Text key: [field, min, max]. The defaults are the real kThreadSlotCount and kEpochBits.
  const TSAN_SETTINGS = { slots: ["slots", 1, 256], epoch_bits: ["epochBits", 2, 14] };
  const RESERVED = new Set([
    ..."auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false".split(" "),
    ...LOCATIONS, "seen", "arg", "main", "NULL",
  ]);

  const isName = text => NAME.test(text);
  const listText = items => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items.join(""));

  // Mutex names appear verbatim in the generated C; thread names only behind run_/tid_ prefixes.
  function nameProblem(name) {
    if (!isName(name)) return `"${name}" is not a valid name`;
    if (RESERVED.has(name) || /^(pthread_|PTHREAD_|run_|tid_)/.test(name)) return `"${name}" is reserved in the generated C code`;
    return null;
  }

  const isAtomic = step => step.op === "load" || step.op === "store" || step.op === "rmw";
  const isAccess = step => step.op === "read" || step.op === "write" || isAtomic(step);
  const isWrite = step => step.op === "write" || step.op === "store" || step.op === "rmw";
  const usesAtomics = trace => trace.steps.some(s => isAtomic(s) || s.op === "fence");

  function stepLabel(step) {
    if (step.op === "fence") return `fence ${step.order}`;
    const label = `${step.op} ${step.arg}`;
    return step.order && step.order !== DEFAULT_ORDER ? `${label} ${step.order}` : label;
  }

  function locationsOf(trace) {
    const used = LOCATIONS.filter(v => trace.steps.some(s => isAccess(s) && s.arg === v));
    return used.length ? used : [LOCATION];
  }

  function addUnique(list, item) {
    if (!list.includes(item)) list.push(item);
  }

  // Parses "OPERATION [ARGUMENT] [ORDER]"; the text parser and the grid both use it.
  function stepFromLabel(thread, label) {
    const [opText, ...args] = label.trim().split(/\s+/);
    const op = opText.toLowerCase();
    const error = message => ({ error: message });
    const noLocation = error(`only the locations ${listText(LOCATIONS)} are supported`);
    if (!OPS.includes(op)) return error(`unknown operation "${opText}" (use ${OPS.join(", ")})`);

    if (op in OP_ORDERS) {
      let arg = null, order;
      if (op === "fence") {
        if (args.length > 1) return error("fence takes only a memory order");
        order = args[0] || DEFAULT_ORDER;
      } else {
        if (args.length === 1 && ORDERS.includes(args[0])) args.unshift(LOCATION);
        [arg = LOCATION, order = DEFAULT_ORDER] = args;
        if (!LOCATIONS.includes(arg)) return noLocation;
      }
      if (!ORDERS.includes(order)) return error(`unknown memory order "${order}" (use ${ORDERS.join(", ")})`);
      if (!OP_ORDERS[op].includes(order)) return error(`${op} cannot be ${order} (use ${OP_ORDERS[op].join(", ")})`);
      return { step: { thread, op, arg, order } };
    }

    const plain = op === "read" || op === "write";
    if (args.length > 1) {
      return error(plain ? `${op} is a plain access and takes no memory order (use load, store or rmw for atomics)` : `${op} takes one argument`);
    }
    const [arg] = args;
    if (plain) {
      if (arg && !LOCATIONS.includes(arg)) return noLocation;
      return { step: { thread, op, arg: arg || LOCATION } };
    }
    if (!arg) return error(`${op} needs a ${op === "lock" || op === "unlock" ? "mutex" : "thread"} name`);
    if ((op === "lock" || op === "unlock") && nameProblem(arg)) return error(nameProblem(arg));
    return { step: { thread, op, arg } };
  }

  function parse(text) {
    const trace = { threads: [], mutexes: [], steps: [], tsan: { ...TSAN_DEFAULTS } };
    const errors = [];
    text.split("\n").forEach((raw, index) => {
      const line = index + 1;
      const code = raw.replace(/#.*/, "").trim();
      if (!code) return;
      const fail = message => errors.push({ line, message });

      const tsan = code.match(/^tsan\s*:(.*=.*)$/i);
      if (tsan) {
        for (const pair of tsan[1].replace(/\s*=\s*/g, "=").split(/[\s,]+/).filter(Boolean)) {
          const [key, value] = pair.split("=");
          if (!Object.hasOwn(TSAN_SETTINGS, key)) return fail(`unknown TSan setting "${key}" (use ${Object.keys(TSAN_SETTINGS).join(", ")})`);
          const [field, min, max] = TSAN_SETTINGS[key];
          const number = Number(value);
          if (!Number.isInteger(number) || number < min || number > max) return fail(`${key} must be a whole number from ${min} to ${max}`);
          trace.tsan[field] = number;
        }
        return;
      }

      const declaration = code.match(/^(threads|mutexes)\s*:(.*)$/i);
      if (declaration) {
        const names = declaration[2].split(/[\s,]+/).filter(Boolean);
        const isThreads = declaration[1].toLowerCase() === "threads";
        const check = isThreads ? n => (isName(n) ? null : `"${n}" is not a valid name`) : nameProblem;
        const problem = names.map(check).find(Boolean);
        if (problem) return fail(problem);
        const list = isThreads ? trace.threads : trace.mutexes;
        names.forEach(name => addUnique(list, name));
        return;
      }

      const match = code.match(/^([A-Za-z_]\w*)\s*:\s*([A-Za-z]+(?:\s+[A-Za-z_]\w*){0,2})$/);
      if (!match) return fail('expected "THREAD: OPERATION [ARGUMENT] [ORDER]", e.g. "T1: lock m" or "T1: store x release"');
      const { step, error } = stepFromLabel(match[1], match[2]);
      if (error) return fail(error);

      addUnique(trace.threads, step.thread);
      if (step.op === "fork" || step.op === "join") addUnique(trace.threads, step.arg);
      if (step.op === "lock" || step.op === "unlock") addUnique(trace.mutexes, step.arg);
      trace.steps.push(step);
    });
    if (!trace.threads.length) trace.threads.push("T1");
    return { trace, errors };
  }

  function serialize(trace) {
    const lines = [`threads: ${trace.threads.join(" ")}`];
    if (trace.mutexes.length) lines.push(`mutexes: ${trace.mutexes.join(" ")}`);
    const tsan = Object.entries(TSAN_SETTINGS)
      .filter(([, [field]]) => trace.tsan[field] !== TSAN_DEFAULTS[field])
      .map(([key, [field]]) => `${key}=${trace.tsan[field]}`);
    if (tsan.length) lines.push(`tsan: ${tsan.join(" ")}`);
    lines.push("");
    trace.steps.forEach(step => lines.push(`${step.thread}: ${stepLabel(step)}`));
    return lines.join("\n") + "\n";
  }

  // Rejects traces that no real execution could produce.
  function validate(trace) {
    const errors = [];
    const forked = new Set(trace.steps.filter(s => s.op === "fork" && s.arg !== s.thread).map(s => s.arg));
    const status = {};
    trace.threads.forEach(t => { status[t] = forked.has(t) ? "pending" : "running"; });
    const holder = {};

    trace.steps.forEach((step, index) => {
      const fail = message => errors.push({ step: index, message });
      const t = step.thread, arg = step.arg;
      if (!(t in status)) return fail(`unknown thread ${t}`);
      if (status[t] === "pending") return fail(`${t} runs before it is forked`);
      if (status[t] === "joined") return fail(`${t} runs after it was joined`);

      switch (step.op) {
        case "lock":
          if (!trace.mutexes.includes(arg)) return fail(`unknown mutex ${arg}`);
          if (holder[arg] === t) return fail(`${t} already holds ${arg} (mutexes are not reentrant)`);
          if (holder[arg]) return fail(`${arg} is held by ${holder[arg]}, so ${t} cannot lock it here`);
          holder[arg] = t;
          break;
        case "unlock":
          if (holder[arg] !== t) return fail(`${t} unlocks ${arg} without holding it`);
          delete holder[arg];
          break;
        case "fork":
          if (arg === t) return fail(`${t} cannot fork itself`);
          if (!(arg in status)) return fail(`unknown thread ${arg}`);
          if (status[arg] !== "pending") return fail(`${arg} was already forked`);
          status[arg] = "running";
          break;
        case "join":
          if (arg === t) return fail(`${t} cannot join itself`);
          if (!(arg in status)) return fail(`unknown thread ${arg}`);
          if (status[arg] === "pending") return fail(`${arg} is joined before it is forked`);
          if (status[arg] === "joined") return fail(`${arg} was already joined`);
          status[arg] = "joined";
          break;
      }
    });
    return errors;
  }

  // Order in which the generated C creates threads: roots from main(), then forked threads by their parent.
  // A root joined by another root is created first, so its handle is set before the join reads it.
  function creationOrder(trace) {
    const forked = new Set(trace.steps.filter(s => s.op === "fork").map(s => s.arg));
    const roots = trace.threads.filter(t => !forked.has(t));
    const order = [], visited = new Set();
    const visit = t => {
      if (visited.has(t)) return;
      visited.add(t);
      trace.steps.forEach(s => {
        if (s.thread === t && s.op === "join" && roots.includes(s.arg)) visit(s.arg);
      });
      order.push(t);
    };
    roots.forEach(visit);
    for (let i = 0; i < order.length; i++) {
      trace.steps.forEach(s => {
        if (s.thread === order[i] && s.op === "fork" && !order.includes(s.arg)) order.push(s.arg);
      });
    }
    return order;
  }

  const presets = [
    {
      name: "Mutex-protected writes (default)",
      description: "Two threads write x1, each while holding mutex m. The unlock/lock pair orders the writes and m protects every access, so no detector reports a race.",
      text: `threads: T1 T2
mutexes: m
T1: lock m
T1: write x1
T1: unlock m
T2: lock m
T2: write x1
T2: unlock m
`,
    },
    {
      name: "Unprotected writes",
      description: "Two threads write x1 with no synchronization at all. All four detectors report a write-write race.",
      text: `threads: T1 T2
T1: write x1
T2: write x1
`,
    },
    {
      name: "Different locks",
      description: "T1 protects x1 with m while T2 uses n, so the locks do not order the accesses. DJIT+ and FastTrack flag the second and third writes. Eraser does not check the first owner's locks while x1 is Exclusive, so it only notices on the third write. TSan reports only the second write: the report replaces the granule's shadow cells with a kRodata marker, which forgets the earlier writes.",
      text: `threads: T1 T2
mutexes: m n
T1: lock m
T1: write x1
T1: unlock m
T2: lock n
T2: write x1
T2: unlock n
T1: lock m
T1: write x1
T1: unlock m
`,
    },
    {
      name: "Ordered by fork/join",
      description: "T1 hands x1 to T2 by forking it and takes it back by joining it. Every access is ordered, so DJIT+, FastTrack and TSan stay silent, but Eraser ignores fork/join and reports false alarms.",
      text: `threads: T1 T2
T1: write x1
T1: fork T2
T2: write x1
T1: join T2
T1: read x1
`,
    },
    {
      name: "Lucky schedule",
      description: "T1 writes x1 and then happens to use m before T2 does, so in this schedule the writes are ordered by the unlock/lock pair. DJIT+, FastTrack and TSan see no race. Eraser reports one because x1 is never protected by a lock, and another schedule could let the two writes run at the same time.",
      text: `threads: T1 T2
mutexes: m
T1: write x1
T1: lock m
T1: unlock m
T2: lock m
T2: unlock m
T2: write x1
`,
    },
    {
      name: "Shared reads",
      description: "T2 and T3 read x1 concurrently, so FastTrack's read record switches from an epoch to a vector clock (READ SHARE), and TSan keeps both reads in separate shadow cells. T1 joins only T2, so its final write races with T3's read.",
      text: `threads: T1 T2 T3
T1: write x1
T1: fork T2
T1: fork T3
T2: read x1
T3: read x1
T1: join T2
T1: write x1
`,
    },
    {
      name: "Two variables",
      description: "Mutex m protects x1 but not y: T1 writes y after releasing m, and T2 writes y without holding any lock. All four detectors report a race on y only.",
      text: `threads: T1 T2
mutexes: m
T1: lock m
T1: write x1
T1: unlock m
T1: write y
T2: lock m
T2: write x1
T2: unlock m
T2: write y
`,
    },
    {
      name: "Release/acquire flag",
      description: "T1 writes y, then publishes it with a release store to the flag x1. T2's acquire load reads that store and synchronizes with it, so the writes to y are ordered. Only TSan understands this: it reports nothing. Eraser, DJIT+ and FastTrack have no notion of atomics, so they see a plain write and read of x1 and unordered writes to y, and report false alarms.",
      text: `threads: T1 T2
T1: write y
T1: store x1 release
T2: load x1 acquire
T2: write y
`,
    },
    {
      name: "Relaxed flag",
      description: "The same flag with relaxed atomics. Relaxed operations are atomic but order nothing else, so the writes to y really race, and all four detectors report it. TSan does not report the flag itself, because two atomic accesses never race.",
      text: `threads: T1 T2
T1: write y
T1: store x1 relaxed
T2: load x1 relaxed
T2: write y
`,
    },
    {
      name: "Fences",
      description: "Relaxed accesses to the flag x1, bracketed by a release fence in T1 and an acquire fence in T2. In C11 the fences synchronize through the relaxed store and load, so there is no race on y. TSan does not implement fences and reports a false race on y, as the generated C shows when run. The other detectors also report y, and a race on the flag.",
      text: `threads: T1 T2
T1: write y
T1: fence release
T1: store x1 relaxed
T2: load x1 relaxed
T2: fence acquire
T2: write y
`,
    },
    {
      name: "Mixed atomic and plain",
      description: "The two atomic stores to x1 do not race, even though nothing orders them. T2's plain write, however, conflicts with T1's atomic store. TSan reports exactly that pair. The other detectors treat the stores as plain writes and already report step 2.",
      text: `threads: T1 T2
T1: store x1
T2: store x1
T2: write x1
`,
    },
    {
      name: "Broken release sequence",
      description: "T2's acquire load reads T3's relaxed store rather than T1's release store. In C++20 only read-modify-writes continue a release sequence, so T2 synchronizes with nobody and the writes to y race. Eraser, DJIT+ and FastTrack report it (along with false alarms on x1). TSan misses it: a relaxed store does not touch x1's sync clock, so T2 still acquires T1's release.",
      text: `threads: T1 T2 T3
T1: write y
T1: store x1 release
T3: store x1 relaxed
T2: load x1 acquire
T2: write y
`,
    },
    {
      name: "TSan: shadow cell eviction",
      description: "x1 and x2 share one 8-byte granule, which has only 4 shadow cells. Three reads of x2 and T4's read of x1 fill them, so T5's read of x2 must evict one. The victim is not random: it is T5's trace position (in 8-byte events) mod 4, which here is cell 3, T4's read. T5's write to x1 then races with T4's read, but TSan has forgotten it. Real TSan on arm64 misses this race too. On x86_64 each thread logs one more 16-byte event at start, so a different cell is evicted and the race is reported. The other detectors report the race.",
      text: `threads: T1 T2 T3 T4 T5
T1: read x2
T2: read x2
T3: read x2
T4: read x1
T5: read x2
T5: write x1
`,
    },
    {
      name: "TSan: report silences the granule",
      description: "After the race on x1, TSan replaces the granule's shadow with a kRodata marker so it does not report that address again. Every later read of the granule, including x2, is then ignored, so the race on x2 is missed. y lives in its own granule, so its race is still reported.",
      text: `threads: T1 T2
T1: write x1
T2: write x1
T1: write x2
T1: write y
T2: read x2
T2: read y
`,
    },
    {
      name: "TSan: slot preemption",
      description: "With only 2 thread slots (real TSan has 256), main(), T1, T2 and T3 must share them. Creating T2 and T3 preempts slots, and main() re-attaches to T1's slot at a higher epoch before creating T3. T3 inherits that clock entry, so TSan believes T1's write happens before T3's and misses the race.",
      text: `tsan: slots=2
threads: T1 T2 T3
T1: write x1
T3: write x1
`,
    },
    {
      name: "TSan: epoch exhaustion and reset",
      description: "With 2 slots and 2-bit epochs (kEpochLast = 3; real TSan has 14-bit epochs), a few releases exhaust every slot. TSan then runs DoReset: a new global epoch, all shadow memory and sync clocks cleared. T1's write is forgotten, so the race with T2's write is missed.",
      text: `tsan: slots=2 epoch_bits=2
threads: T1 T2
mutexes: m
T1: write x1
T2: lock m
T2: unlock m
T2: lock m
T2: unlock m
T2: write x1
`,
    },
  ];

  Object.assign(RS, {
    LOCATION, LOCATIONS, locationsOf, OPS, ORDERS, OP_ORDERS, TSAN_DEFAULTS, TSAN_SETTINGS, isName, nameProblem, isAccess, isAtomic, isWrite,
    usesAtomics, listText, stepLabel, stepFromLabel, parse, serialize, validate, creationOrder, presets,
  });
})(window.RaceSim);
