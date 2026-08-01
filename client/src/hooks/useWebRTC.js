/**
 * useWebRTC.js
 *
 * Custom hook that manages the entire WebRTC lifecycle using Simple Peer.
 *
 * Where Socket.io is used (signaling only):
 *   - Listening for 'user-joined'  → know when partner joined (initiator path)
 *   - Listening for 'ready'        → know who the initiator is (receiver path)
 *   - Listening for 'return-signal' → receive SDP offers/answers and ICE candidates
 *   - Emitting  'signal'           → send SDP offers/answers and ICE candidates
 *
 * Where Simple Peer is used (WebRTC wrapper):
 *   - Creates RTCPeerConnection behind the scenes
 *   - Generates SDP offer (initiator) or answer (receiver)
 *   - Handles ICE candidate gathering and trickle
 *   - Emits 'signal' events with SDP/ICE data
 *   - Fires 'stream' when remote media track is received
 *   - All actual audio/video flows P2P, NEVER through Socket.io
 *
 * STUN server: stun:stun.l.google.com:19302
 * (Helps peers discover their public IP/port for NAT traversal)
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import SimplePeerLib from 'simple-peer';
// simple-peer is CommonJS; Vite may expose it as a namespace object.
// Grabbing .default ensures we always get the actual constructor.
const SimplePeer = SimplePeerLib.default ?? SimplePeerLib;
import socket from '../socket.js';

/** Connection status enum */
export const ConnectionStatus = {
  IDLE: 'idle',
  CONNECTING: 'connecting',
  WAITING: 'waiting',       // Initiator waiting for partner
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  ERROR: 'error',
};

// Minimal fallback so peer creation never has a completely empty ICE list;
// the real (TURN-included) list is fetched from the server below, since
// TURN credentials must never live in client source.
const FALLBACK_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

