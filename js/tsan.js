window.RaceSim = window.RaceSim || {};

// Simulates the ThreadSanitizer v3 runtime (LLVM compiler-rt/lib/tsan/rtl) running the generated C.
(function (RS) {
  "use strict";

  // tsan_defs.h / tsan_shadow.h. kThreadSlotCount and kEpochBits come from the trace's tsan: line.
  const kShadowCnt = 4;
  const kShadowCell = 8;
  const kFreeSid = 255;
  // TracePart::events follows the 40-byte TraceHeader (tsan_trace.h), i.e. 5 events into the part.
  const kTraceHeaderEvents = 5;
  const kAccessWrite = 0, kAccessRead = 1, kAccessAtomic = 2;
  const kRodata = 2 ** 30;
  const ACQUIRE_ORDERS = new Set(["acquire", "acq_rel", "seq_cst"]);
  const RELEASE_ORDERS = new Set(["release", "acq_rel", "seq_cst"]);
  const ACQ_REL_ORDERS = new Set(["acq_rel", "seq_cst"]);

  // Layout of the generated C: _Alignas(8) int x1; int x2; share a granule, y and each mutex have their own.
  const LAYOUT = { x1: ["x1 x2", 0, 4], x2: ["x1 x2", 4, 4], y: ["y", 0, 4] };
  const mutexGranule = m => `&${m}`;

  const shadowAccess = raw => raw & 0xff;
  const shadowSid = raw => (raw >>> 8) & 0xff;
  const shadowEpoch = raw => (raw >>> 16) & 0x3fff;
  const shadowIsRead = raw => (raw >>> 30) & 1;
  const shadowIsAtomic = raw => raw >>> 31;

  function makeShadow(sid, epoch, offset, size, typ) {
    const access = (((1 << size) - 1) << offset) & 0xff;
    const bits = access | (sid << 8) | (epoch << 16) | ((typ & kAccessRead) << 30) | (typ & kAccessAtomic ? 1 << 31 : 0);
    return bits >>> 0;
  }

  const hex = raw => `0x${raw.toString(16).padStart(8, "0")}`;
  const typText = typ => `${typ & kAccessAtomic ? "atomic " : ""}${typ & kAccessRead ? "read" : "write"}`;

  function bytesName(granule, access) {
    const names = Object.keys(LAYOUT).filter(v => LAYOUT[v][0] === granule && (((1 << LAYOUT[v][2]) - 1) << LAYOUT[v][1]) === access);
    if (names.length) return names[0];
    if (granule.startsWith("&")) return granule.slice(1);
    const bits = [...Array(8).keys()].filter(i => access & (1 << i));
    return `bytes ${bits[0]}-${bits[bits.length - 1]}`;
  }

  function cellText(raw, granule) {
    if (raw === 0) return "empty";
    if (raw === kRodata) return "kRodata";
    const typ = (shadowIsRead(raw) ? kAccessRead : kAccessWrite) | (shadowIsAtomic(raw) ? kAccessAtomic : 0);
    return `${typText(typ)} of ${bytesName(granule, shadowAccess(raw))} by sid ${shadowSid(raw)} at epoch ${shadowEpoch(raw)}`;
  }

  function containsSameAccess(cells, cur, typ) {
    for (const old of cells) {
      if (!(typ & kAccessRead)) {
        if (old === cur) return true;
        continue;
      }
      if ((old | kRodata) >>> 0 === cur) return true;
      if (old === kRodata) return true;
    }
    return false;
  }

  function isBothReadsOrAtomic(old, typ) {
    return (shadowIsRead(old) && (typ & kAccessRead) !== 0) || (shadowIsAtomic(old) && (typ & kAccessAtomic) !== 0);
  }

  function isRWWeakerOrEqual(old, typ) {
    const isAtomic = typ & kAccessAtomic ? 1 : 0, isRead = typ & kAccessRead ? 1 : 0;
    return shadowIsAtomic(old) > isAtomic || (shadowIsAtomic(old) === isAtomic && shadowIsRead(old) >= isRead);
  }

  function runTsan(trace) {
    const kThreadSlotCount = trace.tsan.slots;
    const kEpochLast = 2 ** trace.tsan.epochBits - 1;
    const zeros = () => new Array(kThreadSlotCount).fill(0);
    const ctx = {
      globalEpoch: 1,
      slots: Array.from({ length: kThreadSlotCount }, (_, sid) => ({ sid, epoch: 0, owner: null, journal: [] })),
      queue: Array.from({ length: kThreadSlotCount }, (_, sid) => sid),
      shadow: {},
      origin: {},
      sync: {},
    };
    const byTid = [], byName = {};
    // Mutexes are memory too: MutexPostLock and MutexUnlock do a 1-byte atomic read of the mutex.
    const layout = { ...LAYOUT };
    trace.mutexes.forEach(m => { layout[m] = [mutexGranule(m), 0, 1]; });
    let parts = [];
    const say = text => parts.push(text);

    const used = new Set(RS.locationsOf(trace).map(v => LAYOUT[v][0]));
    [...new Set(Object.values(LAYOUT).map(l => l[0]))].filter(g => used.has(g)).concat(trace.mutexes.map(mutexGranule)).forEach(g => {
      ctx.shadow[g] = new Array(kShadowCnt).fill(0);
      ctx.origin[g] = new Array(kShadowCnt).fill(null);
    });

    function newThread(name) {
      const thr = {
        name, tid: byTid.length, sid: kFreeSid, epoch: kEpochLast, slot: null, slotEpoch: 0, clock: zeros(),
        tracePos: 0, partStarted: false, prevPc: false, stackDepth: 0, mset: [], stack: new Array(kShadowCnt).fill(0),
        sync: null, syncEpoch: 0, status: "created", mustSwitch: false,
      };
      byTid.push(thr);
      return thr;
    }

    const owns = thr => thr.slot !== null && ctx.slots[thr.slot].owner === thr.tid;

    // ------------------------------------------------------------ trace position

    // Approximates tsan_rtl.cpp's event buffer: only its position matters here, for picking the cell to evict.
    function traceSwitchPart(thr) {
      if (thr.mustSwitch) say(`${thr.name} starts a new trace part after the reset.`);
      thr.mustSwitch = false;
      slotLock(thr);
      thr.partStarted = true;
      thr.prevPc = false;
      thr.tracePos = kTraceHeaderEvents + 1 + thr.stackDepth + 2 * thr.mset.length;
    }

    function traceEvent(thr, count) {
      if (!thr.partStarted || thr.mustSwitch) traceSwitchPart(thr);
      thr.tracePos += count;
    }

    // The generated C stores each value read into the volatile local `seen`; TSan instruments that stack write too.
    function writeSeen(thr) {
      let cur;
      for (;;) {
        cur = makeShadow(thr.sid, thr.epoch, 0, 4, kAccessWrite);
        if (containsSameAccess(thr.stack, cur, kAccessWrite)) return;
        if (thr.partStarted && !thr.mustSwitch) break;
        traceSwitchPart(thr);
      }
      thr.tracePos += thr.prevPc ? 1 : 2;
      thr.prevPc = true;
      const idx = thr.stack.findIndex(c => c === 0 || (shadowSid(c) === thr.sid && shadowAccess(c) === shadowAccess(cur)));
      thr.stack[idx >= 0 ? idx : thr.tracePos % kShadowCnt] = cur;
      say(`The value is stored in the local seen, a traced stack write (trace position ${thr.tracePos}).`);
    }

    // ------------------------------------------------------------------ slots

    function findSlotAndLock(thr) {
      let sid = null;
      for (;;) {
        if (sid !== null) ctx.queue = ctx.queue.filter(s => s !== sid);
        sid = null;
        while (ctx.queue.length) {
          const s = ctx.queue.shift();
          if (ctx.slots[s].epoch !== kEpochLast) {
            ctx.queue.push(s);
            sid = s;
            break;
          }
          say(`Slot ${s} is exhausted (epoch ${kEpochLast} = kEpochLast) and leaves the slot queue.`);
        }
        if (sid === null) {
          doReset();
          continue;
        }
        const slot = ctx.slots[sid];
        if (slot.owner !== null) {
          const owner = byTid[slot.owner];
          say(`Slot ${sid} is next in the queue but still belongs to ${owner.name}, which is preempted: the slot keeps ${owner.name}'s epoch ${owner.epoch}.`);
          slot.epoch = owner.epoch;
          slot.owner = null;
        }
        if (slot.epoch !== kEpochLast) return sid;
      }
    }

    function slotAttachAndLock(thr) {
      const sid = findSlotAndLock(thr), slot = ctx.slots[sid];
      slot.owner = thr.tid;
      thr.slot = sid;
      const epoch = slot.epoch + 1;
      slot.epoch = epoch;
      thr.sid = sid;
      thr.epoch = epoch;
      let reset = "";
      if (thr.slotEpoch !== ctx.globalEpoch) {
        thr.slotEpoch = ctx.globalEpoch;
        thr.clock = zeros();
        reset = ", starting from a zero vector clock";
      }
      thr.clock[sid] = epoch;
      slot.journal.push({ tid: thr.tid, epoch });
      say(`SlotAttach: ${thr.name} takes slot ${sid} at epoch ${epoch}${reset}; C_${thr.name}[${sid}] = ${epoch}.`);
    }

    function slotDetach(thr) {
      const slot = ctx.slots[thr.slot];
      thr.slot = null;
      if (slot.owner !== thr.tid) {
        if (thr.slotEpoch !== ctx.globalEpoch) thr.partStarted = false;
        return;
      }
      slot.epoch = thr.epoch;
      slot.owner = null;
    }

    function slotLock(thr) {
      if (owns(thr) && thr.epoch !== kEpochLast) return;
      say(owns(thr)
        ? `${thr.name}'s epoch is kEpochLast = ${kEpochLast}, so it gives up slot ${thr.slot}.`
        : `${thr.name} no longer owns slot ${thr.slot}, so it attaches again.`);
      if (thr.slot !== null) slotDetach(thr);
      slotAttachAndLock(thr);
    }

    function incrementEpoch(thr) {
      const epoch = thr.epoch + 1;
      if (epoch > kEpochLast) {
        say(`IncrementEpoch: ${thr.name} is already at kEpochLast = ${kEpochLast}, so its epoch stays (the overflow is handled at its next slot lock).`);
        return;
      }
      thr.clock[thr.sid] = epoch;
      thr.epoch = epoch;
      ctx.slots[thr.slot].epoch = epoch;
      traceEvent(thr, 1);
      say(`IncrementEpoch: C_${thr.name}[${thr.sid}] = ${epoch}.`);
    }

    function doReset() {
      ctx.globalEpoch += 1;
      ctx.queue = [];
      ctx.slots.forEach(slot => {
        slot.epoch = 0;
        slot.journal = [];
        slot.owner = null;
        ctx.queue.push(slot.sid);
      });
      Object.keys(ctx.shadow).forEach(g => {
        ctx.shadow[g].fill(0);
        ctx.origin[g].fill(null);
      });
      Object.values(ctx.sync).forEach(s => {
        s.clock = null;
        s.readClock = null;
      });
      byTid.forEach(t => t.stack.fill(0));
      byTid.forEach(t => {
        if (t.status !== "running") return;
        if (t.slot !== null) t.mustSwitch = true;
        else t.partStarted = false;
      });
      say(`DoReset: no slot is usable, so TSan starts global epoch ${ctx.globalEpoch}. Every slot goes back to epoch 0, all shadow memory and all sync clocks are cleared, and every running thread attaches again at its next event with a zero vector clock.`);
    }

    // ----------------------------------------------------------- vector clocks

    function acquire(thr, clock, name) {
      if (!clock) {
        say(`Acquire(${name}): the clock is empty, nothing to acquire.`);
        return;
      }
      for (let i = 0; i < kThreadSlotCount; i++) thr.clock[i] = Math.max(thr.clock[i], clock[i]);
      say(`Acquire(${name}): C_${thr.name} := C_${thr.name} ⊔ ${name}.`);
    }

    function release(thr, s, key, name) {
      if (!s[key]) s[key] = zeros();
      for (let i = 0; i < kThreadSlotCount; i++) s[key][i] = Math.max(s[key][i], thr.clock[i]);
      say(`Release(${name}): ${name} := ${name} ⊔ C_${thr.name}.`);
    }

    function releaseStore(thr, s, key, name) {
      s[key] = thr.clock.slice();
      say(`ReleaseStore(${name}): ${name} := C_${thr.name}.`);
    }

    function releaseAcquire(thr, s, name) {
      if (s.clock) for (let i = 0; i < kThreadSlotCount; i++) thr.clock[i] = Math.max(thr.clock[i], s.clock[i]);
      s.clock = thr.clock.slice();
      say(`ReleaseAcquire(${name}): C_${thr.name} := C_${thr.name} ⊔ ${name}, then ${name} := C_${thr.name}.`);
    }

    function syncOrCreate(key, label) {
      if (!ctx.sync[key]) ctx.sync[key] = { label, clock: null, readClock: null };
      return ctx.sync[key];
    }

    // ------------------------------------------------------------ memory access

    function memoryAccess(thr, granule, offset, size, typ, index) {
      const cells = ctx.shadow[granule], origins = ctx.origin[granule];
      let cur;
      for (;;) {
        cur = makeShadow(thr.sid, thr.epoch, offset, size, typ);
        if (containsSameAccess(cells, cur, typ)) {
          say(`MemoryAccess: ${typText(typ)} of ${bytesName(granule, shadowAccess(cur))}, cur = ${hex(cur)}. ${cells.includes(kRodata) && typ & kAccessRead
            ? "The granule holds kRodata from an earlier race report, so TSan ignores this read."
            : "The same access is already in the shadow cells, so there is nothing to do."}`);
          return null;
        }
        if (thr.partStarted && !thr.mustSwitch) break;
        traceSwitchPart(thr);
      }
      thr.tracePos += thr.prevPc ? 1 : 2;
      thr.prevPc = true;
      say(`MemoryAccess: ${typText(typ)} of ${bytesName(granule, shadowAccess(cur))} by sid ${thr.sid} at epoch ${thr.epoch}, cur = ${hex(cur)}.`);

      let stored = false;
      const store = idx => {
        cells[idx] = cur;
        origins[idx] = index;
      };
      for (let idx = 0; idx < kShadowCnt; idx++) {
        const old = cells[idx], what = `Cell ${idx} (${cellText(old, granule)})`;
        if (old === 0) {
          if (!stored) store(idx);
          say(stored ? `Cell ${idx} is empty: done.` : `Cell ${idx} is empty: cur is stored there.`);
          return null;
        }
        if (!(shadowAccess(cur) & shadowAccess(old))) {
          say(`${what} covers other bytes.`);
          continue;
        }
        if (shadowSid(cur) === shadowSid(old)) {
          if (shadowAccess(cur) === shadowAccess(old) && isRWWeakerOrEqual(old, typ)) {
            store(idx);
            stored = true;
            say(`${what} is from the same slot and not stronger: cur replaces it.`);
          } else {
            say(`${what} is from the same slot.`);
          }
          continue;
        }
        if (isBothReadsOrAtomic(old, typ)) {
          say(`${what}: ${shadowIsRead(old) && typ & kAccessRead ? "both are reads" : "both are atomic"}.`);
          continue;
        }
        const known = thr.clock[shadowSid(old)];
        if (known >= shadowEpoch(old)) {
          say(`${what}: C_${thr.name}[${shadowSid(old)}] = ${known} ≥ ${shadowEpoch(old)}, so it happens before.`);
          continue;
        }
        say(`${what}: C_${thr.name}[${shadowSid(old)}] = ${known} < ${shadowEpoch(old)}, so the accesses are concurrent: data race.`);
        say("DoReportRace sets the granule to [kRodata, empty, empty, empty], so every later read of it is ignored.");
        const prevStep = origins[idx];
        cells.fill(0);
        cells[0] = kRodata;
        origins.fill(null);
        return { prevStep };
      }
      if (stored) return null;
      const victim = thr.tracePos % kShadowCnt;
      say(`All ${kShadowCnt} cells are in use: cur replaces cell ${victim} (trace position ${thr.tracePos} mod ${kShadowCnt}), which forgets ${cellText(cells[victim], granule)}.`);
      store(victim);
      return null;
    }

    function access(thr, v, typ, index) {
      const [granule, offset, size] = layout[v];
      const found = memoryAccess(thr, granule, offset, size, typ, index);
      if (!found) return [];
      const prev = trace.steps[found.prevStep];
      return [{ kind: `${prev.op}-${trace.steps[index].op}`, location: v, prevStep: found.prevStep, prevThread: prev.thread, prevOp: prev.op }];
    }

    // ------------------------------------------------------------------ threads

    function threadCreate(parent, name) {
      const child = newThread(name);
      byName[name] = child;
      slotLock(parent);
      child.sync = parent.clock.slice();
      child.syncEpoch = ctx.globalEpoch;
      say(`ThreadCreate: ${name} gets tid ${child.tid}; ReleaseStore(sync_${name}): sync_${name} := C_${parent.name}.`);
      incrementEpoch(parent);
      return child;
    }

    function threadStart(thr) {
      thr.status = "running";
      slotAttachAndLock(thr);
      if (thr.syncEpoch === ctx.globalEpoch) acquire(thr, thr.sync, `sync_${thr.name}`);
      else say(`sync_${thr.name} is from an older global epoch, so ${thr.name} does not acquire it.`);
      thr.sync = null;
      // MemoryRangeImitateWrite of the new thread's stack: one 16-byte EventAccessRange.
      traceEvent(thr, 2);
      thr.stack = [makeShadow(thr.sid, thr.epoch, 0, 8, kAccessWrite), 0, 0, 0];
      traceEvent(thr, 1);
      thr.stackDepth = 1;
    }

    function threadFinish(thr) {
      say(`${thr.name} returns from run_${thr.name}. ThreadFinish:`);
      traceEvent(thr, 1);
      thr.stackDepth = 0;
      slotLock(thr);
      releaseStore(thr, thr, "sync", `sync_${thr.name}`);
      thr.syncEpoch = ctx.globalEpoch;
      incrementEpoch(thr);
      slotDetach(thr);
      thr.status = "finished";
      say(`SlotDetach: ${thr.name} leaves its slot.`);
    }

    // --------------------------------------------------------------- operations

    function atomicOp(thr, step, index) {
      const v = step.arg, order = step.order;
      let races = [];
      if (step.op === "load") {
        if (ACQUIRE_ORDERS.has(order)) {
          const s = ctx.sync[v];
          if (s) {
            slotLock(thr);
            acquire(thr, s.clock, `S_${v}`);
          } else {
            say(`No sync object exists for ${v} yet, so the acquire has nothing to take.`);
          }
        }
        return access(thr, v, kAccessRead | kAccessAtomic, index);
      }
      races = access(thr, v, kAccessWrite | kAccessAtomic, index);
      if (step.op === "store" && !RELEASE_ORDERS.has(order)) {
        say("A relaxed store has no sync effect (TSan does not end the release sequence here).");
        return races;
      }
      if (step.op === "rmw" && order === "relaxed") return races;
      slotLock(thr);
      const s = syncOrCreate(v, `S_${v}`);
      if (step.op === "store") releaseStore(thr, s, "clock", `S_${v}`);
      else if (ACQ_REL_ORDERS.has(order)) releaseAcquire(thr, s, `S_${v}`);
      else if (RELEASE_ORDERS.has(order)) release(thr, s, "clock", `S_${v}`);
      else acquire(thr, s.clock, `S_${v}`);
      if (RELEASE_ORDERS.has(order)) incrementEpoch(thr);
      return races;
    }

    const RULES = {
      read: "__tsan_read4", write: "__tsan_write4", load: "__tsan_atomic32_load", store: "__tsan_atomic32_store",
      rmw: "__tsan_atomic32_exchange", fence: "__tsan_atomic_thread_fence", lock: "MutexPostLock", unlock: "MutexUnlock",
      fork: "ThreadCreate", join: "ThreadJoin",
    };

    function runStep(step, index) {
      const thr = byName[step.thread];
      let races = [];
      switch (step.op) {
        case "read":
        case "write":
          if (uninstrumented.has(index)) {
            say(`The compiler did not instrument this read: ${thr.name} writes ${step.arg} later in the same basic block with no call in between, so ThreadSanitizer.cpp keeps only the write (read-before-write elimination).`);
          } else {
            races = access(thr, step.arg, step.op === "read" ? kAccessRead : kAccessWrite, index);
          }
          if (step.op === "read") writeSeen(thr);
          break;
        case "load":
        case "store":
        case "rmw":
          races = atomicOp(thr, step, index);
          if (step.op !== "store") writeSeen(thr);
          break;
        case "fence":
          say("TSan does not implement fences (\"FIXME(dvyukov): not implemented\" in tsan_interface_atomic.cpp): it only issues a hardware barrier, so no clock changes.");
          break;
        case "lock": {
          traceEvent(thr, 1);
          access(thr, step.arg, kAccessRead | kAccessAtomic, index);
          slotLock(thr);
          const s = syncOrCreate(`mutex ${step.arg}`, `M_${step.arg}`);
          traceEvent(thr, 2);
          thr.mset.push(step.arg);
          acquire(thr, s.clock, `M_${step.arg}`);
          acquire(thr, s.readClock, `M_${step.arg}.read`);
          traceEvent(thr, 1);
          break;
        }
        case "unlock": {
          traceEvent(thr, 1);
          access(thr, step.arg, kAccessRead | kAccessAtomic, index);
          traceEvent(thr, 1);
          thr.mset = thr.mset.filter(m => m !== step.arg);
          slotLock(thr);
          releaseStore(thr, syncOrCreate(`mutex ${step.arg}`, `M_${step.arg}`), "clock", `M_${step.arg}`);
          incrementEpoch(thr);
          traceEvent(thr, 1);
          break;
        }
        case "fork":
          traceEvent(thr, 1);
          threadStart(threadCreate(thr, step.arg));
          traceEvent(thr, 1);
          break;
        case "join": {
          const target = byName[step.arg];
          traceEvent(thr, 1);
          slotLock(thr);
          if (target.syncEpoch === ctx.globalEpoch) acquire(thr, target.sync, `sync_${target.name}`);
          else say(`sync_${target.name} is from an older global epoch, so ${thr.name} does not acquire it.`);
          traceEvent(thr, 1);
          break;
        }
      }
      return races;
    }

    function state() {
      const name = tid => (tid === null ? null : byTid[tid].name);
      return {
        globalEpoch: ctx.globalEpoch,
        kThreadSlotCount,
        kEpochLast,
        queue: ctx.queue.slice(),
        slots: ctx.slots.filter(s => s.epoch > 0 || s.owner !== null || s.journal.length).map(s => ({
          sid: s.sid, epoch: s.epoch, owner: name(s.owner), exhausted: s.epoch === kEpochLast,
          journal: s.journal.map(j => `${name(j.tid)}@${j.epoch}`),
        })),
        threads: byTid.map(t => ({
          name: t.name, tid: t.tid, sid: t.sid === kFreeSid ? null : t.sid, epoch: t.epoch, owns: owns(t),
          status: t.status, tracePos: t.tracePos, clock: t.clock.slice(),
        })),
        granules: Object.keys(ctx.shadow).map(g => ({
          name: g, cells: ctx.shadow[g].map((raw, i) => ({ raw, origin: ctx.origin[g][i] })),
        })),
        sync: Object.values(ctx.sync).map(s => ({ label: s.label, clock: s.clock && s.clock.slice(), readClock: s.readClock && s.readClock.slice() })),
      };
    }

    const lastStep = {};
    trace.steps.forEach((s, i) => { lastStep[s.thread] = i; });
    // Each run_T body is one basic block; only the pthread calls (lock, unlock, fork, join) split the scan.
    const uninstrumented = new Set();
    trace.steps.forEach((s, i) => {
      if (s.op !== "read") return;
      for (const later of trace.steps.slice(i + 1).filter(u => u.thread === s.thread)) {
        if (["lock", "unlock", "fork", "join"].includes(later.op)) return;
        if (later.op === "write" && later.arg === s.arg) return uninstrumented.add(i);
      }
    });
    const finishIfDone = (thr, index) => {
      if (thr.status === "running" && (lastStep[thr.name] ?? -1) <= index) threadFinish(thr);
    };

    const main = newThread("main()");
    main.status = "running";
    say(`kThreadSlotCount = ${kThreadSlotCount}, kEpochLast = ${kEpochLast}, kShadowCnt = ${kShadowCnt} cells per ${kShadowCell}-byte granule. The main thread starts:`);
    slotAttachAndLock(main);
    traceEvent(main, 1);
    main.stackDepth = 1;
    const forked = new Set(trace.steps.filter(s => s.op === "fork").map(s => s.arg));
    const roots = RS.creationOrder(trace).filter(t => !forked.has(t));
    roots.forEach(name => {
      say(`main() calls pthread_create for ${name}.`);
      traceEvent(main, 1);
      threadStart(threadCreate(main, name));
      traceEvent(main, 1);
    });
    roots.forEach(name => finishIfDone(byName[name], -1));
    const snapshots = [{ state: state(), note: parts.join(" "), rule: null, races: [] }];

    trace.steps.forEach((step, index) => {
      parts = [];
      const races = runStep(step, index);
      if (step.op === "fork") finishIfDone(byName[step.arg], index);
      finishIfDone(byName[step.thread], index);
      snapshots.push({ state: state(), note: parts.join(" "), rule: RULES[step.op], races });
    });
    return { snapshots };
  }

  RS.tsan = { kRodata, kShadowCnt, hex, cellText, shadowSid, shadowEpoch, shadowAccess, shadowIsRead, shadowIsAtomic, LAYOUT };
  RS.detectors.push({
    id: "tsan",
    name: "TSan",
    run: runTsan,
    description: "ThreadSanitizer v3 as it runs the generated C (LLVM compiler-rt). Each 8-byte granule has only 4 shadow cells holding (slot, epoch, bytes, read/write, atomic). Threads borrow one of kThreadSlotCount slots, and vector clocks are indexed by slot. Atomics synchronize through per-address sync clocks, and fences are ignored. It inherits happens-before precision, but can also miss races when cells are evicted, after a race report, or when slots are shared or reset.",
  });
})(window.RaceSim);
