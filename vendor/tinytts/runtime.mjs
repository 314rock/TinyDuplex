// Modified by TinyDuplex for browser synthesis timing and streaming.
import { cachedModelFetch } from "./cache.mjs";

const backends = { float: 0, "w4a8-asym": 1, "w4a8-sym": 2 };
const validSteps = [5, 6, 8];
const maxU64 = 0xffff_ffff_ffff_ffffn;
const encoder = new TextEncoder();
const optionsBytes = 24;
const pcmViewBytes = 12;
const streamChunkBytes = 24;

function abortError() {
    return new DOMException("The tinyTTS operation was aborted.", "AbortError");
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw abortError();
}

export function normalizeSynthesisOptions({
    language = "uk",
    voice = "M1",
    mode = "float",
    steps = 8,
    speed = 1.05,
    seed = 42,
} = {}) {
    if ([language, voice].some((value) => typeof value !== "string" || !value || value.includes("\0"))) {
        throw new TypeError("Provide valid language and voice strings.");
    }
    if (typeof mode !== "string" || !Object.hasOwn(backends, mode)) {
        throw new TypeError("Unknown synthesis mode.");
    }
    if (!validSteps.includes(steps)) throw new TypeError("Choose 5, 6 or 8 denoising steps.");
    if (typeof speed !== "number" || !Number.isFinite(Math.fround(speed)) || Math.fround(speed) <= 0) {
        throw new TypeError("Provide a synthesis speed that rounds to a finite positive float32.");
    }
    let normalizedSeed;
    if (typeof seed === "number") {
        if (!Number.isSafeInteger(seed) || seed < 0) {
            throw new TypeError("Provide a non-negative safe integer or uint64 bigint seed.");
        }
        normalizedSeed = BigInt(seed);
    } else if (typeof seed === "bigint") {
        if (seed < 0n || seed > maxU64) {
            throw new TypeError("Seed bigint must be within the unsigned 64-bit integer range.");
        }
        normalizedSeed = seed;
    } else {
        throw new TypeError("Provide a non-negative safe integer or uint64 bigint seed.");
    }
    return { language, voice, mode, steps, speed, seed: normalizedSeed };
}

// One (v128) -> v128 function using swizzle or relaxed_swizzle.
function supports(opcode) {
    const body = [0, 0x20, 0, 0x20, 0, 0xfd, ...opcode, 0x0b];
    return WebAssembly.validate(Uint8Array.of(
        0, 97, 115, 109, 1, 0, 0, 0,
        1, 6, 1, 0x60, 1, 0x7b, 1, 0x7b,
        3, 2, 1, 0,
        10, body.length + 2, 1, body.length, ...body,
    ));
}

async function instantiate(url, signal) {
    throwIfAborted(signal);
    const response = await fetch(url, signal ? { signal } : undefined);
    if (!response.ok) throw new Error(`WASM request failed (HTTP ${response.status}).`);
    if (response.headers.get("Content-Type") !== "application/wasm") {
        // Static hosts can serve a valid WASM binary with a generic MIME type.
        return WebAssembly.instantiateStreaming(new Response(response.body, {
            headers: { "Content-Type": "application/wasm" },
        }));
    }
    return WebAssembly.instantiateStreaming(response);
}

async function openWasm(urls, preference, signal) {
    if (!supports([0x0e])) throw new Error("This browser does not support WebAssembly SIMD128.");
    const relaxed = supports([0x80, 0x02]);
    if (preference === "relaxed-simd" && !relaxed) {
        throw new Error("This browser does not support WebAssembly Relaxed SIMD.");
    }
    const builds = preference === "auto" ? (relaxed ? ["relaxed-simd", "simd128"] : ["simd128"]) : [preference];
    const errors = [];
    for (const simd of builds) {
        throwIfAborted(signal);
        try {
            const { instance } = await instantiate(urls[simd], signal);
            if (typeof instance.exports.tinytts_session_new_with_backend !== "function") {
                throw new Error("The WASM binary is missing the tinyTTS session API.");
            }
            return { exports: instance.exports, simd };
        } catch (error) {
            if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
                throw abortError();
            }
            errors.push(`${simd}: ${error.message}`);
        }
    }
    throw new Error(`Could not load the tinyTTS WASM build. ${errors.join(" ")}`);
}

