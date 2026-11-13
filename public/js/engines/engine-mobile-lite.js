// public/js/engines/engine-mobile-lite.js - Ultralight, Low-Memory Mobile Transfer Engine
import { crc32Update, formatChecksum, computeSha256, formatChunkTier, frameChunk, unframeChunk } from '../utils.js';

export class MobileLiteSender {
  constructor(recipe = {}) {
    this.recipe = recipe;
    this.chunkSize = recipe.initialChunkSize || (64 * 1024 - 16);
    this.currentTransfer = null;
    this.isPaused = false;
    this.pausePromise = null;
    this.pauseResolver = null;
  }

  async sendFile(file, channels, events) {
    const channel = channels[0];
    if (!channel || channel.readyState !== 'open') {
      throw new Error('No open data channel available for mobile sender');
    }

    const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.currentTransfer = { id: fileId, file, cancelled: false, offset: 0 };
    this.isPaused = false;

    // Send metadata
    const metadata = {
      type: 'file-start',
      id: fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      supportsChecksum: true,
      engine: 'mobile-lite',
      multiChannel: channels.length > 1,
      channelCount: channels.length
    };
    channel.send(JSON.stringify(metadata));
    events.emit('start', metadata);

    let offset = 0;
    const totalBytes = file.size;
    let runningCrc = 0;
    let chunkIndex = 0;

    const bufferLow = this.recipe.bufferLow || (300 * 1024);
    const bufferHigh = this.recipe.bufferHigh || (1024 * 1024);
    channel.bufferedAmountLowThreshold = bufferLow;

    const HEADER_SIZE = 16;
    const sliceSize = Math.max(1024, this.chunkSize - HEADER_SIZE);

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
        if (this.currentTransfer?.cancelled) return;
      }

      // Backpressure wait
      if (channel.bufferedAmount > bufferHigh) {
        await new Promise(resolve => {
          if (channel.bufferedAmount <= bufferLow) return resolve();
          const onLow = () => {
            channel.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          channel.addEventListener('bufferedamountlow', onLow);
        });
      }

      // Read slice
      const rawSlice = await file.slice(offset, offset + sliceSize).arrayBuffer();
      const uint8 = new Uint8Array(rawSlice);
      runningCrc = crc32Update(runningCrc, uint8);

      const framed = frameChunk(chunkIndex++, offset, rawSlice);
      channel.send(framed);

      offset += rawSlice.byteLength;
      this.currentTransfer.offset = offset;

      const percent = totalBytes > 0 ? Math.min(100, Math.round((offset / totalBytes) * 100)) : 100;
      events.emit('progress', {
        id: fileId,
        bytesSent: offset,
        totalBytes,
        percent,
        chunkSize: this.chunkSize,
        chunkTier: formatChunkTier(this.chunkSize),
        channelCount: 1,
        isPaused: this.isPaused
      });

      // Cooperative yield for low-spec mobile UI
      await new Promise(r => setTimeout(r, 0));
    }

    // Wait for channel buffer to drain
    while (channel.bufferedAmount > 0) {
      await new Promise(r => setTimeout(r, 20));
    }

    const crc32Hex = formatChecksum(runningCrc);
    let sha256Hex = null;
    if (file.size <= 10 * 1024 * 1024) {
      try {
        const full = await file.arrayBuffer();
        sha256Hex = await computeSha256(full);
      } catch (_) {}
    }

    channel.send(JSON.stringify({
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
      sha256: sha256Hex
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

export class MobileLiteReceiver {
  constructor(recipe = {}) {
    this.recipe = recipe;
    this.currentFile = null;
    this.isPaused = false;
  }

  handleMetadata(metadata, events) {
    this.currentFile = {
      id: metadata.id,
      name: metadata.name,
      size: metadata.size,
      mimeType: metadata.mimeType || 'application/octet-stream',
      receivedBytes: 0,
      chunks: [],
      startTime: Date.now()
    };
    events.emit('start', this.currentFile);
  }

  handleChunk(arrayBuffer, events) {
    if (!this.currentFile) return;

    const { chunkIndex, payload } = unframeChunk(arrayBuffer);
    this.currentFile.chunks[chunkIndex] = payload;
    this.currentFile.receivedBytes += payload.byteLength;

    const totalBytes = this.currentFile.size;
    const percent = totalBytes > 0 ? Math.min(100, Math.round((this.currentFile.receivedBytes / totalBytes) * 100)) : 100;

    events.emit('progress', {
      id: this.currentFile.id,
      bytesReceived: this.currentFile.receivedBytes,
      totalBytes,
      percent,
      isDirectStream: false,
      isPaused: this.isPaused
    });
  }

  async handleEnd(endMsg, events) {
    if (!this.currentFile) return;

    let runningCrc = 0;
    for (let i = 0; i < this.currentFile.chunks.length; i++) {
      const ch = this.currentFile.chunks[i];
      if (ch) runningCrc = crc32Update(runningCrc, new Uint8Array(ch));
    }
    const calculatedCrc = formatChecksum(runningCrc);
    const expectedCrc = endMsg.crc32 ? formatChecksum(endMsg.crc32) : null;
    const checksumVerified = expectedCrc ? (calculatedCrc === expectedCrc) : true;

    const blob = new Blob(this.currentFile.chunks, { type: this.currentFile.mimeType });
    const downloadUrl = URL.createObjectURL(blob);

    const fileInfo = {
      id: this.currentFile.id,
      name: this.currentFile.name,
      size: this.currentFile.size,
      receivedBytes: this.currentFile.receivedBytes,
      mimeType: this.currentFile.mimeType,
      blob,
      downloadUrl,
      isDirectStream: false,
      crc32: calculatedCrc,
      sha256: endMsg.sha256,
      checksumVerified
    };

    this.currentFile.chunks = [];
    events.emit('complete', fileInfo);
  }

  cancel() {
    this.currentFile = null;
  }
}
