import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeToneSentimentAnalyzer, heuristicToneSentiment } from "../src/services/toneSentiment";

describe("heuristicToneSentiment", () => {
  it.each([
    [10, "enthusiastic", "positive"],
    [7, "satisfied", "positive"],
    [5, "neutral", "neutral"],
    [3, "disappointed", "negative"],
    [1, "frustrated", "negative"],
  ])("maps %i stars to %s / %s", (stars, tone, sentiment) => {
    expect(heuristicToneSentiment({ text: null, stars })).toEqual({ tone, sentiment, source: "heuristic" });
  });
});

/** A stand-in for the Claude Messages API that records the request it got. */
async function fakeClaudeApi(reply: { status: number; body: unknown }) {
  const requests: Array<{ url?: string; body: any }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requests.push({ url: req.url, body: JSON.parse(raw) });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseURL: `http://127.0.0.1:${port}`, requests, close: () => server.close() };
}

describe("ClaudeToneSentimentAnalyzer", () => {
  let close = () => {};
  afterEach(() => close());

  it("asks Claude for structured labels and returns them", async () => {
    const api = await fakeClaudeApi({
      status: 200,
      body: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: '{"sentiment":"mixed","tone":"sarcastic"}' }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    });
    close = api.close;

    const analyzer = new ClaudeToneSentimentAnalyzer("test-key", "claude-opus-5-5", 5_000, { baseURL: api.baseURL });
    const result = await analyzer.analyze({ text: "Oh great, it broke again.", stars: 4 });

    expect(result).toEqual({ sentiment: "mixed", tone: "sarcastic", source: "llm" });
    const { body } = api.requests[0]!;
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.output_config.effort).toBe("low");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.fallbacks).toBe("default");
    expect(body.messages[0].content).toContain("Stars: 4/10");
    expect(body.messages[0].content).toContain("Oh great, it broke again.");
  });

  it("falls back to the star heuristic when the API fails", async () => {
    const api = await fakeClaudeApi({
      status: 500,
      body: { type: "error", error: { type: "api_error", message: "boom" } },
    });
    close = api.close;

    const analyzer = new ClaudeToneSentimentAnalyzer("test-key", "claude-opus-5-5", 5_000, {
      baseURL: api.baseURL,
      maxRetries: 0,
    });
    const result = await analyzer.analyze({ text: "Fine.", stars: 9 });
    expect(result).toEqual({ tone: "enthusiastic", sentiment: "positive", source: "heuristic" });
  });
});
