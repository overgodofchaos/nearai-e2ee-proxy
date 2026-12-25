// Embeddings: the E2EE v4 path for /v1/embeddings.
//
// The request body is encrypted to the attested model key and the reply is
// AEAD-authenticated by the same envelope before it is returned (shared flow
// in e2ee.ts). The gateway stores no receipt for embeddings, so the reply is
// marked `X-NEAR-Verified: e2ee` rather than `provider_tee`.
import type { ServerResponse } from "node:http";
import { getCatalog } from "./catalog.js";
import { sendE2eeJson } from "./e2ee.js";
import { sendJson } from "./http.js";
import { httpError } from "./utils.js";
import { toHttpError } from "./errors.js";
import { noteModelUse } from "./warm.js";

const ENDPOINT_PATH = "/v1/embeddings";
// baseUrl already ends with /v1, so the wire URL appends only the tail.
const WIRE_PATH = "/embeddings";

// OpenAI-compatible embeddings fields accepted by the gateway.
const ALLOWED_FIELDS = new Set(["model", "input", "encoding_format", "dimensions", "user"]);

export interface EmbeddingsRequestBody extends Record<string, unknown> {
    model: string;
}

export async function handleEmbeddings(res: ServerResponse, body: EmbeddingsRequestBody): Promise<void> {
    // Only Confidential TEE models that output embeddings are served here.
    const catalog = await getCatalog();
    if (!catalog.embeddingCapable.has(body.model)) {
        sendJson(res, 400, {
            error: {
                message: catalog.e2eeCapable.has(body.model)
                    ? `Model '${body.model}' does not output embeddings. See GET /v1/models for embedding-capable models.`
                    : `Model '${body.model}' is not a Confidential TEE model. This proxy only serves E2EE-capable models; see GET /v1/models.`,
                type: "invalid_request_error",
                code: "model_not_embedding",
            },
        });
        return;
    }

    let inner: Record<string, unknown>;
    try {
        inner = parseEmbeddingsRequest(body);
    } catch (err) {
        const error = toHttpError(err);
        sendJson(res, error.status, { error: { message: error.message, type: "invalid_request_error", code: error.code } });
        return;
    }

    // Track this model for the warm registry (kept warm between requests).
    noteModelUse(body.model);

    // Abort the upstream request if the client goes away mid-flight.
    const abort = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) abort.abort();
    });

    const startedAt = Date.now();

    // The gateway does not store receipts for embeddings, so the reply is
    // authenticated by the E2EE envelope alone (see sendE2eeJson opts).
    const completion = await sendE2eeJson(body.model, ENDPOINT_PATH, WIRE_PATH, inner, abort.signal, { verifyReceipt: false });

    const vectors = Array.isArray(completion.data) ? completion.data.length : 0;
    console.log(`[embeddings] model=${body.model} id=${completion.id} vectors=${vectors} verified=e2ee ms=${Date.now() - startedAt}`);
    sendJson(res, 200, completion, { "X-NEAR-Verified": "e2ee" });
}

/** Validate the client body and build the inner request sent inside the envelope. */
function parseEmbeddingsRequest(body: EmbeddingsRequestBody): Record<string, unknown> {
    for (const key of Object.keys(body)) {
        if (!ALLOWED_FIELDS.has(key)) {
            throw httpError(400, `Unknown field '${key}' in embeddings request`);
        }
    }

    const input = body.input;
    const valid = typeof input === "string"
        ? input.trim() !== ""
        : Array.isArray(input) && input.length > 0 && input.every((item) => typeof item === "string");
    if (!valid) {
        throw httpError(400, "Embeddings request requires a non-empty string 'input' or a non-empty array of strings");
    }

    const inner: Record<string, unknown> = { model: body.model, input };

    if (body.encoding_format !== undefined) {
        if (body.encoding_format !== "float" && body.encoding_format !== "base64") {
            throw httpError(400, "'encoding_format' must be \"float\" or \"base64\"");
        }
        inner.encoding_format = body.encoding_format;
    }
    if (body.dimensions !== undefined) {
        if (typeof body.dimensions !== "number" || !Number.isInteger(body.dimensions) || body.dimensions <= 0) {
            throw httpError(400, "'dimensions' must be a positive integer");
        }
        inner.dimensions = body.dimensions;
    }
    if (body.user !== undefined) {
        if (typeof body.user !== "string") {
            throw httpError(400, "'user' must be a string");
        }
        inner.user = body.user;
    }

    return inner;
}