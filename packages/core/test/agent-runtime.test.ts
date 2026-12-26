import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentError,
  ErrorCodes,
  type AgentAdapter,
  type AgentDescriptor,
  type AgentRequest,
  type AgentResponse,
  type AgentState,
} from "@nexus/contracts";
import { AgentRunController, AgentStateMachine, assertAgentTransition, createAgentRun } from "@nexus/core";

function descriptor(): AgentDescriptor {
  return {
    id: "agent.echo",
    name: "Echo Agent",
    version: "1.0.0",
    capabilities: [{ id: "chat.completion", version: "1.0.0" }],
  };
}

type RunHandler = (
  request: AgentRequest,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
) => Promise<AgentResponse> | AgentResponse;

function adapterOf(handler: RunHandler): AgentAdapter {
  return {
    descriptor: descriptor(),
    run(request, options) {
      return Promise.resolve(handler(request, options?.signal, options?.timeoutMs));
    },
  };
}

function isAgentErrorWith(category: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof AgentError, "expected AgentError, got " + String(error));
    assert.equal(error.name, "AgentError");
    assert.equal(error.code, ErrorCodes.AGENT);
    assert.equal(error.details?.category, category);
    return true;
  };
}

describe("Agent run state machine", () => {
  it("allows every documented transition", () => {
    const valid: Array<[AgentState, AgentState]> = [
      ["created", "running"],
      ["created", "cancelled"],
      ["running", "succeeded"],
      ["running", "failed"],
      ["running", "cancelled"],
    ];
    for (const [from, to] of valid) {
      assert.doesNotThrow(() => assertAgentTransition(from, to), from + " -> " + to);
    }
  });

  it("rejects invalid transitions with AgentError category invalid-transition", () => {
    const invalid: Array<[AgentState, AgentState]> = [
      ["created", "succeeded"],
      ["created", "failed"],
      ["running", "created"],
      ["succeeded", "running"],
      ["succeeded", "failed"],
      ["failed", "succeeded"],
      ["failed", "cancelled"],
      ["cancelled", "running"],
      ["cancelled", "cancelled"],
      ["succeeded", "succeeded"],
    ];
    for (const [from, to] of invalid) {
      assert.throws(
        () => assertAgentTransition(from, to),
        (error: unknown) => {
          if (!isAgentErrorWith("invalid-transition")(error)) return false;
          assert.equal((error as AgentError).details?.from, from);
          assert.equal((error as AgentError).details?.to, to);
          return true;
        },
        from + " -> " + to + " must be rejected",
      );
    }
  });

  it("rejects unknown states in transitions and state machines", () => {
    assert.throws(
      () => assertAgentTransition("queued" as AgentState, "running"),
      isAgentErrorWith("invalid-transition"),
    );
    assert.throws(
      () => assertAgentTransition("created", "completed" as AgentState),
      isAgentErrorWith("invalid-transition"),
    );
    assert.throws(() => new AgentStateMachine("bogus" as AgentState), isAgentErrorWith("invalid-transition"));
  });

  it("tracks state in AgentStateMachine and does not mutate on invalid transitions", () => {
    const machine = new AgentStateMachine();
    assert.equal(machine.state, "created");
    assert.equal(machine.canTransition("running"), true);
    assert.equal(machine.canTransition("succeeded"), false);
    assert.equal(machine.transition("running"), "running");
    assert.equal(machine.state, "running");
    assert.equal(machine.canTransition("succeeded"), true);
    assert.throws(() => machine.transition("created"), isAgentErrorWith("invalid-transition"));
    assert.equal(machine.state, "running");
    assert.equal(machine.transition("succeeded"), "succeeded");
    assert.equal(machine.canTransition("cancelled"), false);
    assert.throws(() => machine.transition("running"), isAgentErrorWith("invalid-transition"));
    assert.equal(machine.state, "succeeded");
  });
});