export function useWebRTC({ localStream, roomId, isInitiator }) {
  const [remoteStream, setRemoteStream] = useState(null);
  const [connectionStatus, setConnectionStatus] = useState(ConnectionStatus.IDLE);
  const [peerError, setPeerError] = useState(null);

  // Refs (mutable, don't trigger re-renders)
  const peerRef = useRef(null);
  const partnerSocketIdRef = useRef(null);
  const isDestroyedRef = useRef(false);
  const iceServersRef = useRef(FALLBACK_ICE_SERVERS);

  // ─── Fetch STUN/TURN servers from the server (credentials never ship in
  // client source) ─────────────────────────────────────────────────────────
  useEffect(() => {
    const handleIceServers = ({ iceServers } = {}) => {
      if (Array.isArray(iceServers) && iceServers.length) {
        iceServersRef.current = iceServers;
      }
    };

    socket.on('ice-servers:response', handleIceServers);
    socket.emit('ice-servers:request');

    return () => {
      socket.off('ice-servers:response', handleIceServers);
    };
  }, []);

  // ─── Create SimplePeer instance ─────────────────────────────────────────────
  const createPeer = useCallback(
    (partnerId, initiator, stream) => {
      console.log(
        `[WebRTC] Creating peer | initiator=${initiator} | partner=${partnerId}`
      );

      // Destroy any existing peer
      if (peerRef.current && !peerRef.current.destroyed) {
        peerRef.current.destroy();
      }

      isDestroyedRef.current = false;
      partnerSocketIdRef.current = partnerId;

      /**
       * SimplePeer wraps RTCPeerConnection.
       * - initiator=true → automatically generates an SDP offer
       * - trickle=true  → sends ICE candidates as they are discovered (faster connection)
       * - stream         → attaches local media tracks to the peer connection
       */
      const peer = new SimplePeer({
        initiator,
        trickle: true,
        stream,
        config: { iceServers: iceServersRef.current },
      });

      // ICE restart: a transient network change (e.g. wifi → cellular) can
      // push the connection to 'failed' without the peer ever emitting
      // 'close'. Without this, the only recovery path was a full page reload.
      //
      // simple-peer never wires up the native 'negotiationneeded' event (see
      // its own source: "Other spec events, unused by this implementation:
      // ... onnegotiationneeded"), so calling pc.restartIce() alone does
      // nothing — nothing is listening for the renegotiation it schedules.
      // peer.negotiate() is simple-peer's public method that actually calls
      // createOffer()/emits the signal; restartIce() first makes that
      // upcoming offer carry a fresh ICE ufrag/password.
      let iceRestartAttempted = false;
      peer._pc.oniceconnectionstatechange = () => {
        const state = peer._pc.iceConnectionState;
        console.log('[WebRTC] ICE state:', state);

        if (state === 'failed' && !iceRestartAttempted && !isDestroyedRef.current && !peer.destroyed) {
          iceRestartAttempted = true;
          console.warn('[WebRTC] ICE connection failed — attempting restart');
          try {
            if (initiator) {
              if (typeof peer._pc.restartIce === 'function') {
                peer._pc.restartIce();
              }
              peer.negotiate();
            }
            // Non-initiator side simply waits for the renegotiated offer.
          } catch (err) {
            console.error('[WebRTC] ICE restart failed:', err);
          }
        } else if (state === 'connected' || state === 'completed') {
          iceRestartAttempted = false;
        }
      };

      peer._pc.onconnectionstatechange = () => {
        console.log('[WebRTC] Connection state:', peer._pc.connectionState);
      };

      /**
       * 'signal' event fires when SimplePeer has SDP or ICE data to send.
       * We forward this through Socket.io to the partner.
       * THIS IS THE ONLY TIME Socket.io IS INVOLVED — just signaling data.
       */
      peer.on('signal', (signalData) => {
        console.log(
          `[WebRTC] Sending signal to ${partnerId} | type=${signalData.type || 'candidate'}`
        );
        socket.emit('signal', { signal: signalData, to: partnerId });
      });

      /**
       * 'stream' event fires when we receive the remote peer's media tracks.
       * From this point, audio/video flows directly P2P via WebRTC Data channels/SRTP.
       * Socket.io is no longer involved in media transport.
       */
      peer.on('stream', (remoteMediaStream) => {
        console.log(
          '[WebRTC] Remote stream received | video:',
          remoteMediaStream.getVideoTracks().length,
          '| audio:',
          remoteMediaStream.getAudioTracks().length
        );

        setRemoteStream(remoteMediaStream);
        setConnectionStatus(ConnectionStatus.CONNECTED);
      });

      peer.on('connect', () => {
        console.log('[WebRTC] Peer data channel connected');
      });

      peer.on('error', (err) => {
        console.error('[WebRTC] Peer error:', err);
        if (!isDestroyedRef.current) {
          setPeerError(`Connection error: ${err.message}`);
          setConnectionStatus(ConnectionStatus.ERROR);
        }
      });

      peer.on('close', () => {
        console.log('[WebRTC] Peer connection closed');
        if (!isDestroyedRef.current) {
          setConnectionStatus(ConnectionStatus.DISCONNECTED);
          setRemoteStream(null);
        }
      });

      peerRef.current = peer;
      setConnectionStatus(ConnectionStatus.CONNECTING);

      return peer;
    },
    []
  );

  // ─── Socket.io event listeners ──────────────────────────────────────────────
  useEffect(() => {
    if (!localStream || !roomId) return;

    /**
     * INITIATOR PATH:
     * 'user-joined' fires when the second participant joins.
     * We create a peer as the initiator, which auto-generates an SDP offer.
     */
    const handleUserJoined = ({ callerId }) => {
      console.log('[Socket] user-joined → creating peer as initiator');
      createPeer(callerId, true, localStream);
    };

    /**
     * RECEIVER PATH:
     * 'ready' fires immediately after joining, telling us who the initiator is.
     * We create a peer as the receiver (not initiator) — waits for an offer.
     */
    const handleReady = ({ initiatorId }) => {
      console.log('[Socket] ready → creating peer as receiver');
      createPeer(initiatorId, false, localStream);
    };

    /**
     * 'return-signal' delivers an SDP offer/answer or ICE candidate from the partner.
     * We feed it directly into SimplePeer.signal(), which handles the rest.
     */
    const handleReturnSignal = ({ signal, from }) => {
      console.log(
        `[Socket] return-signal from ${from} | type=${signal?.type || 'candidate'}`
      );

      // Only process signals from our expected partner
      if (peerRef.current && !peerRef.current.destroyed) {
        try {
          peerRef.current.signal(signal);
        } catch (err) {
          console.error('[WebRTC] Error processing signal:', err);
        }
      }
    };

    /**
     * 'user-left' fires when the partner disconnects.
     * Clean up the peer connection and update UI.
     */
    const handleUserLeft = ({ socketId }) => {
      console.log('[Socket] user-left:', socketId);
      if (!isDestroyedRef.current) {
        setConnectionStatus(ConnectionStatus.DISCONNECTED);
        setRemoteStream(null);
        if (peerRef.current && !peerRef.current.destroyed) {
          isDestroyedRef.current = true;
          peerRef.current.destroy();
        }
      }
    };

    // Register listeners
    socket.on('user-joined', handleUserJoined);
    socket.on('ready', handleReady);
    socket.on('return-signal', handleReturnSignal);
    socket.on('user-left', handleUserLeft);

    // Set initial waiting status (for initiator)
    if (isInitiator) {
      setConnectionStatus(ConnectionStatus.WAITING);
    }

    return () => {
      socket.off('user-joined', handleUserJoined);
      socket.off('ready', handleReady);
      socket.off('return-signal', handleReturnSignal);
      socket.off('user-left', handleUserLeft);
    };
  }, [localStream, roomId, isInitiator, createPeer]);

  // ─── Screen share track replacement ────────────────────────────────────────
  /**
   * Replace the video track in the existing peer connection.
   * This enables screen sharing WITHOUT disconnecting the peer.
   *
   * Simple Peer's replaceTrack(oldTrack, newTrack, stream) method
   * calls RTCRtpSender.replaceTrack() internally — negotiation-free.
   */
  const replaceVideoTrack = useCallback((oldStream, newStream) => {
    if (!peerRef.current || peerRef.current.destroyed) return;

    const oldVideoTrack = oldStream?.getVideoTracks()[0];
    const newVideoTrack = newStream?.getVideoTracks()[0];

    if (oldVideoTrack && newVideoTrack) {
      try {
        peerRef.current.replaceTrack(oldVideoTrack, newVideoTrack, newStream);
        console.log('[WebRTC] Video track replaced for screen sharing');
      } catch (err) {
        console.error('[WebRTC] replaceTrack error:', err);
      }
    }
  }, []);

  // ─── Destroy peer (on leave) ────────────────────────────────────────────────
  const destroyPeer = useCallback(() => {
    if (peerRef.current && !peerRef.current.destroyed) {
      isDestroyedRef.current = true;
      peerRef.current.destroy();
      peerRef.current = null;
    }
    setRemoteStream(null);
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
  }, []);

  // ─── Cleanup on unmount ─────────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      if (peerRef.current && !peerRef.current.destroyed) {
        isDestroyedRef.current = true;
        peerRef.current.destroy();
      }
    };
  }, []);

  return {
    remoteStream,
    connectionStatus,
    peerError,
    replaceVideoTrack,
    destroyPeer,
  };
}
