// public/js/fileSender.js - Speed-Driven Adaptive Chunking, Non-Blocking Backpressure & Bulletproof Pause/Resume
import { SpeedTracker, crc32Update, formatChecksum, computeSha256, formatChunkTier } from './utils.js';
import { NETWORK_PROFILES } from './networkDetector.js';

export class FileSender {
  constructor(initialChunkSize = 64 * 1024) {
    this.currentProfile = NETWORK_PROFILES.WIFI_BROADBAND;
    this.minChunkSize = this.currentProfile.minChunkSize;
    this.midChunkSize = this.currentProfile.midChunkSize;
    this.maxChunkSize = this.currentProfile.maxChunkSize;
    this.chunkSize = initialChunkSize;
    this.currentTransfer = null;
    this.speedTracker = new SpeedTracker();
    this.dataChannel = null;
    this.listeners = new Map();
    this.isPaused = false;
    this.pausePromise = null;
    this.pauseResolver = null;
  }

  applyProfile(profile) {
    if (!profile) return;
    this.currentProfile = profile;
    this.minChunkSize = profile.minChunkSize;
    this.midChunkSize = profile.midChunkSize;
    this.maxChunkSize = profile.maxChunkSize;
    this.chunkSize = Math.min(this.chunkSize || profile.initialChunkSize, profile.maxChunkSize);
    console.log(`[FileSender] Applied network profile: ${profile.label} (Max: ${profile.maxChunkSize / 1024}KB, High Watermark: ${profile.bufferHigh / 1024}KB)`);
  }

  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(callback);
    return () => this.off(event, callback);
  }

  off(event, callback) {
    if (this.listeners.has(event)) {
      this.listeners.get(event).delete(callback);
    }
  }

  emit(event, data) {
    if (this.listeners.has(event)) {
      for (const callback of this.listeners.get(event)) {
        try {
          callback(data);
        } catch (err) {
          console.error(`[FileSender] Error in listener for ${event}:`, err);
        }
      }
    }
  }

  async sendFile(file, dataChannel) {
    if (!file) throw new Error('No file provided');
    if (!dataChannel || dataChannel.readyState !== 'open') {
      throw new Error('RTCDataChannel is not open');
    }

    this.dataChannel = dataChannel;
    this.speedTracker.reset();
    this.isPaused = false;
    this.pausePromise = null;
    this.pauseResolver = null;
    this.chunkSize = this.minChunkSize; // Start at 64 KB safe baseline

    const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.currentTransfer = {
      id: fileId,
      file,
      cancelled: false,
      offset: 0,
      startTime: Date.now()
    };

    console.log(`[FileSender] Starting speed-adaptive transfer: ${file.name} (${file.size} bytes)`);

    // 1. Send File Metadata (Control Message)
    const metadata = {
      type: 'file-start',
      id: fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      supportsChecksum: true
    };
    dataChannel.send(JSON.stringify(metadata));
    this.emit('start', metadata);

    // 2. Stream File Chunks with Dynamic Backpressure & Continuous Speed Adaptation
    let offset = this.currentTransfer.offset;
    const totalBytes = file.size;
    let runningCrc = 0;
    let chunkCount = 0;
    const profile = this.currentProfile || NETWORK_PROFILES.WIFI_BROADBAND;

    const getWatermarks = (size) => {
      return {
        high: profile.bufferHigh || Math.max(3 * 1024 * 1024, size * 12),
        low: profile.bufferLow || Math.max(1024 * 1024, size * 4)
      };
    };

    let { high: bufferHigh, low: bufferLow } = getWatermarks(this.chunkSize);
    dataChannel.bufferedAmountLowThreshold = bufferLow;

    const waitForBufferDrain = () => {
      const waitStart = performance.now();
      return new Promise((resolve) => {
        if (dataChannel.bufferedAmount <= bufferLow) {
          resolve(performance.now() - waitStart);
        } else {
          const onLow = () => {
            dataChannel.removeEventListener('bufferedamountlow', onLow);
            resolve(performance.now() - waitStart);
          };
          dataChannel.addEventListener('bufferedamountlow', onLow);
        }
      });
    };

    let lastYieldTime = performance.now();

    // Pipelined Disk Slicing: Pre-fetch first chunk asynchronously
    let nextChunkPromise = file.slice(offset, offset + this.chunkSize).arrayBuffer();

    while (offset < totalBytes) {
      if (this.currentTransfer.cancelled) {
        console.log(`[FileSender] Transfer cancelled for ${file.name}`);
        this.emit('cancelled', { id: fileId });
        return;
      }

      // Handle seeking (e.g. resume from offset)
      if (this.currentTransfer.offset !== offset) {
        offset = this.currentTransfer.offset;
        nextChunkPromise = file.slice(offset, offset + this.chunkSize).arrayBuffer();
      }

      // Check if paused - immediately await pausePromise
      if (this.isPaused) {
        if (!this.pausePromise) {
          this.pausePromise = new Promise((resolve) => {
            this.pauseResolver = resolve;
          });
        }
        await this.pausePromise;
        lastYieldTime = performance.now();
        if (this.currentTransfer.cancelled) return;
      }

      // Dynamic Backpressure Control
      if (dataChannel.bufferedAmount > bufferHigh) {
        await waitForBufferDrain();
        lastYieldTime = performance.now(); // Awaiting event loop already yielded
      }

      // Continuous On-Time Speed-Driven Chunk Adaptation (bounded by active profile ceiling)
      const currentSpeed = this.speedTracker.smoothedSpeed;
      if (offset >= 64 * 1024) {
        if (currentSpeed >= 3.5 * 1024 * 1024 && this.maxChunkSize >= 256 * 1024) {
          if (this.chunkSize !== this.maxChunkSize) {
            this.chunkSize = this.maxChunkSize;
            const updated = getWatermarks(this.chunkSize);
            bufferHigh = updated.high;
            bufferLow = updated.low;
            dataChannel.bufferedAmountLowThreshold = bufferLow;
          }
        } else if (currentSpeed >= 1.2 * 1024 * 1024 && this.maxChunkSize >= 128 * 1024) {
          if (this.chunkSize !== this.midChunkSize && this.chunkSize !== this.maxChunkSize) {
            this.chunkSize = this.midChunkSize;
            const updated = getWatermarks(this.chunkSize);
            bufferHigh = updated.high;
            bufferLow = updated.low;
            dataChannel.bufferedAmountLowThreshold = bufferLow;
          }
        }
      }

      const arrayBuffer = await nextChunkPromise;

      // Immediately initiate background disk read for NEXT chunk in parallel with send
      const nextOffset = offset + arrayBuffer.byteLength;
      if (nextOffset < totalBytes) {
        nextChunkPromise = file.slice(nextOffset, nextOffset + this.chunkSize).arrayBuffer();
      }

      const uint8 = new Uint8Array(arrayBuffer);
      // Incremental streaming CRC-32 update
      runningCrc = crc32Update(runningCrc, uint8);

      try {
        dataChannel.send(arrayBuffer);
      } catch (err) {
        console.error('[FileSender] Error sending chunk:', err);
        this.emit('error', err);
        throw err;
      }

      offset += arrayBuffer.byteLength;
      this.currentTransfer.offset = offset;
      chunkCount++;

      const percent = totalBytes > 0 ? Math.min(100, Math.round((offset / totalBytes) * 100)) : 100;
      const stats = this.speedTracker.update(offset, totalBytes);
      const chunkTier = formatChunkTier(this.chunkSize);

      this.emit('progress', {
        id: fileId,
        bytesSent: offset,
        totalBytes,
        percent,
        speedFormatted: stats.speedFormatted,
        etaFormatted: stats.etaFormatted,
        chunkSize: this.chunkSize,
        chunkTier,
        isPaused: this.isPaused
      });

      // 60 FPS Event Loop Yielding: only yield if 16ms have elapsed without a yield
      const now = performance.now();
      if (now - lastYieldTime > 16) {
        lastYieldTime = now;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    // 3. Compute Cryptographic Checksums (CRC-32 always bit-for-bit, SHA-256 for files <= 10MB)
    const crc32Hex = formatChecksum(runningCrc);
    let sha256Hex = null;
    if (file.size <= 10 * 1024 * 1024) {
      try {
        const fullBuffer = await file.arrayBuffer();
        sha256Hex = await computeSha256(fullBuffer);
      } catch (e) {
        console.warn('[FileSender] Optional SHA-256 calculation skipped:', e);
      }
    }

    // 4. Send Completion Message with Checksums
    const endMsg = {
      type: 'file-end',
      id: fileId,
      crc32: crc32Hex,
      sha256: sha256Hex
    };
    dataChannel.send(JSON.stringify(endMsg));
    console.log(`[FileSender] Completed transfer for ${file.name} (CRC32: ${crc32Hex})`);

    this.emit('complete', {
      id: fileId,
      name: file.name,
      file,
      totalBytes,
      crc32: crc32Hex,
      sha256: sha256Hex
    });

    this.currentTransfer = null;
  }

  pause() {
    if (this.currentTransfer && !this.isPaused) {
      this.isPaused = true;
      if (!this.pausePromise) {
        this.pausePromise = new Promise((resolve) => {
          this.pauseResolver = resolve;
        });
      }
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send(JSON.stringify({
            type: 'file-pause',
            id: this.currentTransfer.id
          }));
        } catch (_) {}
      }
      this.emit('pause', { id: this.currentTransfer.id });
    }
  }

  resume() {
    if (this.currentTransfer && this.isPaused) {
      this.isPaused = false;
      if (this.pauseResolver) {
        const resolve = this.pauseResolver;
        this.pauseResolver = null;
        this.pausePromise = null;
        resolve();
      }
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send(JSON.stringify({
            type: 'file-resume',
            id: this.currentTransfer.id
          }));
        } catch (_) {}
      }
      this.emit('resume', { id: this.currentTransfer.id });
    }
  }

  handleRemotePause() {
    if (this.currentTransfer && !this.isPaused) {
      this.isPaused = true;
      if (!this.pausePromise) {
        this.pausePromise = new Promise((resolve) => {
          this.pauseResolver = resolve;
        });
      }
      this.emit('pause', { id: this.currentTransfer.id, remote: true });
    }
  }

  handleRemoteResume() {
    if (this.currentTransfer && this.isPaused) {
      this.isPaused = false;
      if (this.pauseResolver) {
        const resolve = this.pauseResolver;
        this.pauseResolver = null;
        this.pausePromise = null;
        resolve();
      }
      this.emit('resume', { id: this.currentTransfer.id, remote: true });
    }
  }

  seekTo(offset) {
    if (this.currentTransfer) {
      this.currentTransfer.offset = Math.min(offset, this.currentTransfer.file.size);
      console.log(`[FileSender] Resuming from offset ${this.currentTransfer.offset}`);
    }
  }

  cancel() {
    if (this.currentTransfer && !this.currentTransfer.cancelled) {
      this.currentTransfer.cancelled = true;
      if (this.pauseResolver) {
        const resolve = this.pauseResolver;
        this.pauseResolver = null;
        this.pausePromise = null;
        resolve();
      }
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send(JSON.stringify({
            type: 'file-cancel',
            id: this.currentTransfer.id
          }));
        } catch (_) {}
      }
      this.emit('cancelled', { id: this.currentTransfer.id });
      this.currentTransfer = null;
      this.isPaused = false;
    }
  }

  handleRemoteCancel() {
    if (this.currentTransfer) {
      this.currentTransfer.cancelled = true;
      if (this.pauseResolver) {
        const resolve = this.pauseResolver;
        this.pauseResolver = null;
        this.pausePromise = null;
        resolve();
      }
      const id = this.currentTransfer.id;
      this.currentTransfer = null;
      this.isPaused = false;
      this.emit('cancelled', { id, remote: true });
    }
  }
}
