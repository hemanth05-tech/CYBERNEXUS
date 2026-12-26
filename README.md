# CyberNexus

CyberNexus is a static cybersecurity learning site served by a small Node.js server. The server also provides the AI chat endpoint; the OpenAI API key is kept in the server environment and is never sent to the browser.

Chat messages are sent to the OpenAI API to generate replies. Conversation context is held in browser memory and is not saved by this server; requests ask OpenAI not to store responses (`store: false`). Review OpenAI's API data policies before sending sensitive information.

## Requirements

- Node.js 20 or newer
- An OpenAI API key with API access. API usage is billed separately from ChatGPT subscriptions.

## Run locally

In PowerShell, from the project folder:

```powershell
$env:OPENAI_API_KEY = "your-api-key"
node server.js
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Keep the key in the server's environment; do not put it in `script.js`, HTML, or a committed file. If you close the terminal, set the environment variable again before restarting the server.

To use a different OpenAI model, set `OPENAI_MODEL` before starting the server. The default is `gpt-4.1-mini`.

## Tests

Run the server tests with:

```powershell
node --test
```

The tests use a mocked OpenAI response and do not require a key or make external API calls.
