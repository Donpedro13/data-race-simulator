window.RaceSim = window.RaceSim || {};

(function (RS) {
  "use strict";

  const memoryOrder = step => `__ATOMIC_${step.order.toUpperCase()}`;

  // GCC/Clang builtins, because a C11 _Atomic object cannot also be accessed plainly.
  function statement(step, index) {
    switch (step.op) {
      case "read": return `seen = ${step.arg};`;
      case "write": return `${step.arg} = ${index + 1};`;
      case "load": return `seen = __atomic_load_n(&${step.arg}, ${memoryOrder(step)});`;
      case "store": return `__atomic_store_n(&${step.arg}, ${index + 1}, ${memoryOrder(step)});`;
      case "rmw": return `seen = __atomic_exchange_n(&${step.arg}, ${index + 1}, ${memoryOrder(step)});`;
      case "fence": return `__atomic_thread_fence(${memoryOrder(step)});`;
      case "lock": return `pthread_mutex_lock(&${step.arg});`;
      case "unlock": return `pthread_mutex_unlock(&${step.arg});`;
      case "fork": return `pthread_create(&tid_${step.arg}, NULL, run_${step.arg}, NULL);`;
      case "join": return `pthread_join(tid_${step.arg}, NULL);`;
    }
  }

  function generateC(trace) {
    const lines = [];
    const add = (text, step = null) => lines.push({ text, step });
    const forked = new Set(trace.steps.filter(s => s.op === "fork").map(s => s.arg));
    const joined = new Set(trace.steps.filter(s => s.op === "join").map(s => s.arg));
    const order = RS.creationOrder(trace);
    const width = Math.max(0, ...trace.steps.map((s, i) => statement(s, i).length));
    const locations = RS.locationsOf(trace);
    const pair = locations.includes("x1") || locations.includes("x2");

    add('// Generated from the trace; "step N" marks the trace step of each statement.');
    add("// Build with ThreadSanitizer: cc -fsanitize=thread -g -pthread race.c");
    if (trace.steps.some(s => s.op === "fence")) {
      add("// ThreadSanitizer does not model fences, so it may report races that the fences prevent.");
    }
    add("#include <pthread.h>");
    add("#include <stddef.h>");
    if (pair) add("#include <stdio.h>");
    add("");
    if (pair) {
      add("// x1 and x2 share one 8-byte shadow granule; y has its own.");
      add("_Alignas(8) int x1;");
      add("int x2;");
    }
    if (locations.includes("y")) add("_Alignas(8) int y;");
    trace.mutexes.forEach(m => add(`pthread_mutex_t ${m} = PTHREAD_MUTEX_INITIALIZER;`));
    add(`pthread_t ${trace.threads.map(t => `tid_${t}`).join(", ")};`);
    if (forked.size) add("");
    trace.threads.filter(t => forked.has(t)).forEach(t => add(`void *run_${t}(void *arg);`));

    trace.threads.forEach(t => {
      const reads = trace.steps.some(s => s.thread === t && ["read", "load", "rmw"].includes(s.op));
      add("");
      add(`void *run_${t}(void *arg) {`);
      if (reads) add("    volatile int seen;");
      trace.steps.forEach((s, i) => {
        if (s.thread === t) add(`    ${statement(s, i).padEnd(width)}  // step ${i + 1}`, i);
      });
      if (reads) add("    (void)seen;");
      add("    return NULL;");
      add("}");
    });

    add("");
    add("int main(void) {");
    if (pair) {
      add("    if (&x2 != &x1 + 1)");
      add('        fprintf(stderr, "warning: x1 and x2 are not adjacent, so TSan will not see them share a granule\\n");');
    }
    order.filter(t => !forked.has(t)).forEach(t => add(`    pthread_create(&tid_${t}, NULL, run_${t}, NULL);`));
    order.filter(t => !joined.has(t)).forEach(t => add(`    pthread_join(tid_${t}, NULL);`));
    add("    return 0;");
    add("}");

    return { text: lines.map(l => l.text).join("\n") + "\n", lines };
  }

  RS.generateC = generateC;
})(window.RaceSim);
