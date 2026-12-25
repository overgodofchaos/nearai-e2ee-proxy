// The model catalog: which models this proxy is allowed to serve.
//
// Only Confidential TEE models are exposed — those whose metadata says the
// deployment runs vLLM with attestation support (the same capability check the
// SDK performs before enabling E2EE). The catalog is cached and refreshed in
// the background (stale-while-revalidate).
import { baseUrl, modelAllowlist, modelsCacheTtlMs, nearApiKey } from "./config.js";
import { httpError, isRecord } from "./utils.js";

const METADATA_PROBE_CONCURRENCY = 8;

export interface ModelEntry {
    id: string;
    [key: string]: unknown;
}

interface CatalogState {
    /** When the catalog was last refreshed (0 = never). */
    refreshedAt: number;
    /** E2EE-capable models, honoring the allowlist. */
    models: ModelEntry[];
    /** Set of E2EE-capable model ids, for fast membership checks. */
    e2eeCapable: Set<string>;
    /** E2EE-capable models that output images, for the images endpoint. */
    imageCapable: Set<string>;
    /** In-flight refresh, if any. */
    refreshing: Promise<void> | null;
}

const state: CatalogState = { refreshedAt: 0, models: [], e2eeCapable: new Set(), imageCapable: new Set(), refreshing: null };

/** Read-only view of the catalog for instant checks (e.g. /healthz). */
export const catalogState: CatalogState = state;

async function fetchJson(path: string): Promise<unknown> {
    const res = await fetch(baseUrl + path, {
        headers: { Authorization: `Bearer ${nearApiKey}` },
    });
    if (!res.ok) throw httpError(502, `GET ${path} -> HTTP ${res.status}`);
    return res.json();
}

function isModelEntry(value: unknown): value is ModelEntry {
    return isRecord(value) && typeof value.id === "string";
}

/** Run fn over items with at most `limit` running at a time. */
async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items];
    const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
        for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
            await fn(item);
        }
    });
    await Promise.all(workers);
}

/** A model is E2EE-capable when its metadata matches the SDK's own check. */
function isE2eeCapable(metadata: unknown): boolean {
    return isRecord(metadata)
        && metadata.providerType === "vllm"
        && metadata.attestationSupported === true;
}

/** True when a catalog entry declares image output (listing or metadata shape). */
function outputsImage(model: ModelEntry): boolean {
    const direct = model.output_modalities;
    if (Array.isArray(direct)) return direct.includes("image");
    const arch = model.architecture;
    if (isRecord(arch) && Array.isArray(arch.outputModalities)) return arch.outputModalities.includes("image");
    return false;
}

async function refresh(): Promise<void> {
    const listing = await fetchJson("/models");
    const all = isRecord(listing) && Array.isArray(listing.data)
        ? listing.data.filter(isModelEntry)
        : [];

    const e2eeCapable = new Set<string>();
    const imageCapable = new Set<string>();
    await mapLimit(all, METADATA_PROBE_CONCURRENCY, async (model) => {
        if (modelAllowlist.length > 0 && !modelAllowlist.includes(model.id)) return;
        try {
            const meta = await fetchJson(`/model/${encodeURIComponent(model.id)}`);
            if (isE2eeCapable(isRecord(meta) ? meta.metadata : undefined)) {
                e2eeCapable.add(model.id);
                if (outputsImage(model)) imageCapable.add(model.id);
            }
        } catch {
            // Metadata unavailable -> conservatively treat as not E2EE-capable.
        }
    });

    state.refreshedAt = Date.now();
    state.models = all.filter((m) => e2eeCapable.has(m.id));
    state.e2eeCapable = e2eeCapable;
    state.imageCapable = imageCapable;
    console.log(`[catalog] ${state.models.length}/${all.length} models are Confidential TEE (E2EE-capable), ${imageCapable.size} output images`);
}

/**
 * Current catalog. Returns instantly with cached data; kicks off a background
 * refresh when stale. The very first call waits for the initial load.
 */
export function getCatalog(): Promise<CatalogState> {
    const isStale = Date.now() - state.refreshedAt >= modelsCacheTtlMs;

    if (!state.refreshing && (state.refreshedAt === 0 || isStale)) {
        state.refreshing = refresh().finally(() => {
            state.refreshing = null;
        });
        state.refreshing.catch(() => { }); // background refresh failures are non-fatal
    }

    if (state.refreshedAt === 0 && state.refreshing) {
        return state.refreshing.then(() => state);
    }
    return Promise.resolve(state); // stale-while-revalidate
}