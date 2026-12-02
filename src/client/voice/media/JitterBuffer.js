'use strict';

const { sequenceDiff } = require('./Rtp');

const next = sequence => (sequence + 1) & 0xffff;
const previous = sequence => (sequence - 1) & 0xffff;
// Consecutive "late" packets that signal a sequence space jump (e.g. a long stall or SFU reset) rather than reordering.
const MAX_CONSECUTIVE_LATE = 30;

/**
 * Puts the RTP packets of one video SSRC back in order and groups them into frames, codec-agnostically. Gaps are
 * listed for NACK; a frame still incomplete past its deadline is dropped so the frames after it can go on.
 * @private
 */
class JitterBuffer {
  /**
   * @param {Object} options The buffer options
   * @param {Function} options.isFrameStart Whether a payload can start a frame (codec-specific), for packets whose
   * predecessor never arrived
   * @param {number} [options.maxDelay=200] How long an incomplete frame may hold up the ones after it, in ms
   * @param {number} [options.nackInterval=50] How long to wait before asking again for a missing packet, in ms
   * @param {number} [options.maxNacks=3] How many times to ask for one packet
   * @param {number} [options.capacity=2048] How many packets to keep at most
   */
  constructor({ isFrameStart, maxDelay = 200, nackInterval = 50, maxNacks = 3, capacity = 2048 }) {
    this.isFrameStart = isFrameStart;
    this.maxDelay = maxDelay;
    this.nackInterval = nackInterval;
    this.maxNacks = maxNacks;
    this.capacity = capacity;
    this.packets = new Map();
    this.markers = new Map();
    // The first sequence number of the next frame to hand out; unknown until a frame start arrives.
    this.nextSequence = null;
    this.highest = null;
    this.waitingSince = null;
    this.nacks = new Map();
    this.pendingLost = 0;
    this.consecutiveLate = 0;
    this.stats = { framesLost: 0, recovered: 0, late: 0 };
  }

  _addPacket(sequence, entry) {
    this.packets.set(sequence, entry);
    if (entry.marker) this.markers.set(entry.timestamp, (this.markers.get(entry.timestamp) ?? 0) + 1);
  }

  _deletePacket(sequence) {
    const entry = this.packets.get(sequence);
    if (!entry) return;
    this.packets.delete(sequence);
    if (entry.marker) {
      const count = this.markers.get(entry.timestamp) - 1;
      if (count <= 0) this.markers.delete(entry.timestamp);
      else this.markers.set(entry.timestamp, count);
    }
  }

  /**
   * Adds a packet.
   * @param {{ sequence: number, timestamp: number, marker: boolean }} header The RTP header (for RTX, with the
   * original sequence number)
   * @param {Buffer} payload The payload
   * @param {number} now The current time, in ms
   * @param {boolean} [repaired=false] Whether it came as a retransmission
   */
  push(header, payload, now, repaired = false) {
    const { sequence } = header;
    if (this.nextSequence !== null && sequenceDiff(sequence, this.nextSequence) < 0) {
      this.stats.late++;
      this.consecutiveLate++;
      if (this.consecutiveLate < MAX_CONSECUTIVE_LATE) return;
      this.reset();
    } else {
      this.consecutiveLate = 0;
    }
    if (
      (this.highest !== null && Math.abs(sequenceDiff(sequence, this.highest)) > this.capacity) ||
      (this.nextSequence !== null && sequenceDiff(sequence, this.nextSequence) > this.capacity)
    ) {
      this.reset();
    }
    if (this.packets.has(sequence)) return;
    this._addPacket(sequence, { payload, timestamp: header.timestamp, marker: header.marker, arrival: now });
    if (this.nacks.delete(sequence) && repaired) this.stats.recovered++;
    if (this.nextSequence === null && this.startsFrame(sequence)) {
      this.nextSequence = sequence;
      this.dropBefore(sequence);
    }
    if (this.highest === null) {
      this.highest = sequence;
    } else if (sequenceDiff(sequence, this.highest) > 0) {
      if (this.nextSequence !== null && this.maxNacks > 0) {
        for (
          let missing = next(this.highest);
          missing !== sequence && this.nacks.size < this.capacity;
          missing = next(missing)
        ) {
          if (!this.packets.has(missing)) this.nacks.set(missing, { last: -Infinity, count: 0 });
        }
      }
      this.highest = sequence;
    }
    if (this.packets.size > this.capacity) this.trim();
  }

  reset() {
    this.packets.clear();
    this.markers.clear();
    this.nacks.clear();
    this.nextSequence = null;
    this.highest = null;
    this.waitingSince = null;
    this.consecutiveLate = 0;
    this.pendingLost++;
  }

