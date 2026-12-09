// public/js/fileReceiver.js - Multi-DataChannel Reassembly, Direct-to-Disk Stream & Checksums
import { SpeedTracker, crc32Update, formatChecksum, computeSha256, unframeChunk } from './utils.js';

export class FileReceiver {
  constructor() {
    this.currentFile = null;
    this.speedTracker = new SpeedTracker();
    this.listeners = new Map();
    this.directStreamWritable = null;
    this.isPaused = false;
    this.lastProgressEmit = 0;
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
          console.error(`[FileReceiver] Error in listener for ${event}:`, err);
        }
      }
    }
  }

  applyRecipe(recipe) {
    if (!recipe) return;
    this.currentRecipe = recipe;
    console.log(`[FileReceiver] Applied server recipe: ${recipe.policy} (Engine: ${recipe.engineModule})`);
  }

  setDirectStreamWritable(writableStream) {
    this.directStreamWritable = writableStream;
  }

  handleMetadata(metadata) {
    console.log('[FileReceiver] Starting file reception:', metadata);
    this.reset();
    this.speedTracker.reset();
    this.isPaused = false;
    this.lastProgressEmit = 0;

    this.currentFile = {
      id: metadata.id,
      name: metadata.name,
      size: metadata.size,
      mimeType: metadata.mimeType || 'application/octet-stream',
      receivedBytes: 0,
      chunks: [],
      chunkMetadata: [],
      pendingCrcChunks: new Map(),
      nextCrcChunk: 0,
      isFramed: false,
      runningCrc: 0,
      transferError: null,
      streamWriteError: null,
      writableStream: this.directStreamWritable,
      streamWritePromise: Promise.resolve(),
      isDirectStream: Boolean(this.directStreamWritable),
      startTime: Date.now()
    };

    this.emit('start', this.currentFile);
  }

  handleChunk(arrayBuffer) {
    if (!this.currentFile) {
      console.warn('[FileReceiver] Received chunk without active metadata');
      return;
    }

    const file = this.currentFile;
    const { chunkIndex, offset, payload, framed } = unframeChunk(arrayBuffer);

    if (framed) {
      file.isFramed = true;
      if (file.chunkMetadata[chunkIndex]) {
        file.transferError = new Error(`Duplicate chunk received: ${chunkIndex}`);
        return;
      }
      if (offset + payload.byteLength > file.size) {
        file.transferError = new Error(`Chunk exceeds expected file size: ${chunkIndex}`);
        return;
      }

      file.chunkMetadata[chunkIndex] = { offset, length: payload.byteLength };
      file.receivedBytes += payload.byteLength;

      if (file.isDirectStream && file.writableStream) {
        if (chunkIndex === file.nextCrcChunk) {
          file.runningCrc = crc32Update(file.runningCrc, new Uint8Array(payload));
          file.nextCrcChunk++;
          while (file.pendingCrcChunks.has(file.nextCrcChunk)) {
            const nextPayload = file.pendingCrcChunks.get(file.nextCrcChunk);
            file.pendingCrcChunks.delete(file.nextCrcChunk);
            file.runningCrc = crc32Update(file.runningCrc, new Uint8Array(nextPayload));
            file.nextCrcChunk++;
          }
        } else {
          file.pendingCrcChunks.set(chunkIndex, payload);
        }

        // Direct stream: seek to chunk's exact byte offset and write non-blocking
        this.queueDirectWrite(file, offset, payload);
      } else {
        // Store in index-ordered array for out-of-order multi-channel reassembly
        file.chunks[chunkIndex] = payload;
      }
    } else {
      // Legacy sequential unframed fallback
      const uint8 = new Uint8Array(arrayBuffer);
      file.runningCrc = crc32Update(file.runningCrc, uint8);
      const offset = file.receivedBytes;
      file.receivedBytes += arrayBuffer.byteLength;

      if (file.isDirectStream && file.writableStream) {
        this.queueDirectWrite(file, offset, arrayBuffer);
      } else {
        file.chunks.push(arrayBuffer);
      }
    }

    const totalBytes = file.size;
    const now = performance.now();

    // High-performance throttling: Update UI progress at ~20 FPS (every 50ms) or at 100% completion
    if (!this.lastProgressEmit || now - this.lastProgressEmit >= 50 || file.receivedBytes >= totalBytes) {
      this.lastProgressEmit = now;
      const percent = totalBytes > 0 
        ? Math.min(100, Math.round((file.receivedBytes / totalBytes) * 100))
        : 100;
      const stats = this.speedTracker.update(file.receivedBytes, totalBytes);

      this.emit('progress', {
        id: file.id,
        bytesReceived: file.receivedBytes,
        totalBytes,
        percent,
        speedFormatted: stats.speedFormatted,
        etaFormatted: stats.etaFormatted,
        isDirectStream: file.isDirectStream,
        isPaused: this.isPaused
      });
    }
  }

  queueDirectWrite(file, offset, payload) {
    file.streamWritePromise = file.streamWritePromise.then(async () => {
      if (file.streamWriteError) return;
      try {
        if (typeof file.writableStream.seek === 'function') {
          await file.writableStream.seek(offset);
        }
        await file.writableStream.write(payload);
      } catch (err) {
        file.streamWriteError = err;
        console.error('[FileReceiver] Error writing direct stream chunk:', err);
      }
    });
  }

  async handleEnd(endMsg) {
    if (!this.currentFile) return;

    const file = this.currentFile;
    console.log(`[FileReceiver] Reassembling file: ${file.name} (${file.receivedBytes} bytes)`);

    try {
      if (file.transferError) throw file.transferError;
      if (file.receivedBytes !== file.size) {
        throw new Error(`Incomplete file: received ${file.receivedBytes} of ${file.size} bytes`);
      }

      if (file.isFramed) {
        let expectedOffset = 0;
        for (let i = 0; i < file.chunkMetadata.length; i++) {
          const chunk = file.chunkMetadata[i];
          if (!chunk || chunk.offset !== expectedOffset) {
            throw new Error(`Missing or out-of-order file chunk: ${i}`);
          }
          expectedOffset += chunk.length;
        }
        if (expectedOffset !== file.size) {
          throw new Error(`Received chunks cover ${expectedOffset} of ${file.size} bytes`);
        }
        if (file.isDirectStream && file.nextCrcChunk !== file.chunkMetadata.length) {
          throw new Error('Cannot verify all streamed file chunks');
        }
      }

      const calculatedCrc = formatChecksum(file.isFramed && !file.isDirectStream
        ? file.chunks.reduce(
          (crc, chunk) => crc32Update(crc, new Uint8Array(chunk)),
          0
        )
        : file.runningCrc);
      const expectedCrc = endMsg.crc32 ? formatChecksum(endMsg.crc32) : null;
      if (!expectedCrc) throw new Error('Sender did not provide a file checksum');
      const checksumVerified = calculatedCrc === expectedCrc;
      console.log(`[FileReceiver] Checksum check: calculated=${calculatedCrc}, expected=${expectedCrc}, match=${checksumVerified}`);
      if (!checksumVerified) throw new Error('File checksum verification failed');

      let blob = null;
      let downloadUrl = null;
      let calculatedSha256 = null;

      if (file.isDirectStream && file.writableStream) {
        await file.streamWritePromise;
        if (file.streamWriteError) {
          throw new Error(`Could not write received file: ${file.streamWriteError.message}`);
        }
        await file.writableStream.close();
        console.log('[FileReceiver] Direct-to-Disk stream closed successfully');
      } else {
        // Blob reconstruction in exact chunk index sequence
        blob = new Blob(file.chunks, { type: file.mimeType });
        downloadUrl = URL.createObjectURL(blob);
        file.downloadUrl = downloadUrl;

        // Calculate SHA-256 for verification if provided (for files <= 10MB)
        if (endMsg.sha256 && file.size <= 10 * 1024 * 1024) {
          try {
            const buf = await blob.arrayBuffer();
            calculatedSha256 = await computeSha256(buf);
          } catch (err) {
            console.warn('[FileReceiver] SHA-256 verification unavailable:', err);
          }
          if (calculatedSha256 && calculatedSha256.toLowerCase() !== endMsg.sha256.toLowerCase()) {
            throw new Error('File SHA-256 verification failed');
          }
        }
      }

      const fileInfo = {
        id: file.id,
        name: file.name,
        size: file.size,
        receivedBytes: file.receivedBytes,
        mimeType: file.mimeType,
        blob,
        downloadUrl,
        isDirectStream: file.isDirectStream,
        crc32: calculatedCrc,
        sha256: calculatedSha256 || endMsg.sha256,
        checksumVerified: true
      };

      // Clear memory buffer
      file.chunks = [];
      this.currentFile = null;
      this.directStreamWritable = null;

      this.emit('complete', fileInfo);
    } catch (err) {
      console.error('[FileReceiver] Error finishing file reception:', err);
      if (file.isDirectStream && file.writableStream) {
        await file.streamWritePromise;
        try {
          await file.writableStream.abort(err);
        } catch (abortError) {
          console.error('[FileReceiver] Error aborting incomplete disk stream:', abortError);
        }
      }
      if (file.downloadUrl) URL.revokeObjectURL(file.downloadUrl);
      file.chunks = [];
      this.currentFile = null;
      this.directStreamWritable = null;
      this.emit('error', err);
      throw err;
    }
  }

  pause(dataChannel) {
    if (this.currentFile && !this.isPaused) {
      this.isPaused = true;
      if (dataChannel && dataChannel.readyState === 'open') {
        try {
          dataChannel.send(JSON.stringify({
            type: 'file-pause',
            id: this.currentFile.id
          }));
        } catch (_) {}
      }
      this.emit('pause', { id: this.currentFile.id });
    }
  }

  resume(dataChannel) {
    if (this.currentFile && this.isPaused) {
      this.isPaused = false;
      if (dataChannel && dataChannel.readyState === 'open') {
        try {
          dataChannel.send(JSON.stringify({
            type: 'file-resume',
            id: this.currentFile.id
          }));
        } catch (_) {}
      }
      this.emit('resume', { id: this.currentFile.id });
    }
  }

  handlePause() {
    if (this.currentFile && !this.isPaused) {
      this.isPaused = true;
      this.emit('pause', { id: this.currentFile.id, remote: true });
    }
  }

  handleResume() {
    if (this.currentFile && this.isPaused) {
      this.isPaused = false;
      this.emit('resume', { id: this.currentFile.id, remote: true });
    }
  }

  getResumeInfo() {
    if (!this.currentFile) return null;
    return {
      id: this.currentFile.id,
      receivedBytes: this.currentFile.receivedBytes
    };
  }

  cancel(dataChannel) {
    if (!this.currentFile) return;
    const id = this.currentFile.id;
    console.log(`[FileReceiver] Cancelling incoming transfer for ${this.currentFile.name}`);

    if (dataChannel && dataChannel.readyState === 'open') {
      try {
        dataChannel.send(JSON.stringify({ type: 'file-cancel', id }));
      } catch (_) {}
    }

    this.reset();
    this.emit('cancelled', { id, initiator: true });
  }

  handleCancel(cancelMsg) {
    if (!this.currentFile) return;
    console.log(`[FileReceiver] Transfer was cancelled remotely for ${this.currentFile.name}`);
    const id = this.currentFile.id;
    this.reset();
    this.emit('cancelled', { id, initiator: false });
  }

  reset() {
    if (this.currentFile) {
      if (this.currentFile.isDirectStream && this.currentFile.writableStream) {
        try {
          this.currentFile.writableStream.abort();
        } catch (_) {}
      }
      this.currentFile.chunks = [];
      if (this.currentFile.downloadUrl) {
        URL.revokeObjectURL(this.currentFile.downloadUrl);
      }
    }
    this.currentFile = null;
    this.directStreamWritable = null;
    this.isPaused = false;
    this.lastProgressEmit = 0;
  }
}