describe("createAgentRun / AgentRunController", () => {
  const request: AgentRequest = { input: "hello", sessionId: "session-1" };

  it("starts in created, runs the adapter and succeeds", async () => {
    let seenRequest: AgentRequest | undefined;
    let seenSignal: AbortSignal | undefined;
    let seenTimeout: number | undefined;
    const adapter = adapterOf((req, signal, timeoutMs) => {
      seenRequest = req;
      seenSignal = signal;
      seenTimeout = timeoutMs;
      return { output: "hi", finishReason: "stop", usage: { totalTokens: 1 } };
    });
    const run = createAgentRun(adapter, request, { timeoutMs: 500 });
    assert.ok(run instanceof AgentRunController);
    assert.equal(run.state(), "created");
    assert.equal(typeof run.runId, "string");
    assert.ok(run.runId.length > 0);

    const pending = run.result();
    assert.equal(run.state(), "running");
    assert.equal(run.result(), pending, "result() must be stable across calls");
    const response = await pending;
    assert.equal(response.output, "hi");
    assert.equal(response.finishReason, "stop");
    assert.equal(run.state(), "succeeded");
    assert.equal(seenRequest, request);
    assert.equal(seenSignal instanceof AbortSignal, true);
    assert.equal(seenSignal?.aborted, false);
    assert.equal(seenTimeout, 500);

    // cancel after terminal is a harmless no-op and result remains stable.
    run.cancel();
    run.cancel("again");
    assert.equal(run.state(), "succeeded");
    assert.equal(await run.result(), response);
  });

  it("supports a caller-supplied runId", () => {
    const run = createAgentRun(adapterOf(() => ({ output: "x", finishReason: "stop" })), request, {
      runId: "run-fixed",
    });
    assert.equal(run.runId, "run-fixed");
  });

  it("cancel before start transitions created -> cancelled immediately and never invokes the adapter", async () => {
    let invoked = 0;
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run() {
        invoked += 1;
        return Promise.resolve({ output: "late", finishReason: "stop" });
      },
    };
    const run = createAgentRun(adapter, request);
    assert.equal(run.state(), "created");
    run.cancel("not needed");
    assert.equal(run.state(), "cancelled");
    run.cancel("double cancel is safe");
    assert.equal(run.state(), "cancelled");
    await assert.rejects(run.result(), (error: unknown) => {
      if (!isAgentErrorWith("cancelled")(error)) return false;
      assert.equal((error as AgentError).details?.reason, "not needed");
      return true;
    });
    assert.equal(invoked, 0);
    assert.equal(run.state(), "cancelled");
  });

  it("cancel during a run aborts the signal and rejects with category cancelled", async () => {
    let observedSignal: AbortSignal | undefined;
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run(_request, options) {
        observedSignal = options?.signal;
        return new Promise<AgentResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("adapter aborted")));
        });
      },
    };
    const run = createAgentRun(adapter, request);
    const pending = run.result();
    assert.equal(run.state(), "running");
    assert.equal(observedSignal?.aborted, false);

    run.cancel("stop now");
    assert.equal(run.state(), "cancelled");
    assert.equal(observedSignal?.aborted, true);
    await assert.rejects(pending, (error: unknown) => {
      if (!isAgentErrorWith("cancelled")(error)) return false;
      assert.equal((error as AgentError).details?.reason, "stop now");
      return true;
    });
    // Double cancel and a late adapter rejection must not resurface.
    run.cancel();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(run.state(), "cancelled");
  });

  it("enforces timeoutMs in the runtime and maps it to cancelled with category timeout", async () => {
    let observedSignal: AbortSignal | undefined;
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run(_request, options) {
        observedSignal = options?.signal;
        return new Promise<AgentResponse>(() => {
          // Never settles; the runtime timer must win the race.
        });
      },
    };
    const run = createAgentRun(adapter, request, { timeoutMs: 20 });
    const pending = run.result();
    assert.equal(run.state(), "running");
    await assert.rejects(pending, (error: unknown) => {
      if (!isAgentErrorWith("timeout")(error)) return false;
      assert.equal((error as AgentError).details?.runId, run.runId);
      return true;
    });
    assert.equal(run.state(), "cancelled");
    assert.equal(observedSignal?.aborted, true);
    run.cancel();
    assert.equal(run.state(), "cancelled");
  });

  it("maps adapter rejection to failed/agent-failed and preserves the cause", async () => {
    const rootCause = new Error("provider exploded");
    const adapter = adapterOf(() => Promise.reject(rootCause));
    const run = createAgentRun(adapter, request);
    await assert.rejects(run.result(), (error: unknown) => {
      if (!isAgentErrorWith("agent-failed")(error)) return false;
      assert.equal((error as AgentError).cause, rootCause);
      assert.match((error as AgentError).message, /provider exploded/);
      return true;
    });
    assert.equal(run.state(), "failed");
    run.cancel();
    assert.equal(run.state(), "failed");
    assert.equal(await run.result().catch((error: unknown) => error instanceof AgentError), true);
  });

  it("maps a synchronous adapter throw to failed/agent-failed", async () => {
    const rootCause = new Error("sync failure");
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run() {
        throw rootCause;
      },
    };
    const run = createAgentRun(adapter, request);
    await assert.rejects(run.result(), (error: unknown) => {
      if (!isAgentErrorWith("agent-failed")(error)) return false;
      assert.equal((error as AgentError).cause, rootCause);
      return true;
    });
    assert.equal(run.state(), "failed");
  });

  it("maps an invalid adapter response to failed/agent-failed", async () => {
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run() {
        return Promise.resolve({ output: 42, finishReason: "nope" } as unknown as AgentResponse);
      },
    };
    const run = createAgentRun(adapter, request);
    await assert.rejects(run.result(), (error: unknown) => {
      if (!isAgentErrorWith("agent-failed")(error)) return false;
      assert.match((error as AgentError).message, /invalid AgentResponse/);
      return true;
    });
    assert.equal(run.state(), "failed");
  });

  it("honours an external AbortSignal", async () => {
    const external = new AbortController();
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run(_request, options) {
        return new Promise<AgentResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    };
    const run = createAgentRun(adapter, request, { signal: external.signal });
    const pending = run.result();
    assert.equal(run.state(), "running");
    external.abort();
    await assert.rejects(pending, isAgentErrorWith("cancelled"));
    assert.equal(run.state(), "cancelled");
  });

  it("cancels immediately when the external signal is already aborted", async () => {
    const external = new AbortController();
    external.abort();
    let invoked = 0;
    const adapter: AgentAdapter = {
      descriptor: descriptor(),
      run() {
        invoked += 1;
        return Promise.resolve({ output: "never", finishReason: "stop" });
      },
    };
    const run = createAgentRun(adapter, request, { signal: external.signal });
    await assert.rejects(run.result(), isAgentErrorWith("cancelled"));
    assert.equal(invoked, 0);
    assert.equal(run.state(), "cancelled");
  });

  it("keeps baseline agent descriptors without contractVersion valid", async () => {
    const baseline: AgentDescriptor = {
      id: "agent.legacy",
      name: "Legacy Agent",
      version: "1.0.0",
      capabilities: [],
    };
    assert.equal(baseline.contractVersion, undefined);
    const run = createAgentRun(
      { descriptor: baseline, run: () => Promise.resolve({ output: "ok", finishReason: "stop" }) },
      { input: "hi" },
    );
    assert.equal(run.state(), "created");
    assert.equal(run.runId.length > 0, true);
    assert.equal((await run.result()).output, "ok");
  });

  it("accepts adapter responses with finishReason cancelled as a successful run", async () => {
    const run = createAgentRun(
      adapterOf(() => ({ output: "partial", finishReason: "cancelled" })),
      request,
    );
    const response = await run.result();
    assert.equal(response.finishReason, "cancelled");
    assert.equal(run.state(), "succeeded");
  });
});