  dropBefore(sequence) {
    for (const stored of this.packets.keys()) {
      if (sequenceDiff(stored, sequence) < 0) this._deletePacket(stored);
    }
    for (const missing of this.nacks.keys()) {
      if (sequenceDiff(missing, sequence) < 0) this.nacks.delete(missing);
    }
    if (this.highest !== null && sequenceDiff(this.highest, sequence) < 0) this.highest = sequence;
  }

  /**
   * Hands out the frames that are complete, drops a frame that waited too long, and lists the packets to NACK.
   * @param {number} now The current time, in ms
   * @returns {{ frames: Array<{ timestamp: number, payloads: Buffer[] }>, lost: number, nack: number[] }}
   */
  poll(now) {
    const frames = [];
    let lost = this.pendingLost;
    this.pendingLost = 0;
    while (this.nextSequence !== null) {
      const frame = this.collect(this.nextSequence);
      if (frame) {
        frames.push({ timestamp: frame.timestamp, payloads: frame.payloads });
        this.release(this.nextSequence, frame.end);
        this.nextSequence = next(frame.end);
        this.waitingSince = null;
        continue;
      }
      if (this.packets.size === 0) {
        this.waitingSince = null;
        break;
      }
      this.waitingSince ??= now;
      if (now - this.waitingSince < this.maxDelay) break;
      const start = this.nextFrameStart();
      if (start === null) break;
      lost++;
      this.release(this.nextSequence, previous(start));
      this.nextSequence = start;
      this.waitingSince = null;
    }
    this.stats.framesLost += lost;
    return { frames, lost, nack: this.dueNacks(now) };
  }

  // A packet starts a frame when the one before it ended a frame (marker, or another timestamp); with no packet
  // before it, the codec decides from the payload.
  startsFrame(sequence) {
    const packet = this.packets.get(sequence);
    const before = this.packets.get(previous(sequence));
    if (before) return before.marker || before.timestamp !== packet.timestamp;
    return this.isFrameStart(packet.payload);
  }

  collect(start) {
    const first = this.packets.get(start);
    if (!first || !this.markers.has(first.timestamp)) return null;
    const payloads = [];
    for (let sequence = start, count = 0; count < this.capacity; sequence = next(sequence), count++) {
      const packet = this.packets.get(sequence);
      if (!packet || packet.timestamp !== first.timestamp) return null;
      payloads.push(packet.payload);
      if (packet.marker) return { timestamp: first.timestamp, payloads, end: sequence };
    }
    return null;
  }

  // The earliest received packet after the waiting frame that starts another frame.
  nextFrameStart() {
    if (this.highest === null || sequenceDiff(this.highest, this.nextSequence) <= 0) return null;
    const waiting = this.packets.get(this.nextSequence)?.timestamp;
    for (
      let sequence = next(this.nextSequence), steps = 0;
      steps < this.capacity && sequenceDiff(sequence, this.highest) <= 0;
      sequence = next(sequence), steps++
    ) {
      const packet = this.packets.get(sequence);
      if (packet && packet.timestamp !== waiting && this.startsFrame(sequence)) return sequence;
    }
    return null;
  }

  release(from, to) {
    for (let sequence = from; ; sequence = next(sequence)) {
      this._deletePacket(sequence);
      this.nacks.delete(sequence);
      if (sequence === to) break;
    }
  }

  dueNacks(now) {
    const due = [];
    for (const [sequence, state] of this.nacks) {
      const passed = this.nextSequence !== null && sequenceDiff(sequence, this.nextSequence) < 0;
      if (passed || state.count >= this.maxNacks) {
        this.nacks.delete(sequence);
      } else if (now - state.last >= this.nackInterval) {
        state.last = now;
        state.count++;
        due.push(sequence);
      }
    }
    return due;
  }

  // Too many packets held: drop the oldest, and if the waited-for frame went with them, start over at a frame start.
  trim() {
    const sequences = [...this.packets.keys()].sort((a, b) => sequenceDiff(a, b));
    for (const sequence of sequences.slice(0, sequences.length - this.capacity)) this._deletePacket(sequence);
    if (this.nextSequence === null || this.packets.has(this.nextSequence)) return;
    this.pendingLost++;
    this.nextSequence =
      sequences.slice(sequences.length - this.capacity).find(sequence => this.startsFrame(sequence)) ?? null;
    if (this.nextSequence !== null) this.dropBefore(this.nextSequence);
    this.waitingSince = null;
  }
}

module.exports = { JitterBuffer };
