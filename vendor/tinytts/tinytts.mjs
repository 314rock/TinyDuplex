// Modified by TinyDuplex for streaming and per-phrase diagnostics.
import { normalizeSynthesisOptions } from "./runtime.mjs";
import { IncrementalSegmenter } from "./segmenter.mjs";
import { resolveProfile } from "./profiles.mjs";

export { AudioStreamPlayer, joinAudioChunks } from "./player.mjs";
export { IncrementalSegmenter } from "./segmenter.mjs";
export {
    PROFILES,
    MODEL_REPO,
    MODEL_REVISION,
    DEFAULT_MODEL_BASE_URL,
    resolveProfile,
} from "./profiles.mjs";
export { DEFAULT_CACHE_NAME, isProfileCached, clearModelCache } from "./cache.mjs";

const simdOptions = ["auto", "simd128", "relaxed-simd"];

function createAbortError() {
    return new DOMException("The tinyTTS operation was aborted.", "AbortError");
}

function reviveError(data) {
    if (data.errorName === "AbortError") {
        return new DOMException(data.error || "Aborted", "AbortError");
    }
    return new Error(data.error);
}

function isIterableInput(value) {
    return value != null
        && typeof value !== "string"
        && (typeof value[Symbol.asyncIterator] === "function" || typeof value[Symbol.iterator] === "function");
}

export class TinyTTS {
    #worker;
    #pending = new Map();
    #nextId = 0;
    #config;