async function openModel(source, signal) {
    throwIfAborted(signal);
    if (source instanceof Blob) {
        return { stream: source.stream(), size: source.size, fromCache: false, cacheCommit: Promise.resolve(false) };
    }
    let response;
    let fromCache = false;
    let cacheCommit = Promise.resolve(false);
    if (source.cache) {
        ({ response, fromCache, cacheCommit } = await cachedModelFetch(source.url, {
            signal,
            cacheKey: source.cacheKey ?? source.url,
            cacheName: source.cacheName,
            expectedBytes: source.byteLength,
        }));
    } else {
        response = await fetch(source.url, signal ? { signal } : undefined);
    }
    if (!response.ok || response.status === 206) {
        throw new Error(`Model request requires the full file (HTTP ${response.status}).`);
    }
    const encoding = response.headers.get("Content-Encoding");
    const size = source.byteLength ?? (
        !encoding || encoding === "identity" ? Number(response.headers.get("Content-Length")) : 0
    );
    return { stream: response.body, size, fromCache, cacheCommit };
}

function allocate(wasm, length) {
    const pointer = wasm.tinytts_alloc(length) >>> 0;
    if (!pointer) throw new Error("Could not allocate WebAssembly memory.");
    return pointer;
}

export async function streamModel(wasm, source, onProgress, signal, meta) {
    throwIfAborted(signal);
    const { stream, size, fromCache, cacheCommit } = await openModel(source, signal);
    if (meta) {
        meta.fromCache = fromCache;
        meta.cacheCommit = cacheCommit;
    }
    if (!stream) throw new Error("The model response has no readable body.");
    if (!Number.isSafeInteger(size) || size < 1 || size > 0x7fffffff) {
        await stream.cancel().catch(() => {});
        throw new Error("Provide the exact ST3 byte length or serve an uncompressed file with Content-Length.");
    }
    const reader = stream.getReader();
    let pointer = 0;
    const onAbort = () => {
        reader.cancel(abortError()).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        throwIfAborted(signal);
        pointer = allocate(wasm, size);
        let received = 0;
        let announced = 0;
        onProgress(0, size);
        for (;;) {
            throwIfAborted(signal);
            const { done, value } = await reader.read();
            throwIfAborted(signal);
            if (done) break;
            if (value.byteLength > size - received) throw new Error("The ST3 stream exceeds its expected size.");
            new Uint8Array(wasm.memory.buffer, pointer + received, value.byteLength).set(value);
            received += value.byteLength;
            if (received === size || received - announced >= 1024 * 1024) {
                announced = received;
                onProgress(received, size);
            }
        }
        throwIfAborted(signal);
        if (received !== size) throw new Error(`Incomplete ST3 file (${received} of ${size} bytes).`);
        const owned = pointer;
        pointer = 0; // tinytts_init_owned consumes the buffer even if parsing fails.
        const model = wasm.tinytts_init_owned(owned, size) >>> 0;
        if (!model) throw new Error("Could not read this ST3 model.");
        return model;
    } catch (error) {
        await reader.cancel().catch(() => {});
        if (signal?.aborted) throw abortError();
        throw error;
    } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
        if (pointer) wasm.tinytts_free_bytes(pointer, size);
    }
}

export class Runtime {
    #wasm;
    #simd;
    #model = 0;
    #session = 0;
    #stream;
    #mode;
    #hasAudio = false;
    #capabilities = null;

    #requireIdle() {
        if (this.#stream) throw new Error("Close the active synthesis stream first.");
    }

