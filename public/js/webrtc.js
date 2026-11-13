// public/js/webrtc.js - Multi-DataChannel High-Speed WebRTC Manager

export class WebRTCManager {
  constructor(signalingClient, numChannels = 4) {
    this.signaling = signalingClient;
    this.peerConnection = null;
    this.dataChannel = null;
    this.dataChannels = [];
    this.numChannels = numChannels;
    this.hasEmittedOpen = false;
    this.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    this.iceCandidateQueue = [];
    this.listeners = new Map();
    this.isInitiator = false;
    this.setupSignalingListeners();
  }

  setIsInitiator(isInitiator) {
    this.isInitiator = Boolean(isInitiator);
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

  emit(event, data, extra) {
    if (this.listeners.has(event)) {
      for (const callback of this.listeners.get(event)) {
        try {
          callback(data, extra);
        } catch (err) {
          console.error(`[WebRTCManager] Error in listener for ${event}:`, err);
        }
      }
    }
  }

  async loadConfig() {
    try {
      const res = await fetch('/api/config');
      if (res.ok) {
        const data = await res.json();
        if (data.iceServers && data.iceServers.length > 0) {
          this.iceServers = data.iceServers;
          console.log('[WebRTC] Loaded ICE configuration:', this.iceServers);
        }
      }
    } catch (err) {
      console.warn('[WebRTC] Could not load /api/config, falling back to default STUN:', err);
    }
  }

  setupSignalingListeners() {
    this.signaling.on('peer-joined', async () => {
      console.log('[WebRTC] Peer joined room. Initiating WebRTC connection...');
      await this.initiateConnection();
    });

    this.signaling.on('peer-reconnected', async () => {
      console.log('[WebRTC] Peer reconnected. Initiating WebRTC connection if host...');
      if (this.isInitiator) {
        await this.initiateConnection();
      }
    });

    this.signaling.on('peer-reconnecting', () => {
      console.log('[WebRTC] Peer is reconnecting. Closing current RTCPeerConnection...');
      this.close();
      this.emit('peer-reconnecting');
    });

    this.signaling.on('offer', async ({ sdp }) => {
      console.log('[WebRTC] Received SDP offer from peer');
      await this.handleOffer(sdp);
    });

    this.signaling.on('answer', async ({ sdp }) => {
      console.log('[WebRTC] Received SDP answer from peer');
      await this.handleAnswer(sdp);
    });

    this.signaling.on('ice-candidate', async ({ candidate }) => {
      await this.handleIceCandidate(candidate);
    });

    this.signaling.on('peer-left', () => {
      console.log('[WebRTC] Peer left room');
      this.emit('peer-left');
      this.close();
    });
  }

  createPeerConnection() {
    this.close();

    console.log('[WebRTC] Creating RTCPeerConnection with ICE servers:', this.iceServers);
    this.peerConnection = new RTCPeerConnection({
      iceServers: this.iceServers
    });
    this.dataChannels = [];
    this.hasEmittedOpen = false;

    this.peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        this.signaling.sendCandidate(event.candidate);
      }
    };

    this.peerConnection.onconnectionstatechange = () => {
      const state = this.peerConnection ? this.peerConnection.connectionState : 'closed';
      console.log(`[WebRTC] Connection state changed: ${state}`);
      this.emit('connectionstatechange', state);
      if (state === 'failed') {
        this.emit('error', new Error('WebRTC connection failed. Please check network/STUN settings.'));
      }
    };

    this.peerConnection.oniceconnectionstatechange = () => {
      const state = this.peerConnection ? this.peerConnection.iceConnectionState : 'closed';
      console.log(`[WebRTC] ICE connection state: ${state}`);
      this.emit('iceconnectionstatechange', state);
    };

    // Receiver listener for RTCDataChannels created by the initiator
    this.peerConnection.ondatachannel = (event) => {
      const label = event.channel.label;
      console.log('[WebRTC] Received remote RTCDataChannel:', label);
      const match = label.match(/file-transfer-(\d+)/);
      const idx = match ? parseInt(match[1], 10) : this.dataChannels.length;
      this.dataChannels[idx] = event.channel;
      if (!this.dataChannel || idx === 0) {
        this.dataChannel = event.channel;
      }
      this.setupDataChannel(event.channel, idx);
    };

