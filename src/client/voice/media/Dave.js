'use strict';

const EventEmitter = require('node:events');
const { Buffer } = require('node:buffer');
const { SILENCE_FRAME } = require('./Ogg');

// Adapted from @discordjs/voice's DAVESession (Apache-2.0) to encrypt and decrypt any media type, video included.
const TRANSITION_EXPIRY = 10;
const TRANSITION_EXPIRY_PENDING_DOWNGRADE = 24;
const FAILURE_TOLERANCE = 36;

let davey;

/**
 * Loads `@snazzah/davey`, the DAVE (end-to-end encryption) library. It is an optional dependency, only needed for
 * Go Live media.
 * @returns {Object}
 * @private
 */
function loadDavey() {
  if (davey === undefined) {
    try {
      davey = require('@snazzah/davey');
    } catch {
      davey = null;
    }
  }
  if (!davey) {
    throw new Error(
      'Go Live media needs the @snazzah/davey package (end-to-end encryption); install it next to this one.',
    );
  }
  return davey;
}

/**
 * One end-to-end encrypted (DAVE) MLS group, such as a stream's.
 * @private
 */
class DaveSession extends EventEmitter {
  constructor(library, protocolVersion, userId, groupId) {
    super();
    this.davey = library;
    this.protocolVersion = protocolVersion;
    this.userId = userId;
    this.groupId = groupId;
    this.lastTransitionId = undefined;
    this.pendingTransitions = new Map();
    this.downgraded = false;
    this.consecutiveFailures = 0;
    this.reinitializing = false;
    this.session = null;
    this.externalSender = null;
  }

  get ready() {
    return Boolean(this.session?.ready);
  }

  get voicePrivacyCode() {
    if (this.protocolVersion === 0 || !this.session?.voicePrivacyCode) return null;
    return this.session.voicePrivacyCode;
  }

  reinit() {
    this.pendingTransitions.clear();
    if (this.protocolVersion > 0) {
      if (this.session) this.session.reinit(this.protocolVersion, this.userId, this.groupId);
      else this.session = new this.davey.DAVESession(this.protocolVersion, this.userId, this.groupId);
      if (this.externalSender) this.setExternalSender(this.externalSender);
      this.emit('keyPackage', this.session.getSerializedKeyPackage());
    } else if (this.session) {
      this.session.reset();
      this.session.setPassthroughMode(true, TRANSITION_EXPIRY);
    }
  }

  setExternalSender(payload) {
    this.externalSender = payload;
    if (!this.session) return;
    try {
      this.session.setExternalSender(payload);
    } catch (error) {
      if (this.listenerCount('error')) this.emit('error', error);
    }
  }

  /**
   * @returns {boolean} Whether to tell the voice server this client is ready for the transition
   */
  prepareTransition({ transition_id: transitionId, protocol_version: protocolVersion }) {
    this.pendingTransitions.set(transitionId, protocolVersion);
    if (transitionId === 0) {
      this.executeTransition(transitionId);
      return false;
    }
    if (protocolVersion === 0) this.session?.setPassthroughMode(true, TRANSITION_EXPIRY_PENDING_DOWNGRADE);
    return true;
  }

  executeTransition(transitionId) {
    if (!this.pendingTransitions.has(transitionId)) return false;
    const oldVersion = this.protocolVersion;
    this.protocolVersion = this.pendingTransitions.get(transitionId);
    this.pendingTransitions.delete(transitionId);
    if (oldVersion !== this.protocolVersion && this.protocolVersion === 0) {
      this.downgraded = true;
      this.reinit();
    } else if (transitionId > 0 && this.downgraded) {
      this.downgraded = false;
      this.session?.setPassthroughMode(true, TRANSITION_EXPIRY);
    }
    this.reinitializing = false;
    this.lastTransitionId = transitionId;
    return true;
  }