    #releaseSession() {
        const session = this.#session;
        this.#session = 0;
        if (session) this.#wasm.tinytts_session_free(session);
    }

    #releaseModel() {
        this.#releaseSession();
        const model = this.#model;
        this.#model = 0;
        this.#capabilities = null;
        if (model) this.#wasm.tinytts_free(model);
    }

    #setMode(mode) {
        if (this.#session && this.#mode === mode) return;
        this.#releaseSession();
        this.#session = this.#wasm.tinytts_session_new_with_backend(this.#model, 1, backends[mode]) >>> 0;
        if (!this.#session) throw new Error(`Could not start a ${mode} synthesis session.`);
        this.#mode = mode;
        this.#hasAudio = false;
    }

    async load(source, config, onProgress, signal) {
        throwIfAborted(signal);
        this.#requireIdle();
        const start = performance.now();
        this.#releaseModel();
        if (!this.#wasm) {
            const wasm = await openWasm(config.urls, config.simd, signal);
            this.#wasm = wasm.exports;
            this.#simd = wasm.simd;
        }
        const loadMeta = { fromCache: false, cacheCommit: Promise.resolve(false) };
        this.#model = await streamModel(this.#wasm, source, onProgress, signal, loadMeta);
        const sampleRate = typeof this.#wasm.tinytts_model_sample_rate === "function"
            ? (this.#wasm.tinytts_model_sample_rate(this.#model) >>> 0)
            : 44100;
        const supportsW4a8 = typeof this.#wasm.tinytts_model_supports_w4a8 === "function"
            ? Boolean(this.#wasm.tinytts_model_supports_w4a8(this.#model))
            : true;
        const supportedModes = supportsW4a8 ? ["float", "w4a8-asym", "w4a8-sym"] : ["float"];
        const initialMode = config?.initialMode && supportedModes.includes(config.initialMode)
            ? config.initialMode
            : "float";
        try {
            this.#setMode(initialMode);
        } catch (error) {
            this.#releaseModel();
            throw error;
        }
        this.#capabilities = {
            sampleRate: sampleRate || 44100,
            supportedModes,
            simd: this.#simd,
            streaming: typeof this.#wasm.tinytts_stream_new === "function",
        };
        return {
            simd: this.#simd,
            loadMs: performance.now() - start,
            linearMemoryBytes: this.#wasm.memory.buffer.byteLength,
            capabilities: this.#capabilities,
            fromCache: loadMeta.fromCache,
        };
    }

    synthesize(text, rawOptions) {
        this.#requireIdle();
        if (!this.#model) throw new Error("Load an ST3 model before synthesizing.");
        const { language, voice, mode, steps, speed, seed } = normalizeSynthesisOptions(rawOptions);
        this.#setMode(mode);
        const wasm = this.#wasm;
        const strings = [text, language, voice].map((value) => encoder.encode(value + "\0"));
        const size = 7 + optionsBytes + pcmViewBytes + strings.reduce((sum, bytes) => sum + bytes.length, 0);
        const base = allocate(wasm, size);
        try {
            // The options struct contains a u64 and needs eight-byte alignment.
            const optionsPtr = Math.ceil(base / 8) * 8;
            const outPtr = optionsPtr + optionsBytes;
            let cursor = outPtr + pcmViewBytes;
            const input = new Uint8Array(wasm.memory.buffer);
            const [textPtr, languagePtr, voicePtr] = strings.map((bytes) => {
                const ptr = cursor;
                input.set(bytes, ptr);
                cursor += bytes.length;
                return ptr;
            });
            const options = new DataView(input.buffer, optionsPtr, optionsBytes);
            options.setUint32(0, steps, true);
            options.setFloat32(4, speed, true);
            options.setBigUint64(8, seed, true);
            options.setUint32(16, 1, true);
            const start = performance.now();
            const status = wasm.tinytts_session_synthesize_pcm(
                this.#session, textPtr, languagePtr, voicePtr, optionsPtr, outPtr,
            );
            const synthesisMs = performance.now() - start;
            if (status) throw new Error(`Synthesis failed (status ${status}). Check the text, language and voice.`);
            const memory = wasm.memory.buffer;
            const output = new DataView(memory, outPtr, pcmViewBytes);
            const rate = output.getUint32(8, true);
            const pcm = new Float32Array(memory, output.getUint32(0, true), output.getUint32(4, true)).slice();
            if (!pcm.length || !rate) throw new Error("The synthesizer returned no audio.");
            const duration = pcm.length / rate;
            const first = !this.#hasAudio;
            this.#hasAudio = true;
            return {
                pcm, sampleRate: rate, duration, mode, steps, first, synthesisMs,
                synthesisStartEpochMs: performance.timeOrigin + start,
                rtf: synthesisMs / (duration * 1000), linearMemoryBytes: memory.byteLength,
            };
        } finally {
            wasm.tinytts_free_bytes(base, size);
        }
    }

    startStream(textOrNull, rawOptions) {
        this.#requireIdle();
        if (!this.#model) throw new Error("Load an ST3 model before synthesizing.");
        if (typeof this.#wasm.tinytts_stream_new !== "function") {
            throw new Error("The loaded WASM binary does not support streaming synthesis.");
        }
        const { language, voice, mode, steps, speed, seed } = normalizeSynthesisOptions(rawOptions);
        this.#setMode(mode);
        const wasm = this.#wasm;
        const textBytes = textOrNull !== null && textOrNull !== undefined ? encoder.encode(textOrNull + "\0") : null;
        const langBytes = encoder.encode(language + "\0");
        const voiceBytes = encoder.encode(voice + "\0");
        const size = 7 + optionsBytes + langBytes.length + voiceBytes.length + (textBytes ? textBytes.length : 0);
        const base = allocate(wasm, size);
        try {
            const optionsPtr = Math.ceil(base / 8) * 8;
            let cursor = optionsPtr + optionsBytes;
            const mem = new Uint8Array(wasm.memory.buffer);
            let textPtr = 0;
            if (textBytes) {
                textPtr = cursor;
                mem.set(textBytes, textPtr);
                cursor += textBytes.length;
            }
            const langPtr = cursor;
            mem.set(langBytes, langPtr);
            cursor += langBytes.length;
            const voicePtr = cursor;
            mem.set(voiceBytes, voicePtr);
            const options = new DataView(mem.buffer, optionsPtr, optionsBytes);
            options.setUint32(0, steps, true);
            options.setFloat32(4, speed, true);
            options.setBigUint64(8, seed, true);
            options.setUint32(16, 1, true);
            const ptr = wasm.tinytts_stream_new(this.#session, textPtr, langPtr, voicePtr, optionsPtr) >>> 0;
            if (!ptr) throw new Error("Could not start streaming synthesis. Check the text, language and voice.");
            this.#stream = { ptr, mode, steps, closed: false };
            return this.#stream;
        } finally {
            wasm.tinytts_free_bytes(base, size);
        }
    }

    pushStreamText(handle, text) {
        if (!handle || handle.closed) throw new Error("Stream is closed.");
        const wasm = this.#wasm;
        const bytes = encoder.encode(text + "\0");
        const ptr = allocate(wasm, bytes.length);
        try {
            new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
            const status = wasm.tinytts_stream_push(handle.ptr, ptr);
            if (status !== 0) throw new Error(`Could not push text to stream (status ${status}).`);
        } finally {
            wasm.tinytts_free_bytes(ptr, bytes.length);
        }
    }

    finishStream(handle) {
        if (handle && !handle.closed) {
            this.#wasm.tinytts_stream_finish(handle.ptr);
        }
    }

    cancelStream(handle) {
        if (handle && !handle.closed) {
            this.#wasm.tinytts_stream_cancel(handle.ptr);
        }
    }

    nextStreamChunk(handle) {
        if (!handle || handle.closed) return null;
        const wasm = this.#wasm;
        const outPtr = allocate(wasm, streamChunkBytes);
        try {
            const start = performance.now();
            const status = wasm.tinytts_stream_next(handle.ptr, outPtr);
            const synthesisMs = performance.now() - start;
            if (status === 1) return null;
            if (status !== 0) {
                throw new Error(`Streaming synthesis failed (status ${status}).`);
            }
            const memory = wasm.memory.buffer;
            const view = new DataView(memory, outPtr, streamChunkBytes);
            const samplesPtr = view.getUint32(0, true);
            const len = view.getUint32(4, true);
            const sampleRate = view.getUint32(8, true);
            const chunkIndex = view.getUint32(12, true);
            const pauseMs = view.getUint32(16, true);
            const isLast = view.getUint32(20, true) !== 0;
            const pcm = new Float32Array(memory, samplesPtr, len).slice();
            if (!pcm.length || !sampleRate) throw new Error("The synthesizer returned an empty chunk.");
            const duration = pcm.length / sampleRate;
            const first = !this.#hasAudio;
            this.#hasAudio = true;
            return {
                pcm,
                sampleRate,
                duration,
                chunkIndex,
                pauseMs,
                isLast,
                mode: handle.mode,
                steps: handle.steps,
                first,
                synthesisMs,
                synthesisStartEpochMs: performance.timeOrigin + start,
                rtf: synthesisMs / (duration * 1000),
                linearMemoryBytes: memory.byteLength,
            };
        } finally {
            wasm.tinytts_free_bytes(outPtr, streamChunkBytes);
        }
    }

    closeStream(handle) {
        if (handle && handle === this.#stream) {
            handle.closed = true;
            this.#wasm.tinytts_stream_free(handle.ptr);
            this.#stream = undefined;
        }
    }
}
