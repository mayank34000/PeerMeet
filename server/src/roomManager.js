/**
 * roomManager.js
 *
 * In-memory room state manager.
 * Each room holds at most 2 socket IDs (participants).
 *
 * Data structure:
 *   rooms: Map<roomId, { participants: [socketId, socketId?] }>
 */

const rooms = new Map();

/**
 * Create a new room and register the first participant.
 * @param {string} roomId
 * @param {string} socketId
 */
function createRoom(roomId, socketId) {
  rooms.set(roomId, {
    participants: [socketId],
    // ── Interview state (all AI/role data lives server-side) ──────────────
    // This block is additive; existing signaling logic ignores it.
    interview: createInitialInterviewState(),
  });
}

/**
 * Build a fresh interview-state object for a room.
 *
 * SECURITY: This state is the single source of truth for who is currently
 * the interviewer. AI-assistant payloads are only ever emitted to
 * `roles.interviewerId`. The candidate socket is never sent this data.
 *
 * @returns {object}
 */
function createInitialInterviewState() {
  return {
    configured: false,
    started: false,
    ended: false,
    config: null, // { domain, difficulty, experience, durationMinutes, whoStarts }
    deadline: null, // absolute ms timestamp when the interview auto-ends
    roles: {
      interviewerId: null, // socketId currently acting as interviewer
      candidateId: null, // socketId currently being interviewed
    },
    phase: 0, // increments on every role switch
    // Per-phase transcript buffer (speaker-tagged) used for AI analysis.
    transcriptBuffer: [],
    // Questions already asked this session (avoid repetition across phases).
    askedQuestions: [],
    // Explicit tracking (spec Feature 6) — maintained across the phase, not
    // just derived from the latest evaluation summary.
    topicsCovered: [], // distinct topics assessed so far
    remainingTopics: [], // topics still worth covering (latest AI estimate)
    difficultyProgression: [], // ordered list of per-question difficulties
    // Running evaluation for the *current* candidate, reset each phase.
    evaluation: null,
  };
}

/**
 * Get the mutable interview state for a room (or undefined).
 * @param {string} roomId
 */
function getInterview(roomId) {
  return rooms.get(roomId)?.interview;
}

/**
 * Store the interview configuration (domain, difficulty, etc.) and assign the
 * initial interviewer/candidate roles based on `whoStarts`.
 *
 * @param {string} roomId
 * @param {object} config
 * @param {string} configuringSocketId - the socket submitting setup (the creator)
 * @returns {object|null} the updated interview state, or null if room missing
 */
function configureInterview(roomId, config, configuringSocketId) {
  const room = rooms.get(roomId);
  if (!room) return null;

  const partnerId = room.participants.find((id) => id !== configuringSocketId) || null;

  // "Who starts first" decides who holds the interviewer role initially.
  // The configuring user is treated as the meeting creator. If the candidate
  // starts, the *other* participant is the first interviewer.
  const creatorIsInterviewer = config?.whoStarts !== 'candidate';

  room.interview = {
    ...createInitialInterviewState(),
    configured: true,
    config,
    roles: {
      interviewerId: creatorIsInterviewer ? configuringSocketId : partnerId,
      candidateId: creatorIsInterviewer ? partnerId : configuringSocketId,
    },
  };

  return room.interview;
}

/**
 * Mark the interview as started.
 * @param {string} roomId
 */
function startInterview(roomId) {
  const interview = getInterview(roomId);
  if (!interview) return null;
  interview.started = true;
  return interview;
}

/**
 * Swap interviewer and candidate roles for a room and advance the phase.
 * Clears the per-phase transcript buffer and evaluation so the new turn
 * starts clean, while preserving `askedQuestions` to avoid repeats.
 *
 * @param {string} roomId
 * @returns {object|null} the updated interview state (post-swap) or null
 */
function switchInterviewRoles(roomId) {
  const interview = getInterview(roomId);
  if (!interview || !interview.roles.interviewerId) return null;

  const { interviewerId, candidateId } = interview.roles;

  interview.roles = {
    interviewerId: candidateId,
    candidateId: interviewerId,
  };
  interview.phase += 1;
  interview.transcriptBuffer = [];
  interview.evaluation = null;
  interview.topicsCovered = [];
  interview.remainingTopics = [];
  interview.difficultyProgression = [];

  return interview;
}

/**
 * Append a speaker-tagged transcript line to the current phase buffer.
 * @param {string} roomId
 * @param {{ speakerId: string, text: string, timestamp: number }} line
 */
function appendTranscriptLine(roomId, line) {
  const interview = getInterview(roomId);
  if (!interview) return;
  interview.transcriptBuffer.push(line);
}

