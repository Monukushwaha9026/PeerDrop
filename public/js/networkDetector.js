// public/js/networkDetector.js - Adaptive Network & WebRTC Link Quality Prober

export const NETWORK_PROFILES = {
  LAN_TURBO: {
    id: 'LAN_TURBO',
    label: 'Local LAN / Wi-Fi',
    icon: '⚡',
    badgeClass: 'badge-lan',
    initialChunkSize: 128 * 1024,
    minChunkSize: 64 * 1024,
    midChunkSize: 128 * 1024,
    maxChunkSize: 256 * 1024,
    bufferHigh: 4 * 1024 * 1024,   // 4 MB ceiling
    bufferLow: 1.5 * 1024 * 1024,  // 1.5 MB floor
    yieldIntervalMs: 20,           // Aggressive throughput
    description: 'Ultra-low latency direct local link'
  },
  WIFI_BROADBAND: {
    id: 'WIFI_BROADBAND',
    label: 'High-Speed Wi-Fi',
    icon: '📶',
    badgeClass: 'badge-wifi',
    initialChunkSize: 64 * 1024,
    minChunkSize: 64 * 1024,
    midChunkSize: 128 * 1024,
    maxChunkSize: 256 * 1024,
    bufferHigh: 3 * 1024 * 1024,   // 3 MB ceiling
    bufferLow: 1024 * 1024,        // 1 MB floor
    yieldIntervalMs: 16,           // 60 FPS standard
    description: 'Fast Internet P2P via Wi-Fi/Broadband'
  },
  CELLULAR_ADAPTIVE: {
    id: 'CELLULAR_ADAPTIVE',
    label: 'Mobile Data (4G/5G)',
    icon: '📱',
    badgeClass: 'badge-cellular',
    initialChunkSize: 64 * 1024,
    minChunkSize: 32 * 1024,
    midChunkSize: 64 * 1024,
    maxChunkSize: 128 * 1024,      // 128 KB safe ceiling on cellular
    bufferHigh: 1.2 * 1024 * 1024, // 1.2 MB ceiling to avoid bufferbloat
    bufferLow: 400 * 1024,         // 400 KB floor
    yieldIntervalMs: 16,
    description: 'Cellular link tuned for latency & jitter stability'
  },
  RELAY_CONSERVATIVE: {
    id: 'RELAY_CONSERVATIVE',
    label: 'Relayed Link (TURN)',
    icon: '🔄',
    badgeClass: 'badge-relay',
    initialChunkSize: 64 * 1024,
    minChunkSize: 32 * 1024,
    midChunkSize: 64 * 1024,
    maxChunkSize: 128 * 1024,
    bufferHigh: 800 * 1024,        // 800 KB ceiling
    bufferLow: 250 * 1024,         // 250 KB floor
    yieldIntervalMs: 16,
    description: 'Traffic relayed via TURN server'
  }
};

export class NetworkDetector {
  constructor() {
    this.currentProfile = NETWORK_PROFILES.WIFI_BROADBAND;
    this.detectedDetails = {
      isCellular: false,
      candidateType: 'unknown',
      rttMs: null,
      effectiveType: null,
      downlink: null
    };
    this.listeners = new Map();
    this.initNetworkListeners();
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
      for (const cb of this.listeners.get(event)) {
        try { cb(data); } catch (err) { console.error('[NetworkDetector] Listener error:', err); }
      }
    }
  }

  initNetworkListeners() {
    if (typeof navigator !== 'undefined' && 'connection' in navigator) {
      const conn = navigator.connection;
      conn?.addEventListener?.('change', () => {
        console.log('[NetworkDetector] Network change detected:', conn.type, conn.effectiveType);
        this.emit('network-change', this.detectNavigatorInfo());
      });
    }
  }

  detectNavigatorInfo() {
    if (typeof navigator === 'undefined' || !('connection' in navigator)) {
      return { isCellular: false, effectiveType: '4g', downlink: null, rtt: null };
    }

    const conn = navigator.connection;
    const type = conn.type || '';
    const effectiveType = conn.effectiveType || '';
    const isCellular = type === 'cellular' || ['3g', '2g', 'slow-2g'].includes(effectiveType);

    return {
      type,
      effectiveType,
      downlink: conn.downlink || null,
      rtt: conn.rtt || null,
      isCellular
    };
  }

  /**
   * Deeply inspects WebRTC RTCPeerConnection statistics to identify active candidate pair,
   * actual network RTT, and link topology.
   */
  async analyzePeerConnection(peerConnection) {
    if (!peerConnection) return this.currentProfile;

    const navInfo = this.detectNavigatorInfo();
    let candidateType = 'unknown';
    let rttMs = null;
    let localCandidateType = null;
    let remoteCandidateType = null;

    try {
      const stats = await peerConnection.getStats();
      for (const report of stats.values()) {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          if (typeof report.currentRoundTripTime === 'number') {
            rttMs = Math.round(report.currentRoundTripTime * 1000);
          }

          const localCand = stats.get(report.localCandidateId);
          const remoteCand = stats.get(report.remoteCandidateId);

          if (localCand) localCandidateType = localCand.candidateType;
          if (remoteCand) remoteCandidateType = remoteCand.candidateType;

          if (localCandidateType === 'relay' || remoteCandidateType === 'relay') {
            candidateType = 'relay';
          } else if (localCandidateType === 'host' && remoteCandidateType === 'host') {
            candidateType = 'host'; // Same local subnet / Wi-Fi
          } else {
            candidateType = localCandidateType || 'srflx';
          }
          break;
        }
      }
    } catch (err) {
      console.warn('[NetworkDetector] Could not fetch peer connection stats:', err);
    }

    this.detectedDetails = {
      isCellular: navInfo.isCellular,
      candidateType,
      localCandidateType,
      remoteCandidateType,
      rttMs,
      effectiveType: navInfo.effectiveType,
      downlink: navInfo.downlink
    };

    // Profile Selection Logic
    let selectedProfile;
    if (candidateType === 'relay') {
      selectedProfile = NETWORK_PROFILES.RELAY_CONSERVATIVE;
    } else if (candidateType === 'host' && (!rttMs || rttMs <= 15) && !navInfo.isCellular) {
      selectedProfile = NETWORK_PROFILES.LAN_TURBO;
    } else if (navInfo.isCellular) {
      selectedProfile = NETWORK_PROFILES.CELLULAR_ADAPTIVE;
    } else {
      selectedProfile = NETWORK_PROFILES.WIFI_BROADBAND;
    }

    this.currentProfile = selectedProfile;
    console.log(`[NetworkDetector] Link classified: ${selectedProfile.label} (${selectedProfile.id})`, this.detectedDetails);
    
    this.emit('profile-selected', {
      profile: selectedProfile,
      details: this.detectedDetails
    });

    return selectedProfile;
  }
}
