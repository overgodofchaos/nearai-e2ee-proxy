// Chat completions: the core proxy path.
//
// Non-streaming: send -> verify receipt -> reply.
// Streaming: send -> (optionally buffer) chunks -> verify receipt -> finish.
// In both cases nothing reaches the client before the receipt is verified.
import type { ServerResponse } from "node:http";
import type OpenAI from "openai"; // types only; the runtime copy ships with the SDK
import { client, verifyStream } from "./config.js";
import { getCatalog } from "./catalog.js";
import { requireProviderTee, verifyReceipt } from "./verify.js";
import { withPreflightRetry } from "./retry.js";
import { sendJson } from "./http.js";
import { httpError } from "./utils.js";
import { toHttpError } from "./errors.js";
import { noteModelUse } from "./warm.js";

type ChatCompletionChunk = OpenAI.Chat.Completions.ChatCompletionChunk;
// NonStreaming keeps `stream` optional, so `delete params.stream` stays legal.
// The streaming call re-adds `stream: true` and resolves to the streaming overload.
type ChatCreateParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

export interface ChatRequestBody extends Record<string, unknown> {
    model: string;
}

export async function handleChat(res: ServerResponse, body: ChatRequestBody): Promise<void> {
    // Only Confidential TEE models are served; everything else is rejected here.
    const catalog = await getCatalog();
    if (!catalog.e2eeCapable.has(body.model)) {
        sendJson(res, 400, {
            error: {
                message: `Model '${body.model}' is not a Confidential TEE model. This proxy only serves E2EE-capable models; see GET /v1/models.`,
                type: "invalid_request_error",
                code: "model_not_e2ee",
            },
        });
        return;
    }

    // Track this model for the warm registry (kept warm between requests).
    noteModelUse(body.model);

    // Abort the upstream request if the client goes away mid-flight.
    const abort = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) abort.abort();
    });

    // The proxy forwards the client's OpenAI-compatible body as-is; the enclave
    // validates it. Only `model` is gated locally (check above).
    const params = { ...body } as unknown as ChatCreateParams;
    const wantsStream = body.stream === true;
    delete params.stream;
    if (!wantsStream) delete params.stream_options;

    const startedAt = Date.now();

    if (wantsStream) {
        await streamChatCompletion(res, params, body.model, abort.signal, startedAt);
    } else {
        await singleChatCompletion(res, params, body.model, abort.signal, startedAt);
    }
}

async function singleChatCompletion(
    res: ServerResponse,
    params: ChatCreateParams,
    model: string,
    signal: AbortSignal,
    startedAt: number,
): Promise<void> {
    const completion = await withPreflightRetry(
        () => client.chat.completions.create({ ...params, stream: false }, { signal }),
        signal,
    );

    // Verify BEFORE returning anything.
    const receipt = await verifyReceipt(completion.id);
    requireProviderTee(receipt);

    console.log(`[chat] model=${model} id=${completion.id} verified=provider_tee ms=${Date.now() - startedAt}`);
    sendJson(res, 200, completion, { "X-NEAR-Verified": "provider_tee" });
}

async function streamChatCompletion(
    res: ServerResponse,
    params: ChatCreateParams,
    model: string,
    signal: AbortSignal,
    startedAt: number,
): Promise<void> {
    // Every chunk is AEAD-decrypted with a key derived from the ECDH secret
    // shared with the attested enclave, so forged chunks fail immediately.
    const stream = await withPreflightRetry(
        () => client.chat.completions.create({ ...params, stream: true }, { signal }),
        signal,
    );

    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
    });

    let completionId: string | undefined;
    const buffered: ChatCompletionChunk[] = [];

    for await (const chunk of stream) {
        completionId ??= chunk.id;
        if (verifyStream === "receipt-before") buffered.push(chunk);
        else res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    if (!completionId) throw httpError(502, "Upstream stream produced no chunks");

    // The receipt signs the exact wire bytes of the whole stream.
    const receipt = await verifyReceipt(completionId);
    requireProviderTee(receipt);

    if (verifyStream === "receipt-before") {
        for (const chunk of buffered) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write(": near-verified provider_tee\n\n"); // SSE comment, ignored by clients
    res.write("data: [DONE]\n\n");
    res.end();

    console.log(`[chat] model=${model} id=${completionId} stream verified=provider_tee ms=${Date.now() - startedAt}`);
}

/**
 * Unified error reply. Before headers are sent: a JSON error. Mid-stream:
 * an OpenAI-style error event followed by [DONE], then termination.
 * `label` tags the log line with the endpoint that failed (default "chat").
 */
export function failChat(res: ServerResponse, err: unknown, label = "chat"): void {
    const error = toHttpError(err);
    if (error.type !== "client_closed") {
        console.error(`[${label}] FAILED type=${error.type} code=${error.code ?? "-"} msg=${error.message}`);
    }
    if (res.destroyed || res.writableEnded) return;

    const payload = { error: { message: error.message, type: error.type, code: error.code } };
    if (res.headersSent) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
    } else {
        sendJson(res, error.status, payload);
    }
}