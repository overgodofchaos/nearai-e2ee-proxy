// Response-receipt verification.
//
// A receipt is the provider's signature over the exact request/response bytes.
// Lookup can fail transiently (e.g. a flaky NVIDIA JWKS fetch), so every
// SDK-marked retryable error is retried; only final failures are not. We
// additionally require the receipt to be signed by the model itself
// (provider_tee), not just by the Gateway.
import {
    getSdkError,
    verifyModelResponse,
    type SigningAlgo,
    type VerifiedCompletionResult,
    type VerifiedModelAttestation,
    type VerifiedModelCompletionResult,
} from "@nearai/inference-sdk/node";
import { attestationClient, client } from "./config.js";
import { httpError, sleep } from "./utils.js";

const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 1_000;

export async function verifyReceipt(id: string): Promise<VerifiedCompletionResult> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            return await client.verifyResponse(id);
        } catch (err) {
            lastError = err;
            // Retry anything the SDK marks retryable (transient evidence/JWKS
            // fetches, transport hiccups); only final failures stop at once.
            const sdk = getSdkError(err);
            if (sdk && !sdk.retryable) throw err;
            if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS * attempt);
        }
    }
    throw lastError;
}

/** Assert the receipt came from the attested model, not just the Gateway. */
export function requireProviderTee(receipt: VerifiedCompletionResult): asserts receipt is VerifiedModelCompletionResult {
    if (receipt.signatureKind !== "provider_tee") {
        throw httpError(502, `Expected a model-signed (provider_tee) receipt, got '${receipt.signatureKind}'`);
    }
}

/**
 * Verify the receipt of a response the proxy sent itself (image generation).
 * The SDK only retains receipts for its own chat/responses/messages paths, so
 * the signature is fetched manually and checked against the exact wire bytes
 * and the verified model report selected before the request.
 */
export async function verifyManualReceipt(
    id: string,
    signingAlgo: SigningAlgo,
    attestation: VerifiedModelAttestation,
    requestBody: Uint8Array,
    responseBody: Uint8Array,
): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const signature = await attestationClient.fetchCompletionSignature({ completionId: id, signingAlgo });
            // Throws unless the signature is provider_tee, covers the exact
            // request/response bytes, and matches the selected model signer.
            verifyModelResponse({ requestBody, responseBody, signature, attestation });
            return;
        } catch (err) {
            lastError = err;
            const sdk = getSdkError(err);
            if (sdk && !sdk.retryable) throw err;
            if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS * attempt);
        }
    }
    throw lastError;
}