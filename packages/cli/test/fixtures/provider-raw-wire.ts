/**
 * Test-only raw HTTP/SSE fixtures.
 *
 * These fixtures preserve response framing and transport chunk boundaries. They
 * are deliberately separate from normalized ProviderResponse fixtures.
 */
export interface RawWireFixture {
  protocol: "openai-chat-completions";
  provenance: {
    kind: "synthetic";
    source: string;
    note: string;
  };
  request: {
    method: "POST";
    path: string;
    headers: Readonly<Record<string, string>>;
    body: Readonly<Record<string, unknown>>;
  };
  response: {
    status: number;
    statusText: string;
    headers: Readonly<Record<string, string>>;
    chunks: readonly string[];
  };
}

export function createChunkedBody(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const encoded = chunks.map((chunk) => encoder.encode(chunk));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of encoded) controller.enqueue(chunk);
      controller.close();
    },
  });
}

export function createFixtureResponse(fixture: RawWireFixture): Response {
  return new Response(createChunkedBody(fixture.response.chunks), {
    status: fixture.response.status,
    statusText: fixture.response.statusText,
    headers: fixture.response.headers,
  });
}
