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

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const {
  createRoom,
  joinRoom,
  leaveRoom,
  roomExists,
  getInterview,
  configureInterview,
  startInterview,
  switchInterviewRoles,
  appendTranscriptLine,
  mergeTracking,
  getTrackingSnapshot,
  getRoomIdForSocket,
} = require('./roomManager');
const {
  createDeepgramTranscriptionManager,
} = require('./deepgramTranscription');
const { createInterviewAssistant } = require('./interviewAssistant');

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

// ── AI Interview Assistant (Claude) ────────────────────────────────────────────
const interviewAssistant = createInterviewAssistant({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Debounce timers per room so we analyze meaningful chunks, not every word.
const analysisTimers = new Map();
// Track how much of each room's transcript we've already analyzed, so we skip
// redundant AI calls when nothing new (or nothing from the candidate) arrived.
const analysisWatermark = new Map(); // roomId -> { lineCount, candidateChars }
const ANALYSIS_DEBOUNCE_MS = 4000;
const MIN_NEW_CANDIDATE_CHARS = 40; // don't call AI on trivial fragments

/**
 * Decide whether a room has enough NEW candidate speech to justify an AI call.
 * Returns the current measurement so the caller can update the watermark.
 */
function shouldAnalyze(interview, roomId) {
  const candidateId = interview.roles.candidateId;
  const buffer = interview.transcriptBuffer;

  const candidateChars = buffer
    .filter((l) => l.speakerId === candidateId)
    .reduce((sum, l) => sum + (l.text?.length || 0), 0);

  const prev = analysisWatermark.get(roomId) || { lineCount: 0, candidateChars: 0 };
  const newCandidateChars = candidateChars - prev.candidateChars;
  const hasNewLines = buffer.length > prev.lineCount;

  const measurement = { lineCount: buffer.length, candidateChars };

  // Require both: some new lines AND meaningful new candidate speech.
  const worth = hasNewLines && newCandidateChars >= MIN_NEW_CANDIDATE_CHARS;
  return { worth, measurement };
}

/**
 * Run AI analysis for a room and push results ONLY to the active interviewer.
 * SECURITY: the candidate socket is never a target of these emits.
 */
async function runAssistantAnalysis(roomId) {
  const interview = getInterview(roomId);
  if (!interview || !interview.started || interview.ended) return;
  if (!interviewAssistant.isConfigured()) return;

  const interviewerId = interview.roles.interviewerId;
  if (!interviewerId) return;

  const { worth, measurement } = shouldAnalyze(interview, roomId);
  if (!worth) return;

  // Commit the watermark up front so overlapping timers don't double-call on
  // the same content.
  analysisWatermark.set(roomId, measurement);

  // Generate the next question + evaluate current answers in parallel.
  const [recommendation, evaluation] = await Promise.all([
    interviewAssistant.generateQuestion({
      config: interview.config,
      transcriptBuffer: interview.transcriptBuffer,
      askedQuestions: interview.askedQuestions,
      interviewerId,
    }),
    interviewAssistant.evaluateAnswer({
      config: interview.config,
      transcriptBuffer: interview.transcriptBuffer,
      interviewerId,
    }),
  ]);

  if (recommendation?.question) {
    interview.askedQuestions.push(recommendation.question);
    mergeTracking(roomId, recommendation);
  }
  if (evaluation) {
    interview.evaluation = evaluation;
  }

  // Emit to the interviewer socket only — never to the room or candidate.
  io.to(interviewerId).emit('interview:assistant-update', {
    phase: interview.phase,
    recommendation: recommendation || null,
    evaluation: evaluation || null,
    tracking: getTrackingSnapshot(roomId),
  });
}

function scheduleAssistantAnalysis(roomId) {
  if (analysisTimers.has(roomId)) {
    clearTimeout(analysisTimers.get(roomId));
  }
  const timer = setTimeout(() => {
    analysisTimers.delete(roomId);
    runAssistantAnalysis(roomId).catch((err) =>
      console.error(`[Assistant] analysis failed: ${err.message}`)
    );
  }, ANALYSIS_DEBOUNCE_MS);
  analysisTimers.set(roomId, timer);
}

// Duration-enforcement timers per room (auto-end when time expires).
const durationTimers = new Map();

/**
 * End the interview for a room: generate the current candidate's report,
 * mark ended, and notify participants. Shared by the manual `interview:end`
 * handler and the automatic duration-expiry timer so behavior is identical.
 *
 * @param {string} roomId
 * @param {{ reason?: string }} [opts]
 */
async function endInterviewForRoom(roomId, opts = {}) {
  const interview = getInterview(roomId);
  if (!interview || interview.ended) return;

  // Clear any pending duration/analysis timers for this room.
  if (durationTimers.has(roomId)) {
    clearTimeout(durationTimers.get(roomId));
    durationTimers.delete(roomId);
  }
  if (analysisTimers.has(roomId)) {
    clearTimeout(analysisTimers.get(roomId));
    analysisTimers.delete(roomId);
  }

  const candidateId = interview.roles.candidateId;
  const interviewerId = interview.roles.interviewerId;

  let report = null;
  if (interviewAssistant.isConfigured()) {
    report = await interviewAssistant.generateReport({
      config: interview.config,
      transcriptBuffer: interview.transcriptBuffer,
      interviewerId,
    });
  }

  interview.ended = true;

  if (candidateId && report) {
    io.to(candidateId).emit('interview:turn-report', {
      phase: interview.phase,
      report,
      final: true,
    });
  }

  io.to(roomId).emit('interview:ended', {
    phase: interview.phase,
    reason: opts.reason || 'manual',
  });
}

const transcriptionManager = createDeepgramTranscriptionManager({
  apiKey: process.env.DEEPGRAM_API_KEY,
  onInterimTranscript: (payload) => {
    io.to(payload.speakerId).emit('transcription:interim', payload);
  },
  onFinalTranscript: (payload) => {
    // Existing behavior: broadcast the shared transcript to the whole room.
    io.to(payload.roomId).emit('transcription:final', payload);

    // Additive: buffer the line into interview state and schedule AI analysis.
    const interview = getInterview(payload.roomId);
    if (interview && interview.started && !interview.ended) {
      appendTranscriptLine(payload.roomId, {
        speakerId: payload.speakerId,
        text: payload.text,
        timestamp: payload.timestamp,
      });
      scheduleAssistantAnalysis(payload.roomId);
    }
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

  // ── Interview: configure ─────────────────────────────────────────────────
  // The creator submits interview setup. Server assigns roles and tells BOTH
  // participants their role + that AI assistance is active (disclosure).
  socket.on('interview:configure', ({ roomId, config } = {}) => {
    if (!roomId || !socket.rooms.has(roomId)) return;

    // Don't allow reconfiguring once the interview has started.
    const existing = getInterview(roomId);
    if (existing?.started && !existing?.ended) return;

    const interview = configureInterview(roomId, config, socket.id);
    if (!interview) return;

    // Both roles must be resolvable (i.e. the partner has joined) before we
    // announce roles; otherwise setup was submitted too early.
    if (!interview.roles.interviewerId || !interview.roles.candidateId) return;

    const { interviewerId, candidateId } = interview.roles;

    // Tell each participant their own role. Disclosure banner shows for both.
    if (interviewerId) {
      io.to(interviewerId).emit('interview:role', {
        role: 'interviewer',
        config: interview.config,
        phase: interview.phase,
        aiAssisted: true,
      });
    }
    if (candidateId) {
      io.to(candidateId).emit('interview:role', {
        role: 'candidate',
        config: interview.config,
        phase: interview.phase,
        aiAssisted: true,
      });
    }
  });

  // ── Interview: start ─────────────────────────────────────────────────────
  socket.on('interview:start', async ({ roomId } = {}) => {
    if (!roomId || !socket.rooms.has(roomId)) return;

    const interview = startInterview(roomId);
    if (!interview) return;

    io.to(roomId).emit('interview:started', { phase: interview.phase });

    // ── Duration enforcement ──────────────────────────────────────────────
    // Emit an absolute deadline so both clients can render a synced countdown
    // and a 2-minute warning; the server auto-ends when the time expires.
    const durationMinutes = Number(interview.config?.durationMinutes) || 0;
    if (durationMinutes > 0) {
      const deadline = Date.now() + durationMinutes * 60 * 1000;
      interview.deadline = deadline;
      io.to(roomId).emit('interview:deadline', { deadline, phase: interview.phase });

      if (durationTimers.has(roomId)) {
        clearTimeout(durationTimers.get(roomId));
      }
      const timer = setTimeout(() => {
        durationTimers.delete(roomId);
        endInterviewForRoom(roomId, { reason: 'time-expired' }).catch((err) =>
          console.error(`[Interview] auto-end failed: ${err.message}`)
        );
      }, durationMinutes * 60 * 1000);
      durationTimers.set(roomId, timer);
    }

    // If the candidate is set to start, immediately recommend an AI-generated
    // opening question to the interviewer only (no hardcoded fallback text
    // unless the AI is unavailable).
    if (interview.config?.whoStarts === 'candidate' && interview.roles.interviewerId) {
      let opener = null;
      if (interviewAssistant.isConfigured()) {
        opener = await interviewAssistant.generateOpeningQuestion({
          config: interview.config,
        });
      }

      // Minimal safe fallback only if the AI call is unavailable/failed.
      if (!opener) {
        opener = {
          question: `To start, walk me through your experience with ${interview.config?.domain || 'this area'}.`,
          expected_answer: [
            'A relevant summary of hands-on experience',
            'Specific projects or problems tackled',
            'Depth appropriate to the stated experience level',
          ],
          difficulty: 'Easy',
          skills: ['Communication'],
          follow_up: 'Which part of that are you most confident in?',
          candidate_level: interview.config?.experience || 'Unknown',
          confidence_estimate: 'n/a',
          topics_covered: [],
          remaining_topics: [],
          reasoning: 'Fallback opener (AI assistant unavailable).',
        };
      }

      if (opener.question) {
        interview.askedQuestions.push(opener.question);
        mergeTracking(roomId, opener);
      }

      io.to(interview.roles.interviewerId).emit('interview:assistant-update', {
        phase: interview.phase,
        recommendation: opener,
        evaluation: null,
        tracking: getTrackingSnapshot(roomId),
      });
    }
  });

  // ── Interview: switch roles ──────────────────────────────────────────────
  // Generates a feedback report for the participant who just finished being
  // interviewed, then flips roles and re-routes AI assistance.
  socket.on('interview:switch-roles', async ({ roomId } = {}) => {
    if (!roomId || !socket.rooms.has(roomId)) return;

    const interview = getInterview(roomId);
    if (!interview || !interview.started) return;

    const outgoingCandidateId = interview.roles.candidateId;
    const interviewerId = interview.roles.interviewerId;

    // Build the report from the current phase transcript BEFORE swapping.
    let report = null;
    if (interviewAssistant.isConfigured()) {
      report = await interviewAssistant.generateReport({
        config: interview.config,
        transcriptBuffer: interview.transcriptBuffer,
        interviewerId,
      });
    }

    // Deliver the report to the participant who was just the candidate.
    if (outgoingCandidateId && report) {
      io.to(outgoingCandidateId).emit('interview:turn-report', {
        phase: interview.phase,
        report,
      });
    }

    // Flip roles + advance phase (also clears the phase transcript buffer).
    const updated = switchInterviewRoles(roomId);
    if (!updated) return;

    // Fresh phase — reset the analysis watermark so the new turn is analyzed.
    analysisWatermark.delete(roomId);

    // Notify both participants of their NEW roles.
    io.to(updated.roles.interviewerId).emit('interview:role', {
      role: 'interviewer',
      config: updated.config,
      phase: updated.phase,
      aiAssisted: true,
    });
    io.to(updated.roles.candidateId).emit('interview:role', {
      role: 'candidate',
      config: updated.config,
      phase: updated.phase,
      aiAssisted: true,
    });

    io.to(roomId).emit('interview:roles-switched', { phase: updated.phase });
  });

  // ── Interview: end ───────────────────────────────────────────────────────
  // Produces a final report for the current candidate and marks the interview
  // ended. Reports are disclosed to their own subject.
  socket.on('interview:end', async ({ roomId } = {}) => {
    if (!roomId || !socket.rooms.has(roomId)) return;
    await endInterviewForRoom(roomId, { reason: 'manual' });
  });

  /**
   * DISCONNECT
   * Built-in event. Clean up the room and notify partner.
   */
  socket.on('disconnect', (reason) => {
    console.log(`[Socket] Disconnected: ${socket.id} | reason=${reason}`);

    transcriptionManager.stop(socket.id);

    // Clear any pending AI analysis timer for this socket's room.
    const affectedRoomId = getRoomIdForSocket(socket.id);
    if (affectedRoomId && analysisTimers.has(affectedRoomId)) {
      clearTimeout(analysisTimers.get(affectedRoomId));
      analysisTimers.delete(affectedRoomId);
    }
    if (affectedRoomId) {
      analysisWatermark.delete(affectedRoomId);
    }
    if (affectedRoomId && durationTimers.has(affectedRoomId)) {
      clearTimeout(durationTimers.get(affectedRoomId));
      durationTimers.delete(affectedRoomId);
    }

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
