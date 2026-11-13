// public/js/engines/engine-desktop-turbo.js - 4x-6x Multi-Channel Striping & Direct-to-Disk Stream Engine
import { SpeedTracker, crc32Update, formatChecksum, computeSha256, formatChunkTier, frameChunk, unframeChunk } from '../utils.js';

export class DesktopTurboSender {
  constructor(recipe = {}) {
    this.recipe = recipe;
    this.chunkSize = recipe.initialChunkSize || (256 * 1024 - 16);
    this.minChunkSize = recipe.minChunkSize || (64 * 1024 - 16);
    this.maxChunkSize = recipe.maxChunkSize || (256 * 1024 - 16);
    this.currentTransfer = null;
    this.speedTracker = new SpeedTracker();
    this.isPaused = false;
    this.pausePromise = null;
    this.pauseResolver = null;
  }

  async sendFile(file, channels, events) {
    if (!channels || channels.length === 0) {
      throw new Error('No open RTCDataChannels available');
    }

    const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.currentTransfer = { id: fileId, file, cancelled: false, offset: 0, startTime: Date.now() };
    this.speedTracker.reset();
    this.isPaused = false;

    // Send metadata over primary control channel
    const metadata = {
      type: 'file-start',
      id: fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      supportsChecksum: true,
      engine: 'desktop-turbo',
      multiChannel: channels.length > 1,
      channelCount: channels.length
    };
    channels[0].send(JSON.stringify(metadata));
    events.emit('start', metadata);

    let offset = 0;
    const totalBytes = file.size;
    let runningCrc = 0;
    let chunkIndex = 0;

    const bufferLow = this.recipe.bufferLow || (1.5 * 1024 * 1024);
    const bufferHigh = this.recipe.bufferHigh || (4 * 1024 * 1024);
    channels.forEach(ch => { ch.bufferedAmountLowThreshold = bufferLow; });

    const HEADER_SIZE = 16;
    const getSliceSize = () => Math.max(1024, this.chunkSize - HEADER_SIZE);

    const selectChannel = async () => {
      // 1. Opportunistic check
      for (let i = 0; i < channels.length; i++) {
        if (channels[i].bufferedAmount <= bufferLow) return channels[i];
      }

      // 2. Minimum buffered check
      let minBuffered = Infinity;
      let minChannel = channels[0];
      for (let i = 0; i < channels.length; i++) {
        if (channels[i].bufferedAmount < minBuffered) {
          minBuffered = channels[i].bufferedAmount;
          minChannel = channels[i];
        }
      }
      if (minBuffered <= bufferHigh) return minChannel;

      // 3. Await drain from any channel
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
        if (channels[i].bufferedAmount <= bufferLow) return channels[i];
      }
      return minChannel;
    };

    let lastYieldTime = performance.now();
    let nextChunkPromise = file.slice(offset, offset + getSliceSize()).arrayBuffer();

    while (offset < totalBytes) {
      if (this.currentTransfer?.cancelled) {
        events.emit('cancelled', { id: fileId });
        return;
      }

      if (this.isPaused) {
        if (!this.pausePromise) {
          this.pausePromise = new Promise(res => { this.pauseResolver = res; });
        }
        await this.pausePromise;
        lastYieldTime = performance.now();
        if (this.currentTransfer?.cancelled) return;
      }

      // Speed adaptation bounded by recipe
      const currentSpeed = this.speedTracker.smoothedSpeed;
      if (offset >= 64 * 1024 && currentSpeed >= 3 * 1024 * 1024 && this.chunkSize !== this.maxChunkSize) {
        this.chunkSize = this.maxChunkSize;
      }

      const arrayBuffer = await nextChunkPromise;
      const chunkOffset = offset;
      const currentIdx = chunkIndex++;

      // Pre-fetch next slice
      const nextOffset = offset + arrayBuffer.byteLength;
      if (nextOffset < totalBytes) {
        nextChunkPromise = file.slice(nextOffset, nextOffset + getSliceSize()).arrayBuffer();
      }

      // Sequential CRC-32 update on sender
      runningCrc = crc32Update(runningCrc, new Uint8Array(arrayBuffer));

      // Frame chunk with 16-byte PDCK header
      const framedBuffer = frameChunk(currentIdx, chunkOffset, arrayBuffer);

      const targetChannel = await selectChannel();
      targetChannel.send(framedBuffer);

      offset += arrayBuffer.byteLength;
      this.currentTransfer.offset = offset;

      const percent = totalBytes > 0 ? Math.min(100, Math.round((offset / totalBytes) * 100)) : 100;
      const stats = this.speedTracker.update(offset, totalBytes);

      events.emit('progress', {
        id: fileId,
        bytesSent: offset,
        totalBytes,
        percent,
        speedFormatted: stats.speedFormatted,
        etaFormatted: stats.etaFormatted,
        chunkSize: this.chunkSize,
        chunkTier: formatChunkTier(this.chunkSize),
        channelCount: channels.length,
        isPaused: this.isPaused
      });

      const now = performance.now();
      if (now - lastYieldTime > (this.recipe.yieldIntervalMs || 16)) {
        lastYieldTime = now;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    // Await full drain on all striped channels
    await Promise.all(channels.map(ch => {
      if (ch.bufferedAmount === 0) return Promise.resolve();
      return new Promise(resolve => {
        const check = () => {
          if (ch.bufferedAmount === 0) resolve();
          else setTimeout(check, 10);
        };
        check();
      });
    }));

    const crc32Hex = formatChecksum(runningCrc);
    let sha256Hex = null;
    if (file.size <= 10 * 1024 * 1024) {
      try {
        const fullBuffer = await file.arrayBuffer();
        sha256Hex = await computeSha256(fullBuffer);
      } catch (_) {}
    }

    channels[0].send(JSON.stringify({
      type: 'file-end',
      id: fileId,
      crc32: crc32Hex,
      sha256: sha256Hex
    }));

    events.emit('complete', {
      id: fileId,
      name: file.name,
      file,
      totalBytes,
      crc32: crc32Hex,
      sha256: sha256Hex,
      channelCount: channels.length
    });
  }

  pause() {
    this.isPaused = true;
  }

  resume() {
    this.isPaused = false;
    if (this.pauseResolver) {
      this.pauseResolver();
      this.pauseResolver = null;
      this.pausePromise = null;
    }
  }

  cancel() {
    if (this.currentTransfer) {
      this.currentTransfer.cancelled = true;
    }
    this.resume();
  }
}

export class DesktopTurboReceiver {
  constructor(recipe = {}) {
    this.recipe = recipe;
    this.currentFile = null;
    this.speedTracker = new SpeedTracker();
    this.directStreamWritable = null;
    this.isPaused = false;
    this.lastProgressEmit = 0;
  }