  prepareEpoch({ epoch, protocol_version: protocolVersion }) {
    if (epoch === 1) {
      this.protocolVersion = protocolVersion;
      this.reinit();
    }
  }

  recoverFromInvalidTransition(transitionId, force = false) {
    if (this.reinitializing && !force) return;
    this.reinitializing = true;
    this.consecutiveFailures = 0;
    this.emit('invalidateTransition', transitionId);
    this.reinit();
  }

  /**
   * @returns {?Buffer} The commit (and welcome) to send back, if any
   */
  processProposals(payload, connectedClients) {
    if (!this.session || payload.length < 1) return null;
    try {
      const { commit, welcome } = this.session.processProposals(payload.readUInt8(0), payload.subarray(1), [
        ...connectedClients,
      ]);
      if (!commit) return null;
      return welcome ? Buffer.concat([commit, welcome]) : commit;
    } catch (error) {
      if (this.listenerCount('error')) this.emit('error', error);
      return null;
    }
  }

  processCommit(payload) {
    return this.processHandshake(payload, data => this.session.processCommit(data));
  }

  processWelcome(payload) {
    return this.processHandshake(payload, data => this.session.processWelcome(data));
  }

  processHandshake(payload, process) {
    if (payload.length < 2) return { transitionId: 0, success: false };
    const transitionId = payload.readUInt16BE(0);
    if (!this.session) return { transitionId, success: false };
    try {
      process(payload.subarray(2));
      if (transitionId === 0) {
        this.reinitializing = false;
        this.lastTransitionId = transitionId;
      } else {
        this.pendingTransitions.set(transitionId, this.protocolVersion);
      }
      return { transitionId, success: true };
    } catch {
      this.recoverFromInvalidTransition(transitionId, true);
      return { transitionId, success: false };
    }
  }

  /**
   * Encrypts a frame end to end, or returns it as is while the group is not ready.
   * @param {number} mediaType The davey media type
   * @param {number} codec The davey codec
   * @param {Buffer} frame The frame
   * @returns {Buffer}
   */
  encrypt(mediaType, codec, frame) {
    if (this.protocolVersion === 0 || !this.session?.ready || this.isSilence(mediaType, frame)) return frame;
    return this.session.encrypt(mediaType, codec, frame);
  }

  // Opus silence goes in the clear both ways, as with @discordjs/voice.
  isSilence(mediaType, frame) {
    return mediaType === this.davey.MediaType.AUDIO && frame.equals(SILENCE_FRAME);
  }

  /**
   * Decrypts a frame from a user.
   * @param {number} mediaType The davey media type
   * @param {Buffer} frame The frame
   * @param {string} userId The sender
   * @returns {?Buffer} The frame, or `null` if it could not be decrypted
   */
  decrypt(mediaType, frame, userId) {
    if (this.isSilence(mediaType, frame)) return frame;
    if (this.protocolVersion > 0) {
      // Never accept plaintext while end-to-end encryption is active.
      if (!this.session?.ready) return null;
      try {
        const plain = this.session.decrypt(userId, mediaType, frame);
        this.consecutiveFailures = 0;
        return plain;
      } catch {
        if (!this.reinitializing && this.pendingTransitions.size === 0) {
          this.consecutiveFailures++;
          if (this.consecutiveFailures > FAILURE_TOLERANCE && this.lastTransitionId !== undefined) {
            this.recoverFromInvalidTransition(this.lastTransitionId);
          }
        }
        return null;
      }
    }
    // Unencrypted (protocol version 0), except in-flight encrypted frames during downgrade passthrough.
    if (this.session?.ready && this.session.canPassthrough(userId)) {
      try {
        const plain = this.session.decrypt(userId, mediaType, frame);
        this.consecutiveFailures = 0;
        return plain;
      } catch {
        return null;
      }
    }
    return frame;
  }

  destroy() {
    try {
      this.session?.reset();
    } catch {
      // The session is going away either way.
    }
  }
}

module.exports = { DaveSession, loadDavey };