    constructor({
        simd = "auto",
        wasmBaseUrl = new URL("./assets/", import.meta.url),
        workerUrl,
    } = {}) {
        if (!simdOptions.includes(simd)) throw new TypeError("Unknown WebAssembly build preference.");
        if (typeof Worker !== "function") {
            throw new Error("Web Workers are required to run TinyTTS in this environment.");
        }
        const base = new URL(wasmBaseUrl, globalThis.location?.href ?? import.meta.url);
        if (!base.pathname.endsWith("/")) base.pathname += "/";
        this.#config = {
            simd,
            urls: {
                simd128: new URL("tinytts-simd128.wasm", base).href,
                "relaxed-simd": new URL("tinytts-relaxed-simd.wasm", base).href,
            },
        };
        this.#worker = workerUrl
            ? new Worker(new URL(workerUrl, globalThis.location?.href ?? import.meta.url), { type: "module" })
            : new Worker(new URL("./worker.mjs", import.meta.url), { type: "module" });
        this.#worker.addEventListener("message", ({ data }) => {
            const request = this.#pending.get(data.id);
            if (!request) return;
            if (data.progress) {
                request.onProgress?.(data.progress);
                return;
            }
            this.#pending.delete(data.id);
            if ("error" in data) request.reject(reviveError(data));
            else request.resolve(data.result);
        });
        this.#worker.addEventListener("error", (event) => {
            this.#close(new Error(event.message || "The tinyTTS worker could not run."));
        });
        this.#worker.addEventListener("messageerror", () => {
            this.#close(new Error("Could not read the tinyTTS worker response."));
        });
    }

    #send(type, fields, onProgress) {
        if (!this.#worker) {
            return { id: 0, promise: Promise.reject(new Error("The tinyTTS worker is closed.")) };
        }
        const id = ++this.#nextId;
        const promise = new Promise((resolve, reject) => {
            this.#pending.set(id, { resolve, reject, onProgress });
            try {
                this.#worker.postMessage({ type, id, ...fields });
            } catch (error) {
                this.#pending.delete(id);
                reject(error);
            }
        });
        return { id, promise };
    }

    #cancel(targetId) {
        try {
            this.#worker?.postMessage({ type: "cancel", targetId });
        } catch {
            // Worker already closed.
        }
    }

    async load(source, { onProgress, signal, cache = false, cacheKey, cacheName, mode } = {}) {
        if (signal?.aborted) throw createAbortError();
        if (!(source instanceof Blob)) {
            const info = typeof source === "string" || source instanceof URL ? { url: source } : source;
            if (!(typeof info?.url === "string" || info?.url instanceof URL)) {
                throw new TypeError("Choose a model file or an ST3 URL.");
            }
            const resolvedUrl = new URL(info.url, globalThis.location?.href ?? import.meta.url).href;
            source = {
                url: resolvedUrl,
                byteLength: info.byteLength,
                cache: Boolean(cache),
                cacheKey: cacheKey ?? resolvedUrl,
                cacheName,
            };
        }
        const config = mode ? { ...this.#config, initialMode: mode } : this.#config;
        const { id, promise } = this.#send("load", { source, config }, onProgress);
        if (!signal) return promise;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                this.#cancel(id);
                const pending = this.#pending.get(id);
                if (pending) {
                    this.#pending.delete(id);
                    reject(createAbortError());
                }
            };
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            promise.then(
                (value) => {
                    signal.removeEventListener("abort", onAbort);
                    resolve(value);
                },
                (error) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(error);
                },
            );
        });
    }

    async loadProfile(profileId, { onProgress, signal, cache = true, cacheName, baseUrl, mode } = {}) {
        const profile = resolveProfile(profileId, { baseUrl });
        const result = await this.load(
            { url: profile.url, byteLength: profile.bytes },
            { onProgress, signal, cache, cacheKey: profile.cacheKey, cacheName, mode },
        );
        return { ...result, profile: profile.id };
    }

    async synthesize(text, options = {}) {
        if (typeof text !== "string" || !text.trim() || text.includes("\0")) {
            throw new TypeError("Provide non-empty text without null characters.");
        }
        const normalized = normalizeSynthesisOptions(options);
        const start = performance.now();
        const result = await this.#send("synthesize", { text, options: normalized }).promise;
        return { ...result, requestMs: performance.now() - start };
    }

    async *synthesizeStream(input, options = {}) {
        const { signal, maxQueuedChunks = 4, onFirstAudioStage, onChunkSynthesized, ...synthOptions } = options ?? {};
        if (!Number.isInteger(maxQueuedChunks) || maxQueuedChunks < 1 || maxQueuedChunks > 32) {
            throw new TypeError("maxQueuedChunks must be an integer between 1 and 32.");
        }
        const isIncremental = isIterableInput(input);
        if (!isIncremental) {
            if (typeof input !== "string" || !input.trim() || input.includes("\0")) {
                throw new TypeError("Provide non-empty text or a string (async) iterable.");
            }
        }
        const normalized = normalizeSynthesisOptions(synthOptions);
        if (signal?.aborted) throw createAbortError();

        const startedAt = performance.now();
        const streamId = ++this.#nextId;
        let streamClosed = false;
        let aborted = false;
        let producerDone = !isIncremental;
        let workerHasText = !isIncremental;
        let pullDone = false;
        let failure = null;
        let pendingPushes = 0;
        let firstChunkTtfaMs = null;
        let firstPhrase = false;
        const pushedMeta = isIncremental ? [] : [{ text: input, readyAt: startedAt }];
        const markFirstPhrase = () => {
            if (firstPhrase) return;
            firstPhrase = true;
            onFirstAudioStage?.("phrase_ready", performance.now());
        };

        const pcmQueue = [];
        let wakeConsumer = null;
        let wakePuller = null;
        let wakeProducer = null;
        const notify = (ref) => { if (ref) ref(); };
        const waitFor = (setter) => new Promise((resolve) => { setter(resolve); });

        const closeStreamOnce = () => {
            if (streamClosed) return;
            streamClosed = true;
            this.#cancel(streamId);
            this.#send("stream-close", { streamId }).promise.catch(() => {});
        };

        const onAbort = () => {
            aborted = true;
            // The worker queues this after stream-start even if its reply has not arrived.
            closeStreamOnce();
            notify(wakeConsumer); wakeConsumer = null;
            notify(wakePuller); wakePuller = null;
            notify(wakeProducer); wakeProducer = null;
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        let iterator = null;
        try {
            if (!isIncremental) markFirstPhrase();
            await this.#send("stream-start", {
                streamId,
                text: isIncremental ? null : input,
                options: normalized,
            }).promise;
            if (aborted) throw createAbortError();

            const feedInput = isIncremental ? (async () => {
                const segmenter = new IncrementalSegmenter({ language: normalized.language });
                const getIter = input[Symbol.asyncIterator] ?? input[Symbol.iterator];
                iterator = getIter.call(input);
                let pushedAny = false;
                try {
                    while (!aborted && !failure) {
                        const step = await iterator.next();
                        if (aborted || failure) break;
                        if (step.done) break;
                        const delta = step.value;
                        if (typeof delta !== "string" || delta.includes("\0")) {
                            throw new TypeError("Stream chunks must be strings without null characters.");
                        }
                        const segments = segmenter.push(delta);
                        for (const seg of segments) {
                            while (!aborted && !failure && pendingPushes >= 2) {
                                await waitFor((r) => { wakeProducer = r; });
                            }
                            if (aborted || failure) break;
                            markFirstPhrase();
                            const readyAt = performance.now();
                            pushedMeta.push({ text: seg, readyAt });
                            await this.#send("stream-push", { streamId, text: seg }).promise;
                            pushedAny = true;
                            workerHasText = true;
                            pendingPushes += 1;
                            notify(wakePuller); wakePuller = null;
                        }
                    }
                    if (!aborted && !failure) {
                        const tail = segmenter.flush();
                        for (const seg of tail) {
                            markFirstPhrase();
                            const readyAt = performance.now();
                            pushedMeta.push({ text: seg, readyAt });
                            await this.#send("stream-push", { streamId, text: seg }).promise;
                            pushedAny = true;
                            workerHasText = true;
                            pendingPushes += 1;
                            notify(wakePuller); wakePuller = null;
                        }
                        await this.#send("stream-finish", { streamId }).promise;
                        if (!pushedAny) {
                            throw new TypeError("Stream produced no pronounceable text.");
                        }
                    }
                } catch (error) {
                    if (!aborted) failure = error;
                } finally {
                    producerDone = true;
                    notify(wakePuller); wakePuller = null;
                    notify(wakeConsumer); wakeConsumer = null;
                }
            })() : Promise.resolve();

            const pullWorker = (async () => {
                try {
                    while (!aborted && !failure) {
                        while (!aborted && !failure && pcmQueue.length >= maxQueuedChunks) {
                            await waitFor((r) => { wakePuller = r; });
                        }
                        if (aborted || failure) break;
                        if (isIncremental && !workerHasText && !producerDone) {
                            await waitFor((r) => { wakePuller = r; });
                            continue;
                        }
                        const chunk = await this.#send("stream-next", { streamId }).promise;
                        if (aborted) {
                            if (chunk) {
                                const meta = pushedMeta.shift();
                                onChunkSynthesized?.({ ...chunk, text: meta?.text ?? "" }, meta?.readyAt ?? startedAt, performance.now());
                            }
                            break;
                        }
                        if (failure) break;
                        if (chunk === null) {
                            workerHasText = false;
                            if (pendingPushes > 0) {
                                pendingPushes = 0;
                                notify(wakeProducer); wakeProducer = null;
                            }
                            if (producerDone) break;
                            await waitFor((r) => { wakePuller = r; });
                            continue;
                        }
                        if (pendingPushes > 0) {
                            pendingPushes -= 1;
                            notify(wakeProducer); wakeProducer = null;
                        }
                        const receivedAt = performance.now();
                        const meta = pushedMeta.shift();
                        const text = meta?.text ?? "";
                        const readyAt = meta?.readyAt ?? startedAt;
                        if (firstChunkTtfaMs === null) {
                            firstChunkTtfaMs = receivedAt - startedAt;
                            const wasmStart = chunk.synthesisStartEpochMs - performance.timeOrigin;
                            onFirstAudioStage?.("wasm_start", wasmStart);
                            onFirstAudioStage?.("wasm_end", wasmStart + chunk.synthesisMs);
                            onFirstAudioStage?.("first_pcm", receivedAt);
                        }
                        const enriched = { ...chunk, text, readyAt, ttfaMs: firstChunkTtfaMs };
                        onChunkSynthesized?.(enriched, readyAt, receivedAt);
                        pcmQueue.push(enriched);
                        notify(wakeConsumer); wakeConsumer = null;
                        if (chunk.isLast) break;
                    }
                } catch (error) {
                    if (!aborted) failure = error;
                } finally {
                    pullDone = true;
                    notify(wakeProducer); wakeProducer = null;
                    notify(wakeConsumer); wakeConsumer = null;
                }
            })();

            for (;;) {
                while (pcmQueue.length === 0 && !pullDone && !aborted && !failure) {
                    await waitFor((r) => { wakeConsumer = r; });
                }
                if (aborted) throw createAbortError();
                if (pcmQueue.length > 0) {
                    const nextChunk = pcmQueue.shift();
                    notify(wakePuller); wakePuller = null;
                    yield nextChunk;
                    continue;
                }
                if (failure) throw failure;
                if (pullDone) break;
            }
            await Promise.allSettled([feedInput, pullWorker]);
            if (failure) throw failure;
        } finally {
            signal?.removeEventListener("abort", onAbort);
            aborted = true;
            notify(wakePuller); wakePuller = null;
            notify(wakeProducer); wakeProducer = null;
            closeStreamOnce();
            if (iterator && typeof iterator.return === "function") {
                Promise.resolve(iterator.return()).catch(() => {});
            }
        }
    }

    #close(error) {
        this.#worker?.terminate();
        this.#worker = undefined;
        for (const { reject } of this.#pending.values()) reject(error);
        this.#pending.clear();
    }

    dispose() {
        this.#close(new Error("The tinyTTS worker was disposed."));
    }
}