  setDirectStreamWritable(stream) {
    this.directStreamWritable = stream;
  }

  handleMetadata(metadata, events) {
    this.speedTracker.reset();
    this.currentFile = {
      id: metadata.id,
      name: metadata.name,
      size: metadata.size,
      mimeType: metadata.mimeType || 'application/octet-stream',
      receivedBytes: 0,
      chunks: [],
      writableStream: this.directStreamWritable,
      streamWritePromise: Promise.resolve(),
      isDirectStream: Boolean(this.directStreamWritable),
      startTime: Date.now()
    };
    events.emit('start', this.currentFile);
  }

  handleChunk(arrayBuffer, events) {
    if (!this.currentFile) return;

    const { chunkIndex, offset, payload } = unframeChunk(arrayBuffer);
    this.currentFile.receivedBytes += payload.byteLength;

    if (this.currentFile.isDirectStream && this.currentFile.writableStream) {
      this.currentFile.streamWritePromise = this.currentFile.streamWritePromise
        .then(async () => {
          if (typeof this.currentFile.writableStream.seek === 'function') {
            await this.currentFile.writableStream.seek(offset);
          }
          await this.currentFile.writableStream.write(payload);
        })
        .catch(err => console.error('[DesktopTurboReceiver] Error writing direct disk chunk:', err));
    } else {
      this.currentFile.chunks[chunkIndex] = payload;
    }

    const totalBytes = this.currentFile.size;
    const now = performance.now();

    if (!this.lastProgressEmit || now - this.lastProgressEmit >= 50 || this.currentFile.receivedBytes >= totalBytes) {
      this.lastProgressEmit = now;
      const percent = totalBytes > 0 ? Math.min(100, Math.round((this.currentFile.receivedBytes / totalBytes) * 100)) : 100;
      const stats = this.speedTracker.update(this.currentFile.receivedBytes, totalBytes);

      events.emit('progress', {
        id: this.currentFile.id,
        bytesReceived: this.currentFile.receivedBytes,
        totalBytes,
        percent,
        speedFormatted: stats.speedFormatted,
        etaFormatted: stats.etaFormatted,
        isDirectStream: this.currentFile.isDirectStream,
        isPaused: this.isPaused
      });
    }
  }

  async handleEnd(endMsg, events) {
    if (!this.currentFile) return;

    let calculatedCrc = null;
    let runningCrc = 0;
    for (let i = 0; i < this.currentFile.chunks.length; i++) {
      const ch = this.currentFile.chunks[i];
      if (ch) runningCrc = crc32Update(runningCrc, new Uint8Array(ch));
    }
    calculatedCrc = formatChecksum(runningCrc);

    const expectedCrc = endMsg.crc32 ? formatChecksum(endMsg.crc32) : null;
    const checksumVerified = expectedCrc ? (calculatedCrc === expectedCrc) : true;

    let blob = null;
    let downloadUrl = null;

    if (this.currentFile.isDirectStream && this.currentFile.writableStream) {
      try {
        await this.currentFile.streamWritePromise;
        await this.currentFile.writableStream.close();
      } catch (err) {
        console.error('[DesktopTurboReceiver] Error closing disk stream:', err);
      }
    } else {
      blob = new Blob(this.currentFile.chunks, { type: this.currentFile.mimeType });
      downloadUrl = URL.createObjectURL(blob);
    }

    const fileInfo = {
      id: this.currentFile.id,
      name: this.currentFile.name,
      size: this.currentFile.size,
      receivedBytes: this.currentFile.receivedBytes,
      mimeType: this.currentFile.mimeType,
      blob,
      downloadUrl,
      isDirectStream: this.currentFile.isDirectStream,
      crc32: calculatedCrc,
      sha256: endMsg.sha256,
      checksumVerified
    };

    this.currentFile.chunks = [];
    this.directStreamWritable = null;
    events.emit('complete', fileInfo);
  }

  cancel() {
    this.currentFile = null;
  }
}
