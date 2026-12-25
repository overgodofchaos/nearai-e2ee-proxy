// Shared E2EE v4 flow for JSON gateway endpoints (images, embeddings, rerank).
//
// The SDK client only keeps receipts for its own chat/responses/messages
// paths, so for every other endpoint the proxy assembles the flow itself:
// verify the model attestation, encrypt the full request body to the
// attested model key, send the envelope to the gateway, decrypt the reply
// locally, and verify the stored provider_tee receipt over the exact wire
// bytes. Nothing reaches the client before the receipt is verified.
import { prepareE2eeV4Request, type E2eeV4EndpointPath } from "@nearai/inference-sdk/node";
import { baseUrl, client, nearApiKey } from "./config.js";
import { verifyManualReceipt } from "./verify.js";
import { withPreflightRetry } from "./retry.js";
import { httpError, isRecord } from "./utils.js";

/**
 * Send one JSON request through the E2EE v4 envelope and verify its receipt.
 *
 * @param model      Model id the request is routed to.
 * @param endpointPath Gateway route the envelope is bound to (e.g. /v1/rerank).
 * @param wirePath   Path appended to baseUrl for the actual HTTP call
 *                   (baseUrl already ends with /v1, so only the tail).
 * @param inner      The plaintext request body encrypted into the envelope.
 * @param opts       verifyReceipt: check the stored provider_tee receipt over
 *                   the exact wire bytes. The gateway currently stores
 *                   receipts only for chat and image completions; for
 *                   embeddings/rerank the E2EE envelope itself (AEAD against
 *                   the attested enclave key) is the strongest available
 *                   guarantee, so pass false and mark the reply `e2ee`.
 * @returns The decrypted response object (carries the authenticated `id`).
 */
export async function sendE2eeJson(
    model: string,
    endpointPath: E2eeV4EndpointPath,
    wirePath: string,
    inner: Record<string, unknown>,
    signal: AbortSignal,
    opts: { verifyReceipt?: boolean } = {},
): Promise<Record<string, unknown>> {
    // Verify the model attestation and pick its E2EE key from the verified reports.
    const attestation = await withPreflightRetry(() => client.verify(model), signal);
    const report = attestation.models.find((m) => m.signingPublicKey !== undefined);
    if (!report?.signingPublicKey) {
        throw httpError(502, `Model '${model}' has no E2EE-capable attested key`);
    }

    // Encrypt the whole request body to the attested model key (E2EE v4).
    const request = new Request(`${baseUrl}${wirePath}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${nearApiKey}` },
        body: JSON.stringify(inner),
        signal,
    });
    const prepared = await prepareE2eeV4Request({
        request,
        modelKey: { signingAlgo: report.signer.signingAlgo, publicKey: report.signingPublicKey },
        endpointPath,
    });

    // Send the encrypted envelope, keeping the exact wire bytes for the receipt.
    const wireRequestBody = await prepared.request.text();
    const response = await fetch(`${baseUrl}${wirePath}`, {
        method: "POST",
        headers: prepared.request.headers,
        body: wireRequestBody,
        signal,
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
        throw httpError(502, "Decrypted response is missing an authenticated id");
    }

    // Verify the stored provider_tee receipt over the exact wire bytes
    // (skipped for endpoints whose responses the gateway does not sign).
    if (opts.verifyReceipt !== false) {
        await verifyManualReceipt(
            completion.id,
            report.signer.signingAlgo,
            report,
            Buffer.from(wireRequestBody, "utf8"),
            wireResponseBody,
        );
    }

    return completion;
}

/** Map a failed upstream response onto an HTTP error for the client. */
export function upstreamError(status: number, body: Uint8Array): Error {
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