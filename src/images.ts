// Image generation: the E2EE v4 path for /v1/images/generations.
//
// The SDK client has no first-class images API, so the request goes through
// the shared E2EE v4 flow (see e2ee.ts): the full body is encrypted to the
// attested model key and the provider_tee receipt is verified over the exact
// wire bytes before anything reaches the client.
import type { ServerResponse } from "node:http";
import { getCatalog } from "./catalog.js";
import { sendE2eeJson } from "./e2ee.js";
import { sendJson } from "./http.js";
import { httpError } from "./utils.js";
import { toHttpError } from "./errors.js";
import { noteModelUse } from "./warm.js";

const ENDPOINT_PATH = "/v1/images/generations";
// baseUrl already ends with /v1, so the wire URL appends only the tail.
const WIRE_PATH = "/images/generations";

// OpenAI-compatible image generation fields accepted by the gateway.
const ALLOWED_FIELDS = new Set(["model", "prompt", "n", "size", "quality", "response_format", "seed"]);

export interface ImageRequestBody extends Record<string, unknown> {
    model: string;
}

export async function handleImageGenerations(res: ServerResponse, body: ImageRequestBody): Promise<void> {
    // Only Confidential TEE models that output images are served here.
    const catalog = await getCatalog();
    if (!catalog.imageCapable.has(body.model)) {
        sendJson(res, 400, {
            error: {
                message: catalog.e2eeCapable.has(body.model)
                    ? `Model '${body.model}' does not output images. See GET /v1/models for image-capable models.`
                    : `Model '${body.model}' is not a Confidential TEE model. This proxy only serves E2EE-capable models; see GET /v1/models.`,
                type: "invalid_request_error",
                code: "model_not_image",
            },
        });
        return;
    }

    let inner: Record<string, unknown>;
    try {
        inner = parseImageRequest(body);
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

    // Encrypt, send, decrypt and verify the receipt in one shared step.
    const completion = await sendE2eeJson(body.model, ENDPOINT_PATH, WIRE_PATH, inner, abort.signal);

    const images = Array.isArray(completion.data) ? completion.data.length : 0;
    console.log(`[images] model=${body.model} id=${completion.id} images=${images} verified=provider_tee ms=${Date.now() - startedAt}`);
    sendJson(res, 200, completion, { "X-NEAR-Verified": "provider_tee" });
}

/** Validate the client body and build the inner request sent inside the envelope. */
function parseImageRequest(body: ImageRequestBody): Record<string, unknown> {
    for (const key of Object.keys(body)) {
        if (!ALLOWED_FIELDS.has(key)) {
            throw httpError(400, `Unknown field '${key}' in image generation request`);
        }
    }
    if (typeof body.prompt !== "string" || body.prompt.trim() === "") {
        throw httpError(400, "Image generation request requires a non-empty string 'prompt'");
    }

    const inner: Record<string, unknown> = { model: body.model, prompt: body.prompt };

    if (body.n !== undefined) {
        if (typeof body.n !== "number" || !Number.isInteger(body.n) || body.n < 1 || body.n > 10) {
            throw httpError(400, "'n' must be an integer between 1 and 10");
        }
        inner.n = body.n;
    }
    if (body.size !== undefined) {
        if (typeof body.size !== "string" || body.size === "") {
            throw httpError(400, "'size' must be a non-empty string in WxH format (e.g. \"1024x1024\")");
        }
        inner.size = body.size;
    }
    if (body.quality !== undefined) {
        if (body.quality !== "standard" && body.quality !== "hd") {
            throw httpError(400, "'quality' must be \"standard\" or \"hd\"");
        }
        inner.quality = body.quality;
    }
    if (body.response_format !== undefined && body.response_format !== "b64_json") {
        throw httpError(400, "Only response_format \"b64_json\" is supported for verifiable image models");
    }
    // Verifiable models only produce base64 images; force the format.
    inner.response_format = "b64_json";
    if (body.seed !== undefined) {
        if (typeof body.seed !== "number" || !Number.isInteger(body.seed)) {
            throw httpError(400, "'seed' must be an integer");
        }
        inner.seed = body.seed;
    }

    return inner;
}