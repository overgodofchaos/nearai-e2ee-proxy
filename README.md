# nearai-e2ee-proxy

A local OpenAI-compatible proxy for [NEAR.AI](https://near.ai) confidential inference. It verifies the enclave's hardware attestation, encrypts every request end-to-end (E2EE v4) to the attested model key, and checks the signed receipt on each response - NEAR.AI never sees your prompts. Only Confidential TEE models are exposed. Models whose dedicated gateway endpoints are not covered by E2EE v4 - audio transcription and privacy classification (`openai/whisper-large-v3`, `openai/privacy-filter`) - are kept out of the catalog.

## Quick start
```shell
curl -fsSLO https://raw.githubusercontent.com/overgodofchaos/nearai-e2ee-proxy/latest/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/overgodofchaos/nearai-e2ee-proxy/latest/.env.example
cp .env.example .env    # set NEARAI_API_KEY and PROXY_API_KEY
docker compose up -d
```

Docker
```yaml
services:
  nearai-e2ee-proxy:
    image: ghcr.io/overgodofchaos/nearai-e2ee-proxy:latest
    ports:
      - "${OUT_HOST:-0.0.0.0}:${OUT_PORT:-8000}:${PORT:-8000}"
    environment:
      NEARAI_API_KEY: ${NEARAI_API_KEY:?set NEARAI_API_KEY in .env}
      PROXY_API_KEY: ${PROXY_API_KEY:-}
      STRICT_TCB: ${STRICT_TCB:-false}
      VERIFY_STREAM_MODE: ${VERIFY_STREAM_MODE:-receipt-after}
      MODEL_ALLOWLIST: ${MODEL_ALLOWLIST:-}
      WARM_MODELS: ${WARM_MODELS:-}
      WARM_INTERVAL_MS: ${WARM_INTERVAL_MS:-900000}
      PREFLIGHT_RETRY_BUDGET_MS: ${PREFLIGHT_RETRY_BUDGET_MS:-60000}
    restart: unless-stopped
    stop_grace_period: 10s
    init: true
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
```

## Chat completions

`POST /v1/chat/completions` is the core endpoint: the request body is encrypted to the attested model key and the `provider_tee` receipt is verified before the reply is returned. Streaming (`stream: true`) is supported. The full OpenAI chat body is forwarded as-is; only `model` is gated locally. All Confidential TEE models are listed in `GET /v1/models`.

```shell
curl http://127.0.0.1:8000/v1/chat/completions \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen/Qwen3.8-27B",
    "messages": [
      { "role": "user", "content": "What is confidential computing?" }
    ]
  }'
```

The response carries the completion and an `X-NEAR-Verified: provider_tee` header.

## Image generation

`POST /v1/images/generations` is proxied with the same guarantees: the request body is encrypted to the attested model key and the `provider_tee` receipt is verified before the reply is returned. Image-capable models (e.g. `black-forest-labs/FLUX.2-klein-4B`) are listed in `GET /v1/models`.

```shell
curl http://127.0.0.1:8000/v1/images/generations \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "black-forest-labs/FLUX.2-klein-4B",
    "prompt": "A mountain lake at sunrise",
    "n": 1,
    "size": "1024x1024"
  }'
```

Supported fields: `model`, `prompt`, `n` (1-10), `size` (WxH), `quality` (`standard`|`hd`), `seed`. `response_format` is forced to `b64_json` - the only format verifiable models produce. The response carries the generated images in `data[].b64_json` and an `X-NEAR-Verified: provider_tee` header.

## Embeddings

`POST /v1/embeddings` is proxied with E2EE v4: the request body is encrypted to the attested model key and the reply is AEAD-authenticated by the same envelope. The gateway stores no receipt for embeddings, so the response carries `X-NEAR-Verified: e2ee` rather than `provider_tee`. Embedding-capable models (e.g. `Qwen/Qwen3-Embedding-0.6B`) are listed in `GET /v1/models`.

```shell
curl http://127.0.0.1:8000/v1/embeddings \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen/Qwen3-Embedding-0.6B",
    "input": "A mountain lake at sunrise"
  }'
```

Supported fields: `model`, `input` (a string or an array of strings), `encoding_format` (`float`|`base64`), `dimensions` (positive integer, only for Matryoshka-capable models), `user`.

## Reranking

`POST /v1/rerank` is proxied with the same E2EE v4 guarantees and, like embeddings, is marked `X-NEAR-Verified: e2ee` (the gateway stores no rerank receipt). The only rerank-capable model is `Qwen/Qwen3-Reranker-0.6B`.

```shell
curl http://127.0.0.1:8000/v1/rerank \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen/Qwen3-Reranker-0.6B",
    "query": "What is confidential computing?",
    "documents": [
      "Processing data inside a trusted execution environment.",
      "A guide to mountain lakes."
    ],
    "top_n": 1
  }'
```

Supported fields: `model`, `query`, `documents` (a non-empty array of strings), `top_n` (integer >= 0), `return_documents` (boolean).