/**
 * index.js — Signaling Server
 *
 * This server handles WebRTC signaling plus Deepgram transcription relay events.
 * Call audio/video still flows directly peer-to-peer via WebRTC.
 * Only each participant's own microphone chunks are relayed for transcription.
 *
 * Socket.io Events:
 *   Incoming (client → server):
 *     - create-room   : Create a new room as initiator
 *     - join-room     : Join existing room as receiver
 *     - signal        : Forward SDP offer/answer or ICE candidate to partner
 *     - transcription:start : Start this participant's Deepgram stream
 *     - transcription:audio : Send this participant's microphone audio chunk
 *     - transcription:stop  : Stop this participant's Deepgram stream
 *     - disconnect    : Built-in; auto cleanup
 *
 *   Outgoing (server → client):
 *     - room-created  : Confirm room creation with roomId
 *     - user-joined   : Notify initiator that partner joined (with partner socketId)
 *     - ready         : Tell receiver the initiator is ready (with initiator socketId)
 *     - return-signal : Deliver signal data to target peer
 *     - user-left     : Notify remaining peer that partner disconnected
 *     - room-full     : Reject 3rd participant
 *     - room-not-found: Reject joiner with invalid room ID
 *     - transcription:interim : Send interim transcript only to the speaker
 *     - transcription:final   : Broadcast final transcript to the room
 *     - transcription:error   : Report Deepgram setup/streaming errors
 */

require('dotenv').config();

console.log("DEEPGRAM_API_KEY =", process.env.DEEPGRAM_API_KEY);

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const {
  createRoom,
  joinRoom,
  leaveRoom,
  roomExists,
} = require('./roomManager');
const {
  createDeepgramTranscriptionManager,
} = require('./deepgramTranscription');

const app = express();
const server = http.createServer(app);

// ─── CORS ──────────────────────────────────────────────────────────────────────
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';

app.use(
  cors({
    origin: CLIENT_URL,
    methods: ['GET', 'POST'],
  })
);

app.use(express.json());

// ─── Health Check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ─── Socket.io Setup ───────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: {
    origin: CLIENT_URL,
    methods: ['GET', 'POST'],
  },
});

const transcriptionManager = createDeepgramTranscriptionManager({
  apiKey: process.env.DEEPGRAM_API_KEY,
  onInterimTranscript: (payload) => {
    io.to(payload.speakerId).emit('transcription:interim', payload);
  },
  onFinalTranscript: (payload) => {
    io.to(payload.roomId).emit('transcription:final', payload);
  },
  onError: (socketId, message) => {
    io.to(socketId).emit('transcription:error', { message });
  },
});

// ─── Socket.io Signaling Logic ────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[Socket] Connected: ${socket.id}`);

  /**
   * CREATE-ROOM
   * First participant creates a room and becomes the initiator.
   * The server registers the room and confirms creation.
   */
  socket.on('create-room', (roomId) => {
    console.log(`[Room] create-room | roomId=${roomId} | socketId=${socket.id}`);

    if (roomExists(roomId)) {
      // Room already exists — try to join instead (edge case)
      socket.emit('room-exists', { roomId });
      return;
    }

    createRoom(roomId, socket.id);
    socket.join(roomId);
    socket.emit('room-created', { roomId });

    console.log(`[Room] Created: ${roomId}`);
  });

  /**
   * JOIN-ROOM
   * Second participant joins an existing room.
   * If room is full (2 participants) → send room-full.
   * If room doesn't exist → send room-not-found.
   * On success → notify both participants.
   */
  socket.on('join-room', (roomId) => {
    console.log(`[Room] join-room | roomId=${roomId} | socketId=${socket.id}`);

    const result = joinRoom(roomId, socket.id);

    if (result.notFound) {
      socket.emit('room-not-found', { roomId });
      return;
    }

    if (result.isFull) {
      socket.emit('room-full', { roomId });
      return;
    }

    // Join the Socket.io room (for targeting)
    socket.join(roomId);

    // Tell the initiator (participant A) that B has joined
    // Initiator will create SimplePeer with initiator=true and send an offer
    socket.to(result.partnerId).emit('user-joined', {
      signal: null,
      callerId: socket.id,
    });

    // Tell participant B who the initiator is so they can set up SimplePeer
    socket.emit('ready', {
      initiatorId: result.partnerId,
    });

    console.log(`[Room] ${socket.id} joined room ${roomId}. Partner: ${result.partnerId}`);
  });

  /**
   * SIGNAL
   * Forward a WebRTC signal (SDP offer, SDP answer, or ICE candidate)
   * from the sender to the target peer.
   * The server is a dumb relay — it never inspects the signal content.
   */
  socket.on('signal', ({ signal, to }) => {
    console.log(`[Signal] ${socket.id} → ${to} | type=${signal?.type || 'candidate'}`);

    io.to(to).emit('return-signal', {
      signal,
      from: socket.id,
    });
  });

  /**
   * TRANSCRIPTION:START
   * Start an independent Deepgram stream for this participant.
   * The client must already be in the Socket.io room it is transcribing for.
   */
  socket.on('transcription:start', ({ roomId } = {}) => {
    if (!roomId || !socket.rooms.has(roomId)) {
      socket.emit('transcription:error', {
        message: 'Join a meeting room before starting transcription.',
      });
      return;
    }

    const started = transcriptionManager.start({
      socketId: socket.id,
      roomId,
    });

    if (started) {
      socket.emit('transcription:started', { roomId });
    }
  });

  /**
   * TRANSCRIPTION:AUDIO
   * Forward only this socket's own microphone chunks to its own Deepgram stream.
   * Audio chunks are never broadcast to other participants.
   */
socket.on('transcription:audio', (audioChunk) => {
  console.log(
    "[TRANSCRIPTION] Audio chunk received:",
    audioChunk?.size || audioChunk?.length || "unknown"
  );

  transcriptionManager.sendAudio(socket.id, audioChunk);
});

  /**
   * TRANSCRIPTION:STOP
   * Close this participant's Deepgram stream without affecting the WebRTC call.
   */
  socket.on('transcription:stop', () => {
    transcriptionManager.stop(socket.id);
    socket.emit('transcription:stopped');
  });

  /**
   * DISCONNECT
   * Built-in event. Clean up the room and notify partner.
   */
  socket.on('disconnect', (reason) => {
    console.log(`[Socket] Disconnected: ${socket.id} | reason=${reason}`);

    transcriptionManager.stop(socket.id);

    const { roomId, partnerId } = leaveRoom(socket.id);

    if (partnerId) {
      console.log(`[Room] Notifying partner ${partnerId} that ${socket.id} left room ${roomId}`);
      io.to(partnerId).emit('user-left', { socketId: socket.id });
    }

    if (roomId) {
      console.log(`[Room] ${socket.id} removed from room ${roomId}`);
    }
  });
});

// ─── Start Server ──────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
  console.log(`\n🚀 Signaling server running on port ${PORT}`);
  console.log(`   Health check: http://localhost:${PORT}/health`);
  console.log(`   Accepting clients from: ${CLIENT_URL}\n`);
});
