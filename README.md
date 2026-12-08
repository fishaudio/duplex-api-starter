# Fish Audio Duplex API Starter

A browser demo for an interruptible voice agent. Speak to a fictional diner order taker, ask about the menu, change an order, and see the resulting actions on screen.

The application uses **TypeScript**, with a **React** browser interface and a **Node.js** server. Fish Audio Duplex API handles the live voice connection; an LLM generates replies and selects tools: **Gemini** (with a Google AI Studio key or on Vertex AI) or **OpenAI** and any OpenAI-compatible endpoint.

## Run locally

You need:

- Node.js 20 or later and npm.
- A Fish Audio API key with API credit. Create one on the [API keys page](https://fish.audio/app/api-keys/). A scoped key needs the **`realtime:write`** scope; Classic keys include it.
- One LLM (see [Choose an LLM](#choose-an-llm)): a Gemini API key from Google AI Studio, an OpenAI API key or another OpenAI-compatible endpoint, or a Google Cloud project with Vertex AI access and a service account JSON file.
- A browser with microphone access.

The Duplex API costs **$1.00 per session hour**, billed per second from `session.started` until the call closes, including silence and paused listening. A session lasts at most 30 minutes, and connections that fail before `session.started` are not billed. Read more in the Fish Audio docs:

- [Duplex API guide](https://docs.fish.audio/features/duplex-api)
- [Duplex API reference (`/v1/duplex/converse`)](https://docs.fish.audio/api-reference/endpoint/websocket/duplex-api-converse)
- [Pricing and rate limits](https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits)

Copy the configuration template:

```bash
cp config.example.toml config.toml
```

Edit `config.toml` with your Fish Audio API key and the credentials of one LLM. The template explains the settings. Keep credentials on your server; `config.toml` is ignored by Git. The server refuses `/ws` and `POST /api/*` requests from pages on other sites, and sends the Fish credentials in `config.toml` only to the endpoint in `config.toml`.

Install dependencies and start development mode:

```bash
npm install
npm run dev
```

Open [localhost:5173](http://localhost:5173), select your microphone and speaker, and start a call. If configuration is missing, the setup dialog lists the fields to complete.

To serve the built application on one port:

```bash
npm run build
npm start
```

Then open [localhost:8080](http://localhost:8080).

If Fish Audio refuses or ends the call, the app shows what to fix:

| Error | Meaning |
| --- | --- |
| HTTP `401` | The API key is missing or invalid. |
| HTTP `402` | The account is out of API credit, or the key reached its spend limit. |
| HTTP `403` | The scoped API key lacks the `realtime:write` scope. |
| HTTP `429` | Your concurrency limit or server capacity is reached. Retry with backoff. |
| Close code `4002` | The key reached its spend limit during the call. Raise or reset the limit before reconnecting. |

## Choose an LLM

Set the credentials of one provider in `config.toml`. With the default `[llm] provider = "auto"`, the server uses the first provider that has credentials, in this order: `vertex_ai`, `gemini`, `openai`. A `config.toml` written before these options existed keeps using Vertex AI without changes. To choose a provider explicitly, set `provider = "gemini"`, `"openai"`, or `"vertex_ai"`.

| Provider | Credentials | Default model |
| --- | --- | --- |
| `gemini`: Gemini API (Google AI Studio) | `[gemini] api_key`, or the `GEMINI_API_KEY` environment variable | `gemini-3.8-flash` |
| `openai`: OpenAI or an OpenAI-compatible endpoint | `[openai] api_key`, or `OPENAI_API_KEY`; set `base_url` for another endpoint | `gpt-6-luna` |
| `vertex_ai`: Gemini on Vertex AI | `[vertex_ai] credentials_path` (service account JSON) | `gemini-3.8-flash` |

A key in `config.toml` takes precedence over the environment variable. `OPENAI_API_KEY` is also used for a custom `base_url`, and is sent to that endpoint.

For an OpenAI-compatible endpoint, set `base_url` and `default_model` to the endpoint's values. Examples are `https://openrouter.ai/api/v1`, `https://api.groq.com/openai/v1`, `http://localhost:8000/v1` (vLLM), and `http://localhost:11434/v1` (Ollama). A local server may not require `api_key`. The model must support streaming tool calls in Chat Completions; models that call tools only in the Responses API, such as `gpt-6.1-terra`, do not work. OpenAI reasoning models (the o-series, and gpt-5 and later) receive `reasoning_effort`, which defaults to `"none"`. Keep `"none"` for GPT-5.4 and later: it is the fastest, and Chat Completions calls tools for these models only with `"none"`. Older reasoning models do not accept `"none"`; set `"low"`, or an empty string to send nothing.

The browser lists the providers that have credentials and their models. Use **Test LLM** to time a short answer from the selected model (`POST /api/llm-ping`). The provider applies to the next call; the model can also change during a call.

## Voice selection

The demo defaults to **Clara**. Use the **Voice** dropdown for a preset, or choose **Custom…** to enter a Fish Voice Library reference ID. An empty custom ID uses the service default. Voice selection applies to the next call.

The presets use Voice Library counterparts of the Live 3 voices. The Duplex handshake sends `voice.reference_id` with the ID below, not the voice name. Set `fish_realtime.reference_id` in `config.toml` to change the startup selection; an omitted setting uses Clara, while an explicit empty string uses the service default.

| Voice | Reference ID |
| --- | --- |
| Clara | `1c8ce946e6c847e6a3b32a88cce2a1e4` |
| Nora | `ea43bb2019214265a675f69fe4bcc14e` |
| Owen | `a47bfeff3bc1493cb92a04c8fe4eb762` |
| Marco | `b905eff67d954eb7bbe0754e6e62b3ea` |
| Milo | `f022291776c7474eb71403c454142ba6` |
| Jonah | `c2bc3b0c9c7943f3a49e5b7cdb730792` |
| Harper | `95df3b76803249da8b36795a55e9a535` |
| Patricia | `c4e84d4cd97b4153bcd78560460f1c61` |
| Maddie | `90f9c20fa030430c85ddf3b6608ed1ad` |
| Ethan | `283c705d24334216964ff9ec67c6b987` |
| Tyler | `6b352181d9064977b3ec46de5cf01b39` |
| Brianna | `d50f7dccfb994c238f639be665dc325b` |

## What the demo includes

- A menu and live order screen with quantities, modifiers, and totals.
- Tools to look up menu items and add, change, remove, or confirm an order.
- Interruptible speech, a timeline of who is speaking, and an event inspector for turns, replies, and tool calls with their latency.
- Microphone and speaker selection, browser echo cancellation, and a playback buffer.
- Optional kitchen ambience, mixed on the server and lowered while the agent speaks.
- LLM provider and model selection, a connectivity test, and Vertex AI traffic-tier selection.
- A setup dialog that lists what `config.toml` still needs, and plain explanations when Fish Audio refuses or ends a call.
- The Fish Audio look, in light and dark themes, on desktop and phone widths.

The menu and prices are sample data. Order confirmation updates demo state; it does not submit a real order or take payment. Echo cancellation and response latency depend on the browser, devices, network, and selected model.

## How the conversation works

1. The browser sends microphone audio to the Node.js server.
2. The server maintains a Realtime WebSocket connection to Fish Audio.
3. When a caller pauses, the LLM can start preparing a response before the turn is final. This is called an **eager turn**. If the caller keeps talking, the request is cancelled and its HTTP stream is closed.
4. Menu and order lookups can run immediately. Tools that change an order wait until Fish commits the caller's turn, so an abandoned pause cannot create an order.
5. The LLM's text is streamed to Fish for speech, and tool results update the order screen.

Fish commits what the caller says in one of two kinds. A **turn** is said to the agent, and the LLM answers it. An **aside** is speech that was not a turn at the agent, such as a guest talking to a passenger. An aside never stops the agent. If an aside arrives while the agent is speaking, it may be someone talking over the agent; this often happens with a second voice on a speakerphone. The server holds those words until the reply finishes, then passes them to the LLM as the guest's words, after what the guest heard of the reply. The LLM can answer them or stay silent if they were not meant for the agent. If the caller starts a turn first, the held words go to the LLM with that turn. When the agent is not speaking, an aside is recorded as talk to a passenger and gets no reply of its own.

The server keeps the caller's audio clock running even during silence. After an interruption, conversation history uses the words the caller actually heard. The call closes after the farewell finishes playing, and words held over the farewell are not answered. If the guest takes another turn before the farewell ends, the agent answers it and the call stays open until the agent ends it again.

## Customize the example

Start with these files:

| File | Purpose |
| --- | --- |
| `config.example.toml` | Connection, authentication, LLM provider, model, and ambience settings. |
| `src/server/driveThru.ts` | Sample menu, order state, and business tools. Replace this for another workflow. |
| `src/server/prompts.ts` | The agent's role, ordering instructions, and spoken-text rules. |
| `src/client/App.tsx` and `src/client/components/` | Call controls, settings, order display, setup dialog, and event inspector. Colours come from the Fish Audio design tokens in `src/client/styles/tokens/`. |
| `src/server/brain.ts` | Turn handling, tool execution, and conversation history for every LLM provider. |
| `src/server/llm/` | LLM providers: Gemini (API key or Vertex AI) and OpenAI-compatible Chat Completions. Add another by implementing `LlmProvider`. |
| `src/server/heldAsides.ts` | Asides said while the agent speaks, held until its reply ends. |
| `src/server/fishRealtime.ts` | Fish Realtime protocol and continuous audio delivery. |
| `src/client/useAudioRig.ts` and `public/audio-worklets.js` | Browser capture, playback, and audio routing. |
| `src/server/ambience.ts` | Background sound mixing. Attribution is in [assets/SOURCES.md](assets/SOURCES.md). |

Read [AGENTS.md](AGENTS.md) before changing the protocol or turn-handling code. A production integration also needs application authentication, real business systems, monitoring, and testing for its workflow.

## Check changes

```bash
npm run typecheck
npm test
npm run build
```
