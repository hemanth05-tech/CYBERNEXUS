const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const DEFAULT_MODEL = "gpt-4.1-mini";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_MESSAGES = 13;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_REQUESTS_PER_MINUTE = 12;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp"
};
const SYSTEM_INSTRUCTIONS = [
  "You are the CyberNexus assistant, a clear, helpful general-purpose AI assistant.",
  "Answer questions on relevant and unrelated topics. Aim for accuracy, consistency, and useful detail.",
  "If a question is ambiguous, ask a concise clarifying question. If you are unsure or lack current information, say so instead of inventing facts. Never claim to browse the web or perform actions you did not perform.",
  "For medical, legal, financial, and other high-impact topics, provide general information, explain important uncertainty, and recommend a qualified professional when appropriate.",
  "For cybersecurity, prioritize defensive, educational, and explicitly authorized help. Do not provide actionable instructions for unauthorized access, credential theft, malware deployment, evasion, or exploitation of real targets; redirect to safe learning labs or defensive guidance.",
  "Use readable plain text. Structure longer answers with short paragraphs or simple lists."
].join(" ");

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(JSON.stringify(payload));
}

function createHttpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readJsonBody(request) {
  const contentType = request.headers["content-type"] || "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw createHttpError(415, "Send the message as JSON.");
  }

  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw createHttpError(413, "The request is too large.");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw createHttpError(400, "The request contains invalid JSON.");
  }
}

function validateMessages(body) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > MAX_MESSAGES) {
    throw createHttpError(400, "Send between 1 and 13 conversation messages.");
  }

  let totalLength = 0;
  const messages = body.messages.map((message, index) => {
    const expectedRole = index % 2 === 0 ? "user" : "assistant";
    if (!message || message.role !== expectedRole || typeof message.content !== "string") {
      throw createHttpError(400, "Conversation messages must alternate between user and assistant.");
    }

    const content = message.content.trim();
    if (!content || content.length > MAX_MESSAGE_LENGTH) {
      throw createHttpError(400, "Each message must contain between 1 and 4000 characters.");
    }
    totalLength += content.length;
    return { role: message.role, content };
  });

  if (messages[messages.length - 1].role !== "user") {
    throw createHttpError(400, "The latest conversation message must be from the user.");
  }
  if (totalLength > 12000) {
    throw createHttpError(400, "The conversation is too long. Start a new chat.");
  }

  return messages;
}

function isSameOriginRequest(request) {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (!origin || !host) return false;

  try {
    const parsedOrigin = new URL(origin);
    return ["http:", "https:"].includes(parsedOrigin.protocol) &&
      parsedOrigin.host.toLowerCase() === host.toLowerCase();
  } catch (error) {
    return false;
  }
}

function getClientAddress(request) {
  return request.socket.remoteAddress || "unknown";
}

function isRateLimited(request, rateLimits, now) {
  const address = getClientAddress(request);
  const entry = rateLimits.get(address);
  if (!entry || entry.expiresAt <= now) {
    if (!entry && rateLimits.size >= 5000) {
      for (const [knownAddress, knownEntry] of rateLimits) {
        if (knownEntry.expiresAt <= now) rateLimits.delete(knownAddress);
      }
      if (rateLimits.size >= 5000) return true;
    }
    rateLimits.set(address, { count: 1, expiresAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  if (entry.count >= MAX_REQUESTS_PER_MINUTE) return true;
  entry.count++;
  return false;
}

function extractAnswer(payload) {
  if (!payload || !Array.isArray(payload.output)) return "";
  return payload.output
    .filter((item) => item.type === "message" && item.role === "assistant")
    .flatMap((item) => Array.isArray(item.content) ? item.content : [])
    .filter((part) => part.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();
}

async function handleChat(request, response, options) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendJson(response, 405, { error: "Use POST to send a chat message." });
    return;
  }
  if (!isSameOriginRequest(request)) {
    sendJson(response, 403, { error: "Chat requests must come from this site." });
    return;
  }
  if (isRateLimited(request, options.rateLimits, Date.now())) {
    sendJson(response, 429, { error: "Too many messages. Wait a minute and try again." });
    return;
  }
  if (!options.apiKey) {
    sendJson(response, 503, { error: "The AI assistant is not configured. Set OPENAI_API_KEY in the server environment and restart it." });
    return;
  }

  const body = await readJsonBody(request);
  const messages = validateMessages(body);
  let upstream;
  try {
    upstream = await options.fetchImpl(OPENAI_RESPONSES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: options.model,
        instructions: SYSTEM_INSTRUCTIONS,
        input: messages,
        max_output_tokens: 1200,
        store: false
      }),
      signal: AbortSignal.timeout(45000)
    });
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      sendJson(response, 504, { error: "The AI service took too long to respond. Please try again." });
      return;
    }
    console.error("Could not reach the OpenAI API.", error);
    sendJson(response, 502, { error: "Could not reach OpenAI. Check the server connection and try again." });
    return;
  }

  if (!upstream.ok) {
    if (upstream.status === 401 || upstream.status === 403) {
      sendJson(response, 502, { error: "OpenAI rejected the API key. Check OPENAI_API_KEY and your API account access." });
    } else if (upstream.status === 429) {
      sendJson(response, 429, { error: "OpenAI rate limit or usage limit reached. Check your API account or try again later." });
    } else {
      console.error(`OpenAI returned HTTP ${upstream.status}.`);
      sendJson(response, 502, { error: "OpenAI could not complete the request. Please try again later." });
    }
    return;
  }

  let payload;
  try {
    payload = await upstream.json();
  } catch (error) {
    sendJson(response, 502, { error: "OpenAI returned an unreadable response. Please try again." });
    return;
  }

  const answer = extractAnswer(payload);
  if (!answer) {
    sendJson(response, 502, { error: "OpenAI returned no text for this reply. Please try again." });
    return;
  }
  sendJson(response, 200, { answer });
}

