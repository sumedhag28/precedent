import { beforeEach, describe, expect, test, vi } from "vitest";

const pushes: { key: string; body: unknown }[] = [];
const mockRequestJira = vi.fn();
const mockLlmList = vi.fn();
const mockLlmChat = vi.fn();

vi.mock("@forge/api", () => ({
  default: { asApp: () => ({ requestJira: mockRequestJira }) },
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, s, i) => acc + s + String(values[i] ?? ""), ""),
}));

vi.mock("@forge/llm", () => ({
  list: mockLlmList,
  chat: mockLlmChat,
}));

vi.mock("@forge/events", () => ({
  Queue: class {
    constructor(private readonly params: { key: string }) {}
    async push(event: { body: unknown }) {
      pushes.push({ key: this.params.key, body: event.body });
      return { jobId: "job-1" };
    }
  },
}));

const {
  onIssueEvent,
  onCommentEvent,
  guardConsumer,
  captureConsumer,
  adfToText,
  GUARD_QUEUE,
  CAPTURE_QUEUE,
} = await import("./triggers");

beforeEach(() => {
  pushes.length = 0;
  mockRequestJira.mockReset();
  mockLlmList.mockReset();
  mockLlmChat.mockReset();
});

describe("issue trigger", () => {
  test("queues a guard job with the fields the update touched", async () => {
    await onIssueEvent({
      eventType: "avi:jira:updated:issue",
      issue: { key: "PREC-1" },
      changelog: { items: [{ field: "description" }, { field: "Component" }] },
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({
      key: GUARD_QUEUE,
      body: {
        issueKey: "PREC-1",
        eventType: "avi:jira:updated:issue",
        changedFields: ["description", "Component"],
      },
    });
  });

  test("ignores events the app caused itself", async () => {
    await onIssueEvent({ selfGenerated: true, issue: { key: "PREC-1" } });
    expect(pushes).toHaveLength(0);
  });

  test("ignores events without an issue key", async () => {
    await onIssueEvent({ eventType: "avi:jira:created:issue" });
    expect(pushes).toHaveLength(0);
  });
});

describe("comment trigger", () => {
  test("queues a capture job with the comment id", async () => {
    await onCommentEvent({ issue: { key: "PREC-1" }, comment: { id: "10001" } });
    expect(pushes[0]).toMatchObject({ key: CAPTURE_QUEUE, body: { issueKey: "PREC-1", commentId: "10001" } });
  });

  test("ignores comments the app posted", async () => {
    await onCommentEvent({ selfGenerated: true, issue: { key: "PREC-1" }, comment: { id: "1" } });
    expect(pushes).toHaveLength(0);
  });
});

test("the guard consumer logs the job and how long it waited, without throwing", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await guardConsumer({
    queueName: GUARD_QUEUE,
    jobId: "job-1",
    eventId: "evt-1",
    body: {
      issueKey: "PREC-1",
      eventType: "avi:jira:updated:issue",
      changedFields: [],
      queuedAt: Date.now() - 50,
    },
  });
  const line = JSON.parse(String(log.mock.calls[0]?.[0]));
  expect(line).toMatchObject({ spike: "guard-consumer", issueKey: "PREC-1" });
  expect(line.waitedMs).toBeGreaterThanOrEqual(50);
  log.mockRestore();
});

describe("capture consumer (M1 LLM spike)", () => {
  test("extracts plain text from Jira ADF comment bodies", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "We decided " },
            { type: "text", text: "public APIs live under /v2." },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "Effective immediately." }] },
      ],
    };
    expect(adfToText(adf)).toBe("We decided public APIs live under /v2.\nEffective immediately.");
  });

  test("fetches the comment, runs Forge LLM extraction, and logs metrics without raw decision text", async () => {
    mockRequestJira.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        comments: [
          {
            id: "10000",
            body: {
              type: "doc",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "Should we version routes?" }] },
              ],
            },
          },
          {
            id: "10001",
            body: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "We decided public APIs live under /v2." }],
                },
              ],
            },
          },
        ],
      }),
    });
    mockLlmList.mockResolvedValueOnce({
      models: [
        {
          model: "claude-haiku-4-5-20251001",
          status: "active",
          class: "haiku",
          pricing: { inputCreditsPerMillionTokens: 1, outputCreditsPerMillionTokens: 5 },
        },
      ],
    });
    mockLlmChat.mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "stop",
          index: 0,
          message: {
            role: "assistant",
            content: JSON.stringify({
              statement: "All public API routes live under /v2.",
              kind: "api_convention",
              rule: { kind: "api_convention", pathMustMatch: "^/v2/", appliesToPrefix: "/" },
              scopeHints: ["project:PREC"],
              quote: "We decided public APIs live under /v2.",
              confidence: 0.92,
            }),
          },
        },
      ],
      usage: { input_tokens: 300, output_tokens: 80, total_tokens: 380 },
    });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await captureConsumer({
      queueName: CAPTURE_QUEUE,
      jobId: "job-2",
      eventId: "evt-2",
      body: { issueKey: "PREC-1", commentId: "10001", queuedAt: Date.now() - 25 },
    });

    const raw = String(log.mock.calls[0]?.[0]);
    const line = JSON.parse(raw);
    expect(line).toMatchObject({
      spike: "capture-consumer",
      issueKey: "PREC-1",
      commentId: "10001",
      llm: {
        ok: true,
        model: "claude-haiku-4-5-20251001",
        inputTokens: 300,
        outputTokens: 80,
        totalTokens: 380,
        candidate: true,
        kind: "api_convention",
        confidence: 0.92,
      },
    });
    // Never log raw decision/comment text above debug (CONVENTIONS.md).
    expect(raw).not.toContain("public APIs live under /v2");
    log.mockRestore();
  });
});