/**
 * Merge tracking data from an AI recommendation into interview state.
 * Deduplicates topics (case-insensitive) and appends the question's difficulty
 * to the progression. Keeps remainingTopics as the latest AI estimate minus
 * anything already covered.
 *
 * @param {string} roomId
 * @param {object} recommendation - parsed AI question JSON
 */
function mergeTracking(roomId, recommendation) {
  const interview = getInterview(roomId);
  if (!interview || !recommendation) return;

  const addUnique = (list, items) => {
    const seen = new Set(list.map((t) => String(t).toLowerCase()));
    for (const item of items || []) {
      const key = String(item).toLowerCase();
      if (item && !seen.has(key)) {
        list.push(item);
        seen.add(key);
      }
    }
  };

  addUnique(interview.topicsCovered, recommendation.topics_covered);

  // Remaining = latest AI estimate, excluding anything now covered.
  const coveredLower = new Set(interview.topicsCovered.map((t) => String(t).toLowerCase()));
  interview.remainingTopics = (recommendation.remaining_topics || []).filter(
    (t) => t && !coveredLower.has(String(t).toLowerCase())
  );

  if (recommendation.difficulty) {
    interview.difficultyProgression.push(recommendation.difficulty);
  }
}

/**
 * Snapshot of the explicit tracking fields for emitting to the interviewer.
 * @param {string} roomId
 */
function getTrackingSnapshot(roomId) {
  const interview = getInterview(roomId);
  if (!interview) return null;
  return {
    topicsCovered: interview.topicsCovered,
    remainingTopics: interview.remainingTopics,
    questionsAsked: interview.askedQuestions,
    difficultyProgression: interview.difficultyProgression,
  };
}

/**
 * Return the role ('interviewer' | 'candidate' | null) for a socket in a room.
 * @param {string} roomId
 * @param {string} socketId
 */
function getRole(roomId, socketId) {
  const interview = getInterview(roomId);
  if (!interview) return null;
  if (interview.roles.interviewerId === socketId) return 'interviewer';
  if (interview.roles.candidateId === socketId) return 'candidate';
  return null;
}

/**
 * Find which room a socket belongs to.
 * @param {string} socketId
 * @returns {string|undefined}
 */
function getRoomIdForSocket(socketId) {
  for (const [roomId, room] of rooms.entries()) {
    if (room.participants.includes(socketId)) return roomId;
  }
  return undefined;
}

/**
 * Attempt to join an existing room as the second participant.
 * @param {string} roomId
 * @param {string} socketId
 * @returns {{ success: boolean, partnerId?: string, isFull?: boolean, notFound?: boolean }}
 */
function joinRoom(roomId, socketId) {
  const room = rooms.get(roomId);

  if (!room) {
    return { success: false, notFound: true };
  }

  if (room.participants.length >= 2) {
    return { success: false, isFull: true };
  }

  room.participants.push(socketId);
  const partnerId = room.participants[0]; // the initiator
  return { success: true, partnerId };
}

/**
 * Remove a participant from their room.
 * If the room becomes empty, delete it.
 * @param {string} socketId
 * @returns {{ roomId?: string, partnerId?: string }}
 */
function leaveRoom(socketId) {
  for (const [roomId, room] of rooms.entries()) {
    const idx = room.participants.indexOf(socketId);
    if (idx !== -1) {
      room.participants.splice(idx, 1);
      const partnerId = room.participants[0]; // the remaining participant (if any)

      if (room.participants.length === 0) {
        rooms.delete(roomId);
      }

      return { roomId, partnerId };
    }
  }
  return {};
}

/**
 * Get the partner socket ID for a given socket in a room.
 * @param {string} roomId
 * @param {string} socketId
 * @returns {string|undefined}
 */
function getPartner(roomId, socketId) {
  const room = rooms.get(roomId);
  if (!room) return undefined;
  return room.participants.find((id) => id !== socketId);
}

/**
 * Check if a room exists.
 * @param {string} roomId
 * @returns {boolean}
 */
function roomExists(roomId) {
  return rooms.has(roomId);
}

/**
 * Get the number of participants in a room.
 * @param {string} roomId
 * @returns {number}
 */
function getRoomSize(roomId) {
  const room = rooms.get(roomId);
  return room ? room.participants.length : 0;
}

module.exports = {
  createRoom,
  joinRoom,
  leaveRoom,
  getPartner,
  roomExists,
  getRoomSize,
  // Interview / role management (additive)
  getInterview,
  configureInterview,
  startInterview,
  switchInterviewRoles,
  appendTranscriptLine,
  mergeTracking,
  getTrackingSnapshot,
  getRole,
  getRoomIdForSocket,
};
