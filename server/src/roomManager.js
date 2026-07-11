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
  rooms.set(roomId, { participants: [socketId] });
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
};
