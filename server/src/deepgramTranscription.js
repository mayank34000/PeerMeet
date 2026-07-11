/**
 * deepgramTranscription.js
 *
 * Small lifecycle wrapper around Deepgram live transcription.
 * Each socket gets its own independent Deepgram connection.
 */

const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');

const DEFAULT_LIVE_OPTIONS = {
  model: 'nova-2',
  language: 'en-US',
  smart_format: true,
  punctuate: true,
  interim_results: true,
  endpointing: 1000,


  encoding: "opus",
  sample_rate: 48000
};

const MAX_QUEUED_CHUNKS = 25;
const KEEP_ALIVE_INTERVAL_MS = 10_000;

function normalizeAudioChunk(chunk) {
  if (!chunk) return null;
  if (Buffer.isBuffer(chunk)) return chunk;

  if (chunk instanceof ArrayBuffer) {
    return Buffer.from(chunk);
  }

  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }

  return null;
}

function closeDeepgramConnection(connection) {
  if (!connection) return;

  if (typeof connection.finish === 'function') {
    connection.finish();
    return;
  }

  if (typeof connection.requestClose === 'function') {
    connection.requestClose();
    return;
  }

  if (typeof connection.close === 'function') {
    connection.close();
  }
}

function extractTranscript(result) {
  const alternative = result?.channel?.alternatives?.[0];
  const transcript = alternative?.transcript?.trim();

  if (!transcript) return null;

  return {
    text: transcript,
    isFinal: Boolean(result.is_final),
    speechFinal: Boolean(result.speech_final),
    confidence: alternative.confidence ?? null,
  };
}

function createDeepgramTranscriptionManager({
  apiKey,
  onInterimTranscript,
  onFinalTranscript,
  onError,
  logger = console,
}) {
  const deepgram = apiKey ? createClient(apiKey) : null;
  const connections = new Map();

  function notifyError(socketId, error) {
    const message = error?.message || 'Deepgram transcription error';
    logger.error(`[Deepgram] ${socketId}: ${message}`);

    if (typeof onError === 'function') {
      onError(socketId, message);
    }
  }

  function stop(socketId) {
    const state = connections.get(socketId);
    if (!state) return;

    connections.delete(socketId);
    state.closed = true;
    state.queuedAudio.length = 0;

    if (state.keepAliveTimer) {
      clearInterval(state.keepAliveTimer);
    }

    closeDeepgramConnection(state.connection);
  }

  function start({ socketId, roomId }) {
    if (!deepgram) {
      notifyError(socketId, new Error('DEEPGRAM_API_KEY is not configured'));
      return false;
    }

    stop(socketId);

    const connection = deepgram.listen.live(DEFAULT_LIVE_OPTIONS);
    const state = {
      connection,
      roomId,
      isOpen: false,
      closed: false,
      queuedAudio: [],
      keepAliveTimer: null,
    };

connection.on(LiveTranscriptionEvents.Open, () => {
  if (state.closed) return;

  state.isOpen = true;

  console.log("🔥 Deepgram connection OPEN");

  while (state.queuedAudio.length > 0) {
    connection.send(state.queuedAudio.shift());
  }

      if (typeof connection.keepAlive === 'function') {
        state.keepAliveTimer = setInterval(() => {
          if (!state.closed) {
            connection.keepAlive();
          }
        }, KEEP_ALIVE_INTERVAL_MS);
      }
    });

    connection.on(LiveTranscriptionEvents.Transcript, (result) => {

      console.log(
  "🔥 Deepgram transcript received:",
  JSON.stringify(result)
);

      if (state.closed) return;

      const transcript = extractTranscript(result);
      if (!transcript) return;

      const payload = {
        speakerId: socketId,
        roomId: state.roomId,
        text: transcript.text,
        confidence: transcript.confidence,
        timestamp: Date.now(),
      };

      if (transcript.isFinal || transcript.speechFinal) {
        onFinalTranscript(payload);
        return;
      }

      onInterimTranscript(payload);
    });

    connection.on(LiveTranscriptionEvents.Error, (error) => {
      if (!state.closed) {
        notifyError(socketId, error);
      }
    });

    connection.on(LiveTranscriptionEvents.Close, () => {
      if (!state.closed) {
        stop(socketId);
      }
    });

    return true;
  }

  function sendAudio(socketId, chunk) {
    const state = connections.get(socketId);
    if (!state || state.closed) return false;

    const audioChunk = normalizeAudioChunk(chunk);
    if (!audioChunk || audioChunk.length === 0) return false;

    if (!state.isOpen) {
      if (state.queuedAudio.length >= MAX_QUEUED_CHUNKS) {
        state.queuedAudio.shift();
      }

      state.queuedAudio.push(audioChunk);
      return true;
    }

    state.connection.send(audioChunk);
    return true;
  }

  function hasConnection(socketId) {
    return connections.has(socketId);
  }

  return {
    start,
    sendAudio,
    stop,
    hasConnection,
  };
}

module.exports = {
  createDeepgramTranscriptionManager,
};