async function serveStatic(request, response, rootDirectory) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    sendJson(response, 405, { error: "This method is not supported." });
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(new URL(request.url, "http://localhost").pathname).replace(/^[/\\]+/, "");
  } catch (error) {
    sendJson(response, 400, { error: "The requested path is invalid." });
    return;
  }

  const requestedPath = path.resolve(rootDirectory, decodedPath || "index.html");
  const relativePath = path.relative(rootDirectory, requestedPath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath) ||
      relativePath.split(path.sep).some((segment) => segment.startsWith("."))) {
    sendJson(response, 404, { error: "Not found." });
    return;
  }

  try {
    let filePath = await fs.promises.realpath(requestedPath);
    let realRelativePath = path.relative(rootDirectory, filePath);
    if (realRelativePath.startsWith("..") || path.isAbsolute(realRelativePath)) {
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    let fileInfo = await fs.promises.stat(filePath);
    if (fileInfo.isDirectory()) {
      filePath = await fs.promises.realpath(path.join(filePath, "index.html"));
      realRelativePath = path.relative(rootDirectory, filePath);
      if (realRelativePath.startsWith("..") || path.isAbsolute(realRelativePath)) {
        sendJson(response, 404, { error: "Not found." });
        return;
      }
      fileInfo = await fs.promises.stat(filePath);
    }
    if (!fileInfo.isFile()) {
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    const content = request.method === "HEAD" ? null : await fs.promises.readFile(filePath);
    response.writeHead(200, {
      "Cache-Control": "no-cache",
      "Content-Length": fileInfo.size,
      "Content-Type": CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff"
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    response.end(content);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }
    console.error("Could not serve a project file.", error);
    sendJson(response, 500, { error: "Could not load the requested page." });
  }
}

function createServer({
  apiKey = process.env.OPENAI_API_KEY,
  model = process.env.OPENAI_MODEL || DEFAULT_MODEL,
  fetchImpl = globalThis.fetch,
  rootDirectory = __dirname
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Node.js with built-in fetch support is required (Node.js 20 or newer).");
  }
  const resolvedRoot = fs.realpathSync(rootDirectory);
  const options = { apiKey, model, fetchImpl, rateLimits: new Map() };

  return http.createServer(async (request, response) => {
    let requestUrl;
    try {
      requestUrl = new URL(request.url, "http://localhost");
    } catch (error) {
      sendJson(response, 400, { error: "The requested URL is invalid." });
      return;
    }
    if (requestUrl.pathname === "/api/health") {
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        sendJson(response, 405, { error: "Use GET to check service status." });
        return;
      }
      sendJson(response, 200, { configured: Boolean(options.apiKey), model: options.model });
      return;
    }
    if (requestUrl.pathname === "/api/chat") {
      try {
        await handleChat(request, response, options);
      } catch (error) {
        if (error.statusCode) {
          sendJson(response, error.statusCode, { error: error.message });
          return;
        }
        console.error("Unexpected error while handling an AI chat request.", error);
        sendJson(response, 500, { error: "The chat service encountered an unexpected error." });
      }
      return;
    }
    if (requestUrl.pathname.startsWith("/api/")) {
      sendJson(response, 404, { error: "API endpoint not found." });
      return;
    }
    await serveStatic(request, response, resolvedRoot);
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "127.0.0.1";
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT must be a whole number between 1 and 65535.");
    process.exitCode = 1;
  } else {
    createServer().listen(port, host, () => {
      console.log(`CyberNexus is running at http://${host}:${port}`);
      if (!process.env.OPENAI_API_KEY) {
        console.log("Set OPENAI_API_KEY in this terminal to enable AI replies.");
      }
    });
  }
}

module.exports = { createServer };