    return this.peerConnection;
  }

  // Initiator starts offer with multi-data-channel pool
  async initiateConnection() {
    this.createPeerConnection();

    console.log(`[WebRTC] Creating ${this.numChannels} parallel RTCDataChannels for high-speed striping`);
    this.dataChannels = [];
    for (let i = 0; i < this.numChannels; i++) {
      const channel = this.peerConnection.createDataChannel(`file-transfer-${i}`, {
        ordered: true
      });
      this.dataChannels[i] = channel;
      this.setupDataChannel(channel, i);
    }
    this.dataChannel = this.dataChannels[0];

    try {
      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);
      this.signaling.sendOffer(this.peerConnection.localDescription);
    } catch (err) {
      console.error('[WebRTC] Error creating offer:', err);
      this.emit('error', err);
    }
  }

  async handleOffer(sdp) {
    this.createPeerConnection();

    try {
      await this.peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
      await this.drainCandidateQueue();

      const answer = await this.peerConnection.createAnswer();
      await this.peerConnection.setLocalDescription(answer);
      this.signaling.sendAnswer(this.peerConnection.localDescription);
    } catch (err) {
      console.error('[WebRTC] Error handling offer:', err);
      this.emit('error', err);
    }
  }

  async handleAnswer(sdp) {
    if (!this.peerConnection) return;

    try {
      await this.peerConnection.setRemoteDescription(new RTCSessionDescription(sdp));
      await this.drainCandidateQueue();
    } catch (err) {
      console.error('[WebRTC] Error handling answer:', err);
      this.emit('error', err);
    }
  }

  async handleIceCandidate(candidate) {
    if (!candidate) return;

    if (this.peerConnection && this.peerConnection.remoteDescription && this.peerConnection.remoteDescription.type) {
      try {
        await this.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[WebRTC] Error adding ICE candidate:', err);
      }
    } else {
      this.iceCandidateQueue.push(candidate);
    }
  }

  async drainCandidateQueue() {
    while (this.iceCandidateQueue.length > 0) {
      const candidate = this.iceCandidateQueue.shift();
      try {
        await this.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[WebRTC] Error draining queued candidate:', err);
      }
    }
  }

  setupDataChannel(channel, index = 0) {
    channel.binaryType = 'arraybuffer';

    channel.onopen = () => {
      console.log(`[WebRTC] RTCDataChannel [${channel.label}] is OPEN`);
      if (index === 0 || !this.hasEmittedOpen) {
        this.hasEmittedOpen = true;
        this.emit('datachannel-open', this.dataChannel);
      }
      this.emit('datachannel-pool-change', this.getDataChannels());
    };

    channel.onclose = () => {
      console.log(`[WebRTC] RTCDataChannel [${channel.label}] is CLOSED`);
      const openChannels = this.getDataChannels();
      if (openChannels.length === 0) {
        this.hasEmittedOpen = false;
        this.emit('datachannel-close');
      }
      this.emit('datachannel-pool-change', openChannels);
    };

    channel.onerror = (err) => {
      console.error(`[WebRTC] RTCDataChannel [${channel.label}] error:`, err);
      this.emit('datachannel-error', err);
    };

    channel.onmessage = (event) => {
      this.emit('message', event.data, channel);
    };
  }

  getDataChannels() {
    return (this.dataChannels || []).filter(c => c && c.readyState === 'open');
  }

  send(data) {
    const channel = (this.dataChannel && this.dataChannel.readyState === 'open')
      ? this.dataChannel
      : this.getDataChannels()[0];

    if (!channel || channel.readyState !== 'open') {
      console.warn('[WebRTC] Cannot send: DataChannel is not open');
      return false;
    }
    channel.send(data);
    return true;
  }

  close() {
    if (this.dataChannels && this.dataChannels.length > 0) {
      for (const ch of this.dataChannels) {
        if (ch) {
          try {
            ch.close();
          } catch (_) {}
        }
      }
    }
    this.dataChannels = [];
    this.dataChannel = null;
    this.hasEmittedOpen = false;

    if (this.peerConnection) {
      try {
        this.peerConnection.close();
      } catch (_) {}
      this.peerConnection = null;
    }
    this.iceCandidateQueue = [];
  }
}
