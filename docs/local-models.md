# Local models on tessera-code

How tessera is tuned for a model running on this machine (Ollama, LM Studio, llama.cpp, LiteRT-LM, vLLM — any
OpenAI-compatible endpoint), and what you can turn yourself.

## What tessera already does for a local model

- **Small prefill.** The built-in system prompt is ~4.2k characters (~1.0k tokens), and the repo map is cut at
  ~1.7k tokens. Every byte is re-read by the GPU on each request — a local model has no server prompt cache.
- **Session-stable prompt prefix.** The system prompt is built once per session and never changes after that
  (no per-turn timestamps; git status is sampled once). The conversation history is append-only during a turn.
  A server that caches its prompt (llama.cpp, LM Studio, vLLM) therefore re-reads only the new tail each turn —
  locked by `tests/prefix-stability.test.ts`.
- **No extra model call for session titles on a local model.** Local sessions are named from the prompt's first
  words. Cloud models get a real generated title.
- **Tool output is capped** (2 MB captured, previews cut), so one command cannot flood a small context window.
- **Compaction reacts to the real window.** The limit is clamped to 95% of the model's own window, compaction
  triggers at 92%, and old tool results are cleared for free before any summary is bought.

## What to set yourself

- **`"contextLimit"`**: leave it at a large number and tessera clamps to the model's window; if the catalog or
  your `providers` entry does not state one (e.g. a raw OpenAI-compatible endpoint), set it to the real context
  size so compaction triggers at the right time.
- **Thinking level** (`ctrl+t`, `/think`): sent explicitly as `reasoning_effort`. tessera's levels are
  `low / medium / high`; models with their own menu get snapped onto it — Qwen4 accepts exactly
  `xhigh / high / low / off`, so its `medium` request is sent as `high` and "off" as `off`. The bottom bar still
  shows the level you picked.
- **`"titles": false`** in `~/.tessera-code/config.json` skips the title generation call on every provider.
- **`/system-prompt off`** sends only the environment data (a few hundred bytes) — the most drastic prefill cut,
  at the cost of the working rules.

## Connecting a local server

```sh
# built-ins, no key needed
/model ollama/<model>          # or: /model lmstudio/<model>

# any other endpoint (LiteRT-LM, vLLM, a gateway): a custom provider in config.json
"providers": { "tessera": { "baseURL": "http://127.0.0.1:8090/v1", "models": ["qwen4-35b-a3b"] } }
# then: /model tessera/qwen4-35b-a3b
```

A local model's own `/models` list is used automatically; entries under `"models"` add to it or set its limits.

## Streaming trouble

Some local servers drop the streamed deltas while still sending the role chunks (observed on a LiteRT-LM build):
the request looks hung, then finishes empty. Non-streaming works — see `docs/remote-control.md` for the
shape of a stream-synthesizing proxy (a small Node server that turns `stream: true` into one non-streaming
request and emits normal SSE), pointing the provider's `baseURL` at it.
