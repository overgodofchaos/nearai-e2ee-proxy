// All environment-driven settings live here, validated once at startup.
import {
    AttestationClient,
    InferenceClient,
    type InferenceClientOptions,
} from "@nearai/inference-sdk/node";

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        console.error(`${name} is required`);
        process.exit(1);
    }
    return value;
}

function numberEnv(name: string, fallback: number): number {
    const parsed = Number(process.env[name] ?? String(fallback));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const nearApiKey = requireEnv("NEARAI_API_KEY");
export const baseUrl = (process.env.NEAR_BASE_URL ?? "https://cloud-api.near.ai/v1").replace(/\/+$/, "");
export const port = numberEnv("PORT", 8000);
export const host = process.env.HOST ?? "0.0.0.0";
export const proxyApiKey = process.env.PROXY_API_KEY ?? "";

// When set, only models whose Intel TDX TCB status is "UpToDate" are accepted.
const strictTcb = process.env.STRICT_TCB === "true";

// Comma-separated list of model ids the catalog may expose; empty means "all".
export const modelAllowlist = (process.env.MODEL_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// Comma-separated list of models kept warm (attestation pre-verified) at
// startup and on a timer; empty means only recently used models are warmed.
export const warmModels = (process.env.WARM_MODELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// How often warm models get a fresh attestation session.
export const warmIntervalMs = numberEnv("WARM_INTERVAL_MS", 900_000); // 15 min

export const modelsCacheTtlMs = numberEnv("MODELS_CACHE_TTL_MS", 600_000);
export const maxBodyBytes = numberEnv("MAX_BODY_BYTES", 32 * 1024 * 1024);
export const preflightRetryBudgetMs = numberEnv("PREFLIGHT_RETRY_BUDGET_MS", 60_000);

export type VerifyStreamMode = "receipt-after" | "receipt-before";

// "receipt-after": stream chunks to the client immediately, verify at the end.
// "receipt-before": buffer all chunks, verify, then flush them.
const verifyStreamMode = process.env.VERIFY_STREAM_MODE ?? "receipt-after";
if (verifyStreamMode !== "receipt-after" && verifyStreamMode !== "receipt-before") {
    console.error("VERIFY_STREAM_MODE must be 'receipt-after' or 'receipt-before'");
    process.exit(1);
}
export const verifyStream: VerifyStreamMode = verifyStreamMode;

// The SDK verifies Gateway + model attestation (Intel TDX + NVIDIA GPU evidence),
// pins Gateway TLS to the attested key, encrypts the whole request body to the
// attested model key (E2EE v4 default since 0.4.0) and decrypts replies locally.
const tcbPolicy = strictTcb ? { policy: { acceptedTcbStatuses: ["UpToDate"] as const } } : undefined;

const clientOptions: InferenceClientOptions = {
    baseUrl,
    apiKey: nearApiKey,
    e2ee: true,
    gatewayVerification: tcbPolicy,
    modelVerification: tcbPolicy,
};

export const client = new InferenceClient(clientOptions);

// Standalone Cloud API client for signature lookups on responses the proxy
// sends itself (image generation), which the InferenceClient does not retain.
export const attestationClient = new AttestationClient({ apiKey: nearApiKey });