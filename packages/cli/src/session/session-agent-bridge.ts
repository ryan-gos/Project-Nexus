import {
  SessionError,
  createId,
  type AgentAdapter,
  type AgentRequest,
  type AgentResponse,
  type AgentRunOptions,
  type SessionCheckpoint,
  type SessionMessage,
  type SessionStore,
} from "@nexus/contracts";

/**
 * Tool specification as seen by the bridge's policy filter.
 * Distinct from `packages/contracts` `AgentToolSpec` (which carries a `permission`
 * field); this is the raw spec handed to `applyToolPolicy`.
 */
export interface AgentToolSpec {
  id?: string;
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/**
 * Tool policy for `runAgentInSession`.
 *
 * - `when` is required: `"allow-all"` | `"deny-list"` | `"allow-list"`.
 * - `deny` wins over `allow` when both lists name the same tool.
 * - `undefined` policy = allow all.
 */
export interface AgentToolPolicy {
  when: "allow-all" | "deny-list" | "allow-list";
  /** Tool names relevant to the policy (used as default for `allow`/`deny`). */
  tools?: string[];
  /** Tool names explicitly allowed (used under `"allow-list"`). */
  allow?: string[];
  /** Tool names explicitly denied (used under `"deny-list"`; wins over `allow`). */
  deny?: string[];
}

/**
 * Input for {@link runAgentInSession}.
 */
export interface RunAgentInSessionInput {
  store: SessionStore;
  agent: AgentAdapter;
  sessionId?: string;
  title?: string;
  policy?: AgentToolPolicy;
  createIfMissing?: boolean;
  tools?: readonly AgentToolSpec[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Result of {@link runAgentInSession}.
 */
export interface RunAgentInSessionResult {
  sessionId: string;
  response: AgentResponse;
  appended: SessionMessage;
  checkpoint: SessionCheckpoint;
}

/**
 * Filters `tools` through `policy`.
 *
 * Rules:
 * - `undefined` policy or `when === "allow-all"` → every tool passes.
 * - `when === "deny-list"` → tools named in `policy.deny ?? policy.tools` are removed.
 * - `when === "allow-list"` → only tools named in `policy.allow ?? policy.tools` pass.
 * - `deny` wins over `allow`: a tool in both lists is removed.
 */
export function applyToolPolicy(
  tools: readonly AgentToolSpec[],
  policy?: AgentToolPolicy,
): AgentToolSpec[] {
  // Undefined policy = allow all.
  if (!policy || policy.when === "allow-all") {
    return tools.slice();
  }

  const denySet =
    policy.when === "deny-list"
      ? new Set<string>(policy.deny ?? policy.tools ?? [])
      : new Set<string>(policy.deny ?? []);
  const allowSet =
    policy.when === "allow-list"
      ? new Set<string>(policy.allow ?? policy.tools ?? [])
      : new Set<string>();

  return tools.filter((tool) => {
    // Deny wins over allow.
    if (denySet.has(tool.name)) {
      return false;
    }

    if (policy.when === "deny-list") {
      return true;
    }

    // allow-list: keep only explicitly allowed tools.
    return allowSet.has(tool.name);
  });
}

/**
 * Runs an agent inside a session: resolves/creates the session, resumes history,
 * builds an AgentRequest from the last user message, runs the agent, appends the
 * assistant message, then saves a checkpoint.
 *
 * Steps:
 * 1. `sessionId` given → `store.get(sessionId)`; `undefined` ⇒ throw SessionError
 *    (`NEXUS_SESSION`, `session.not-found`). Not given and `createIfMissing !== false`
 *    → `store.create({ title })`.
 * 2. `store.resume(sessionId)` to load messages (`resumeResult.messages ?? []`).
 * 3. Build `AgentRequest{ input: last user msg content, sessionId,
 *    options: { tools: applyToolPolicy(tools, policy) } }`.
 * 4. Run agent with `AgentRunOptions{ signal, timeoutMs,
 *    context: { runId, agentId, sessionId, signal, metadata: { historyCount } } }`.
 * 5. Append assistant message (`role: "assistant"`, `content: response.output`) via
 *    `store.appendMessage`.
 * 6. `store.saveCheckpoint({ id: \`run-${messages.length}\`, sessionId,
 *    sequence: appended.sequence ?? 0, createdAt, state: { lastFinishReason } })`.
 *
 * Returns `{ sessionId, response, appended, checkpoint }`.
 */
export async function runAgentInSession(
  input: RunAgentInSessionInput,
): Promise<RunAgentInSessionResult> {
  const {
    store,
    agent,
    sessionId: inputSessionId,
    title,
    policy,
    createIfMissing = true,
    tools: inputTools = [],
    signal,
    timeoutMs,
  } = input;

  // 1. Resolve or create the session.
  let sessionId: string;
  if (inputSessionId !== undefined) {
    const existing = await store.get(inputSessionId);
    if (existing === undefined) {
      throw new SessionError(`Session "${inputSessionId}" not found`, {
        details: { sessionId: inputSessionId, category: "not-found" },
      });
    }
    sessionId = inputSessionId;
  } else if (createIfMissing !== false) {
    const created = await store.create({ title });
    sessionId = created.id;
  } else {
    throw new SessionError(
      "runAgentInSession requires a sessionId or createIfMissing=true",
      {
        details: { category: "invalid-options" },
      },
    );
  }

  // 2. Resume to load history.
  const resumeResult =
    store.resume !== undefined ? await store.resume(sessionId) : undefined;
  const messages: SessionMessage[] = resumeResult?.messages ?? [];
  const historyCount = messages.length;

  // 3. Find the last user message as the prompt.
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
  const prompt = lastUserMsg?.content ?? "";

  // 4. Filter tools by policy.
  const filteredTools = applyToolPolicy(inputTools, policy);

  // 5. Run id and signal (context.signal is required by AgentExecutionContext).
  const runId = createId("run");
  const runSignal = signal ?? new AbortController().signal;

  // 6. Build AgentRequest.
  const request: AgentRequest = {
    input: prompt,
    sessionId,
    options: {
      tools: filteredTools,
    },
  };

  // 7. Build AgentRunOptions.
  const runOptions: AgentRunOptions = {
    signal: runSignal,
    timeoutMs,
    context: {
      runId,
      agentId: agent.descriptor.id,
      sessionId,
      signal: runSignal,
      metadata: { historyCount },
    },
  };

  // 8. Run the agent.
  const response: AgentResponse = await agent.run(request, runOptions);

  // 9. Append assistant message.
  const appended: SessionMessage = await store.appendMessage(sessionId, {
    role: "assistant",
    content: response.output,
    metadata: {
      finishReason: response.finishReason,
      usage: response.usage,
    },
  });

  // 10. Save checkpoint (store capability is optional; reject if missing).
  if (store.saveCheckpoint === undefined) {
    throw new SessionError(
      `SessionStore does not support saveCheckpoint for session "${sessionId}"`,
      {
        details: {
          sessionId,
          operation: "saveCheckpoint",
          category: "invalid-options",
        },
      },
    );
  }

  const checkpoint: SessionCheckpoint = await store.saveCheckpoint({
    id: `run-${messages.length}`,
    sessionId,
    sequence: appended.sequence ?? 0,
    createdAt: new Date().toISOString(),
    state: { lastFinishReason: response.finishReason },
  });

  return { sessionId, response, appended, checkpoint };
}
