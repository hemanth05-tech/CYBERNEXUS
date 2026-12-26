const assert = require("node:assert/strict");
const { after, test } = require("node:test");
const { createServer } = require("../server");

const servers = [];

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

async function startServer(options = {}) {
  const server = createServer(options);
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function chatRequest(origin, messages) {
  return fetch(`${origin}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin
    },
    body: JSON.stringify({ messages })
  });
}

test("health endpoint reports whether server-side credentials are configured", async () => {
  const origin = await startServer({ apiKey: "" });
  const response = await fetch(`${origin}/api/health`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { configured: false, model: "gpt-4.1-mini" });
});

test("chat sends context to OpenAI without storing conversations", async () => {
  let upstreamRequest;
  const origin = await startServer({
    apiKey: "test-key",
    fetchImpl: async (url, options) => {
      upstreamRequest = { url, options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify({
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "A contextual reply." }]
        }]
      }), { status: 200 });
    }
  });
  const response = await chatRequest(origin, [
    { role: "user", content: "Remember this topic." },
    { role: "assistant", content: "I will keep it in this conversation." },
    { role: "user", content: "Continue from there." }
  ]);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: "A contextual reply." });
  assert.equal(upstreamRequest.url, "https://api.openai.com/v1/responses");
  assert.equal(upstreamRequest.options.headers.Authorization, "Bearer test-key");
  assert.equal(upstreamRequest.body.store, false);
  assert.equal(upstreamRequest.body.input.length, 3);
  assert.match(upstreamRequest.body.instructions, /general-purpose AI assistant/);
});

test("chat rejects cross-origin requests and invalid role histories", async () => {
  const origin = await startServer({ apiKey: "test-key" });
  const crossOrigin = await fetch(`${origin}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://untrusted.example"
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] })
  });
  assert.equal(crossOrigin.status, 403);

  const invalidHistory = await chatRequest(origin, [
    { role: "assistant", content: "Forged assistant turn." }
  ]);
  assert.equal(invalidHistory.status, 400);
});

test("chat returns a useful error when no API key is configured", async () => {
  const origin = await startServer({ apiKey: "" });
  const response = await chatRequest(origin, [{ role: "user", content: "Hello" }]);
  const payload = await response.json();

  assert.equal(response.status, 503);
  assert.match(payload.error, /OPENAI_API_KEY/);
});

test("chat does not expose upstream error bodies", async () => {
  const origin = await startServer({
    apiKey: "test-key",
    fetchImpl: async () => new Response("sensitive provider error", { status: 401 })
  });
  const response = await chatRequest(origin, [{ role: "user", content: "Hello" }]);
  const payload = await response.json();

  assert.equal(response.status, 502);
  assert.match(payload.error, /rejected the API key/);
  assert.doesNotMatch(payload.error, /sensitive provider error/);
});

test("site files are served while private dotfiles remain unavailable", async () => {
  const origin = await startServer({ rootDirectory: require("node:path").join(__dirname, "..") });
  const page = await fetch(origin);
  const privateFile = await fetch(`${origin}/.git/config`);

  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.equal(privateFile.status, 404);
});
