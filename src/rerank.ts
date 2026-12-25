// Reranking: the E2EE v4 path for /v1/rerank.
//
// The request body is encrypted to the attested model key and the reply is
// AEAD-authenticated by the same envelope before it is returned (shared flow
// in e2ee.ts). The gateway stores no receipt for rerank, so the reply is
// marked `X-NEAR-Verified: e2ee` rather than `provider_tee`.
import type { ServerResponse } from "node:http";
import { getCatalog } from "./catalog.js";
import { sendE2eeJson } from "./e2ee.js";
import { sendJson } from "./http.js";
import { httpError } from "./utils.js";
import { toHttpError } from "./errors.js";
import { noteModelUse } from "./warm.js";

const ENDPOINT_PATH = "/v1/rerank";
// baseUrl already ends with /v1, so the wire URL appends only the tail.
const WIRE_PATH = "/rerank";

// Rerank fields accepted by the gateway (see the RerankRequest OpenAPI schema).
const ALLOWED_FIELDS = new Set(["model", "query", "documents", "top_n", "return_documents"]);

export interface RerankRequestBody extends Record<string, unknown> {
    model: string;
}

export async function handleRerank(res: ServerResponse, body: RerankRequestBody): Promise<void> {
    // Only the dedicated reranker models are served here.
    const catalog = await getCatalog();
    if (!catalog.rerankCapable.has(body.model)) {
        sendJson(res, 400, {
            error: {
                message: catalog.e2eeCapable.has(body.model)
                    ? `Model '${body.model}' does not serve /v1/rerank. See GET /v1/models for rerank-capable models.`
                    : `Model '${body.model}' is not a Confidential TEE model. This proxy only serves E2EE-capable models; see GET /v1/models.`,
                type: "invalid_request_error",
                code: "model_not_rerank",
            },
        });
        return;
    }

    let inner: Record<string, unknown>;
    try {
        inner = parseRerankRequest(body);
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

    // The gateway does not store receipts for rerank, so the reply is
    // authenticated by the E2EE envelope alone (see sendE2eeJson opts).
    const completion = await sendE2eeJson(body.model, ENDPOINT_PATH, WIRE_PATH, inner, abort.signal, { verifyReceipt: false });

    const results = Array.isArray(completion.results) ? completion.results.length : 0;
    console.log(`[rerank] model=${body.model} id=${completion.id} results=${results} verified=e2ee ms=${Date.now() - startedAt}`);
    sendJson(res, 200, completion, { "X-NEAR-Verified": "e2ee" });
}

/** Validate the client body and build the inner request sent inside the envelope. */
function parseRerankRequest(body: RerankRequestBody): Record<string, unknown> {
    for (const key of Object.keys(body)) {
        if (!ALLOWED_FIELDS.has(key)) {
            throw httpError(400, `Unknown field '${key}' in rerank request`);
        }
    }
    if (typeof body.query !== "string" || body.query.trim() === "") {
        throw httpError(400, "Rerank request requires a non-empty string 'query'");
    }

    const documents = body.documents;
    if (!Array.isArray(documents) || documents.length === 0 || !documents.every((doc) => typeof doc === "string")) {
        throw httpError(400, "'documents' must be a non-empty array of strings");
    }

    const inner: Record<string, unknown> = { model: body.model, query: body.query, documents };

    if (body.top_n !== undefined) {
        if (typeof body.top_n !== "number" || !Number.isInteger(body.top_n) || body.top_n < 0) {
            throw httpError(400, "'top_n' must be an integer >= 0");
        }
        inner.top_n = body.top_n;
    }
    if (body.return_documents !== undefined) {
        if (typeof body.return_documents !== "boolean") {
            throw httpError(400, "'return_documents' must be a boolean");
        }
        inner.return_documents = body.return_documents;
    }

    return inner;
}