// Image generation: the E2EE v4 path for /v1/images/generations.
//
// The SDK client has no first-class images API, so the proxy assembles the
// flow itself: verify the model attestation, encrypt the full request body to
// the attested model key, send the envelope to the gateway, decrypt the reply
// locally, and verify the stored provider_tee receipt over the exact wire
// bytes. Nothing reaches the client before the receipt is verified.
import type { ServerResponse } from "node:http";
import { prepareE2eeV4Request } from "@nearai/inference-sdk/node";
import { baseUrl, client, nearApiKey } from "./config.js";
import { getCatalog } from "./catalog.js";
import { verifyManualReceipt } from "./verify.js";
import { withPreflightRetry } from "./retry.js";
import { sendJson } from "./http.js";
import { httpError, isRecord } from "./utils.js";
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

    // Verify the model attestation and pick its E2EE key from the verified reports.
    const attestation = await withPreflightRetry(() => client.verify(body.model), abort.signal);
    const report = attestation.models.find((m) => m.signingPublicKey !== undefined);
    if (!report?.signingPublicKey) {
        throw httpError(502, `Model '${body.model}' has no E2EE-capable attested key`);
    }

    // Encrypt the whole request body to the attested model key (E2EE v4).
    const request = new Request(`${baseUrl}${WIRE_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${nearApiKey}` },
        body: JSON.stringify(inner),
        signal: abort.signal,
    });
    const prepared = await prepareE2eeV4Request({
        request,
        modelKey: { signingAlgo: report.signer.signingAlgo, publicKey: report.signingPublicKey },
        endpointPath: ENDPOINT_PATH,
    });

    // Send the encrypted envelope, keeping the exact wire bytes for the receipt.
    const wireRequestBody = await prepared.request.text();
    const response = await fetch(`${baseUrl}${WIRE_PATH}`, {
        method: "POST",
        headers: prepared.request.headers,
        body: wireRequestBody,
        signal: abort.signal,
    });
    const wireResponseBody = new Uint8Array(await response.arrayBuffer());

    if (!response.ok) {
        throw upstreamError(response.status, wireResponseBody);
    }

    // Decrypt the authenticated inner JSON locally. The body was already read,
    // so replay it through a fresh Response for the decryptor.
    const decrypted = await prepared.decryptResponse(
        new Response(wireResponseBody, { status: response.status, headers: response.headers }),
    );
    const completion: unknown = await decrypted.json();
    if (!isRecord(completion) || typeof completion.id !== "string") {
        throw httpError(502, "Decrypted image response is missing an authenticated id");
    }

    // Verify the stored provider_tee receipt over the exact wire bytes.
    await verifyManualReceipt(
        completion.id,
        report.signer.signingAlgo,
        report,
        Buffer.from(wireRequestBody, "utf8"),
        wireResponseBody,
    );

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

/** Map a failed upstream response onto an HTTP error for the client. */
function upstreamError(status: number, body: Uint8Array): Error {
    let message = `Upstream responded HTTP ${status}`;
    try {
        const parsed: unknown = JSON.parse(Buffer.from(body).toString("utf8"));
        if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") {
            message = parsed.error.message;
        }
    } catch {
        // Keep the generic message.
    }
    // Client-fixable and rate-limit statuses pass through; the rest is ours.
    const passThrough = status === 400 || status === 404 || status === 422 || status === 429;
    return httpError(passThrough ? status : 502, message);
}