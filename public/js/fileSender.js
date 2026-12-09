// public/js/fileSender.js - Speed-Driven Multi-DataChannel Striping & Dynamic Backpressure
import { SpeedTracker, crc32Update, formatChecksum, computeSha256, formatChunkTier, frameChunk } from './utils.js';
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
    this.dataChannels = [];
    this.dataChannel = null;
    this.listeners = new Map();
    this.isPaused = false;
    this.pausePromise = null;
    this.pauseResolver = null;
    this.pendingReceipt = null;
  }

  applyRecipe(recipe) {
    if (!recipe) return;
    this.currentRecipe = recipe;
    this.minChunkSize = recipe.minChunkSize || this.minChunkSize;
    this.maxChunkSize = recipe.maxChunkSize || this.maxChunkSize;
    this.chunkSize = recipe.initialChunkSize || this.chunkSize;
    console.log(`[FileSender] Applied server recipe: ${recipe.policy} (Chunk: ${Math.round(this.chunkSize / 1024)}KB, Channels: ${recipe.channelCount})`);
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

  async sendFile(file, dataChannelOrPool) {
    if (!file) throw new Error('No file provided');

    let channels = Array.isArray(dataChannelOrPool)
      ? dataChannelOrPool.filter(c => c && c.readyState === 'open')
      : (dataChannelOrPool && dataChannelOrPool.readyState === 'open' ? [dataChannelOrPool] : []);

    if (channels.length === 0) {
      throw new Error('No open RTCDataChannels available');
    }

    if (this.currentRecipe?.channelCount && channels.length > this.currentRecipe.channelCount) {
      channels = channels.slice(0, this.currentRecipe.channelCount);
    }
    this.dataChannels = channels;
    this.dataChannel = channels[0];
    this.speedTracker.reset();
    this.isPaused = false;
    this.pausePromise = null;
    this.pauseResolver = null;
    this.chunkSize = this.minChunkSize;

    const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.currentTransfer = {
      id: fileId,
      file,
      cancelled: false,
      offset: 0,
      startTime: Date.now()
    };

    console.log(`[FileSender] Starting multi-channel transfer: ${file.name} (${file.size} bytes) across ${channels.length} data channel(s)`);

    // 1. Send File Metadata (Control Message)
    const metadata = {
      type: 'file-start',
      id: fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      supportsChecksum: true,
      multiChannel: channels.length > 1,
      channelCount: channels.length
    };
    this.dataChannel.send(JSON.stringify(metadata));
    this.emit('start', metadata);

    // 2. Stream File Chunks with Opportunistic Multi-Channel Load Balancing
    let offset = this.currentTransfer.offset;
    const totalBytes = file.size;
    let runningCrc = 0;
    let chunkIndex = 0;
    const profile = this.currentProfile || NETWORK_PROFILES.WIFI_BROADBAND;

    const getWatermarks = (size) => {
      return {
        high: profile.bufferHigh || Math.max(3 * 1024 * 1024, size * 12),
        low: profile.bufferLow || Math.max(1024 * 1024, size * 4)
      };
    };

    let { high: bufferHigh, low: bufferLow } = getWatermarks(this.chunkSize);
    for (const ch of channels) {
      ch.bufferedAmountLowThreshold = bufferLow;
    }

    const HEADER_SIZE = 16;
    const getSliceSize = () => Math.max(1024, this.chunkSize - HEADER_SIZE);

    const selectChannel = async () => {
      // Opportunistic check: any channel below bufferLow is ready immediately
      for (let i = 0; i < channels.length; i++) {
        if (channels[i].bufferedAmount <= bufferLow) {
          return channels[i];
        }
      }

      // Check for lowest buffered amount
      let minBuffered = Infinity;
      let minChannel = channels[0];
      for (let i = 0; i < channels.length; i++) {
        if (channels[i].bufferedAmount < minBuffered) {
          minBuffered = channels[i].bufferedAmount;
          minChannel = channels[i];
        }
      }

      if (minBuffered <= bufferHigh) {
        return minChannel;
      }

      // All channels exceed high watermark: wait for ANY channel to drain
      await Promise.race(channels.map(ch => {
        if (ch.bufferedAmount <= bufferLow) return Promise.resolve();
        return new Promise(resolve => {
          const onLow = () => {
            ch.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          ch.addEventListener('bufferedamountlow', onLow);
        });
      }));

      for (let i = 0; i < channels.length; i++) {
        if (channels[i].bufferedAmount <= bufferLow) {
          return channels[i];
        }
      }
      return minChannel;
    };

    let lastYieldTime = performance.now();
    let nextChunkPromise = file.slice(offset, offset + getSliceSize()).arrayBuffer();

    while (offset < totalBytes) {
      if (!this.currentTransfer || this.currentTransfer.cancelled) {
        console.log(`[FileSender] Transfer cancelled for ${file.name}`);
        return;
      }

      // Handle seeking (resume)
      if (this.currentTransfer.offset !== offset) {
        offset = this.currentTransfer.offset;
        nextChunkPromise = file.slice(offset, offset + getSliceSize()).arrayBuffer();
      }

      // Handle pause
      if (this.isPaused) {
        if (!this.pausePromise) {
          this.pausePromise = new Promise((resolve) => {
            this.pauseResolver = resolve;
          });
        }
        await this.pausePromise;
        lastYieldTime = performance.now();
        if (!this.currentTransfer || this.currentTransfer.cancelled) return;
      }

      // Continuous Speed Adaptation
      const currentSpeed = this.speedTracker.smoothedSpeed;
      if (offset >= 64 * 1024) {
        if (currentSpeed >= 3.5 * 1024 * 1024 && this.maxChunkSize >= 256 * 1024) {
          if (this.chunkSize !== this.maxChunkSize) {
            this.chunkSize = this.maxChunkSize;
            const updated = getWatermarks(this.chunkSize);
            bufferHigh = updated.high;
            bufferLow = updated.low;
            channels.forEach(ch => ch.bufferedAmountLowThreshold = bufferLow);
          }
        } else if (currentSpeed >= 1.2 * 1024 * 1024 && this.maxChunkSize >= 128 * 1024) {
          if (this.chunkSize !== this.midChunkSize && this.chunkSize !== this.maxChunkSize) {
            this.chunkSize = this.midChunkSize;
            const updated = getWatermarks(this.chunkSize);
            bufferHigh = updated.high;
            bufferLow = updated.low;
            channels.forEach(ch => ch.bufferedAmountLowThreshold = bufferLow);
          }
        }
      }

      const arrayBuffer = await nextChunkPromise;
      const chunkOffset = offset;
      const currentIdx = chunkIndex++;

      // Pre-fetch next chunk asynchronously
      const nextOffset = offset + arrayBuffer.byteLength;
      if (nextOffset < totalBytes) {
        nextChunkPromise = file.slice(nextOffset, nextOffset + getSliceSize()).arrayBuffer();
      }

      // Sequential CRC-32 update on sender
      const uint8 = new Uint8Array(arrayBuffer);
      runningCrc = crc32Update(runningCrc, uint8);

      // Frame chunk with 16-byte PDCK header for index & offset
      const framedBuffer = frameChunk(currentIdx, chunkOffset, arrayBuffer);

      // Select fastest available channel & dispatch
      const targetChannel = await selectChannel();
      try {
        targetChannel.send(framedBuffer);
      } catch (err) {
        console.error('[FileSender] Error sending chunk:', err);
        this.emit('error', err);
        throw err;
      }

      offset += arrayBuffer.byteLength;
      this.currentTransfer.offset = offset;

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
        channelCount: channels.length,
        isPaused: this.isPaused
      });

      // 60 FPS Event Loop Yielding
      const now = performance.now();
      if (now - lastYieldTime > 16) {
        lastYieldTime = now;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    // 3. Wait for all channels to drain to 0
    await Promise.all(channels.map(ch => {
      if (ch.bufferedAmount === 0) return Promise.resolve();
      return new Promise(resolve => {
        const checkDrain = () => {
          if (ch.bufferedAmount === 0) {
            resolve();
          } else {
            setTimeout(checkDrain, 15);
          }
        };
        checkDrain();
      });
    }));

    // 4. Compute Cryptographic Checksums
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

    // 5. Send Completion Message with Checksums over control channel
    const endMsg = {
      type: 'file-end',
      id: fileId,
      crc32: crc32Hex,
      sha256: sha256Hex
    };
    const receiptPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.pendingReceipt?.id === fileId) this.pendingReceipt = null;
        reject(new Error(`Timed out waiting for receiver verification of "${file.name}"`));
      }, 60_000);
      this.pendingReceipt = {
        id: fileId,
        expectedBytes: totalBytes,
        resolve,
        reject,
        timeout
      };
    });

    try {
      this.dataChannel.send(JSON.stringify(endMsg));
    } catch (err) {
      this.rejectPendingReceipt(err);
    }

    await receiptPromise;
    console.log(`[FileSender] Completed transfer for ${file.name} (CRC32: ${crc32Hex}) across ${channels.length} channel(s)`);

    this.emit('complete', {
      id: fileId,
      name: file.name,
      file,
      totalBytes,
      crc32: crc32Hex,
      sha256: sha256Hex,
      channelCount: channels.length
    });
  }

  handleReceiveResult(message) {
    const pending = this.pendingReceipt;
    if (!pending || pending.id !== message.id) return false;

    clearTimeout(pending.timeout);
    this.pendingReceipt = null;
    if (message.type === 'file-receive-reject') {
      pending.reject(new Error(message.reason || 'Receiver rejected the file'));
    } else if (message.checksumVerified !== true || message.receivedBytes !== pending.expectedBytes) {
      pending.reject(new Error('Receiver could not verify the complete file'));
    } else {
      pending.resolve(message);
    }
    return true;
  }

  rejectPendingReceipt(error) {
    if (!this.pendingReceipt) return;
    const pending = this.pendingReceipt;
    this.pendingReceipt = null;
    clearTimeout(pending.timeout);
    pending.reject(error);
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
      this.rejectPendingReceipt(new Error('Transfer cancelled'));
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
      this.rejectPendingReceipt(new Error('Transfer cancelled by peer'));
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
