import { Runtime } from "./runtime.mjs";

const runtime = new Runtime();
let queue = Promise.resolve();
const cancelled = new Set();
const loadAborts = new Map();
const streams = new Map();

function abortError() {
    return new DOMException("The tinyTTS operation was aborted.", "AbortError");
}

function serializeError(error) {
    if (error instanceof DOMException && error.name === "AbortError") {
        return { error: error.message || "Aborted", errorName: "AbortError" };
    }
    if (error instanceof Error) {
        return { error: error.message, errorName: error.name };
    }
    return { error: String(error), errorName: "Error" };
}

self.addEventListener("message", ({ data }) => {
    // Handle cancellation out-of-band so it never stalls behind the active queue item.
    if (data.type === "cancel") {
        const target = data.targetId;
        cancelled.add(target);
        loadAborts.get(target)?.abort();
        const stream = streams.get(target);
        if (stream) runtime.cancelStream(stream);
        return;
    }

    // Serialize WASM session mutations so model/session state remains safe.
    queue = queue.then(async () => {
        const { id, type } = data;
        try {
            if (cancelled.has(id)) {
                cancelled.delete(id);
                throw abortError();
            }
            if (type === "load") {
                const controller = new AbortController();
                loadAborts.set(id, controller);
                try {
                    const result = await runtime.load(
                        data.source,
                        data.config,
                        (loadedBytes, totalBytes) => {
                            self.postMessage({ id, progress: { loadedBytes, totalBytes } });
                        },
                        controller.signal,
                    );
                    if (cancelled.has(id)) throw abortError();
                    self.postMessage({ id, result });
                } finally {
                    loadAborts.delete(id);
                    cancelled.delete(id);
                }
            } else if (type === "synthesize") {
                const result = runtime.synthesize(data.text, data.options);
                self.postMessage({ id, result }, [result.pcm.buffer]);
            } else if (type === "stream-start") {
                const streamId = data.streamId;
                if (cancelled.has(streamId)) {
                    cancelled.delete(streamId);
                    throw abortError();
                }
                const handle = runtime.startStream(data.text, data.options);
                streams.set(streamId, handle);
                self.postMessage({ id, result: { streamId } });
            } else if (type === "stream-push") {
                const handle = streams.get(data.streamId);
                if (!handle || cancelled.has(data.streamId)) throw abortError();
                runtime.pushStreamText(handle, data.text);
                self.postMessage({ id, result: true });
            } else if (type === "stream-finish") {
                const handle = streams.get(data.streamId);
                if (handle) runtime.finishStream(handle);
                self.postMessage({ id, result: true });
            } else if (type === "stream-next") {
                const handle = streams.get(data.streamId);
                if (!handle || cancelled.has(data.streamId)) {
                    self.postMessage({ id, result: null });
                    return;
                }
                const chunk = runtime.nextStreamChunk(handle);
                if (chunk) {
                    self.postMessage({ id, result: chunk }, [chunk.pcm.buffer]);
                } else {
                    self.postMessage({ id, result: null });
                }
            } else if (type === "stream-close") {
                const handle = streams.get(data.streamId);
                streams.delete(data.streamId);
                cancelled.delete(data.streamId);
                if (handle) runtime.closeStream(handle);
                self.postMessage({ id, result: true });
            } else {
                throw new Error("Unknown tinyTTS request.");
            }
        } catch (error) {
            self.postMessage({ id, ...serializeError(error) });
        }
    });
});
