// server/policyEngine.js - Server-Side Capability Evaluator & Transfer Recipe Matchmaker

export class PolicyEngine {
  /**
   * Evaluate peer pair capabilities and produce tailored transfer recipes.
   * @param {Object} peerA Sender or local peer object with telemetry & socket IP
   * @param {Object} peerB Receiver or remote peer object with telemetry & socket IP
   * @returns {Object} Tailored transfer recipe configuration
   */
  evaluate(peerA, peerB) {
    const ipA = (peerA?.clientIP || '').replace(/^.*:/, ''); // normalize IPv6 mapped IPv4
    const ipB = (peerB?.clientIP || '').replace(/^.*:/, '');

    // Check if both devices are on the exact same local IP or subnet
    const isSameLAN = Boolean(ipA && ipB && (ipA === ipB || ipA === '127.0.0.1' || ipA === 'localhost'));

    const telemA = peerA?.telemetry || {};
    const telemB = peerB?.telemetry || {};

    const isMobileA = telemA.deviceType === 'mobile';
    const isMobileB = telemB.deviceType === 'mobile';
    const hasMobile = isMobileA || isMobileB;

    const isDataSaver = Boolean(telemA.saveData || telemB.saveData);
    const netTypeA = telemA.effectiveType || '4g';
    const netTypeB = telemB.effectiveType || '4g';

    const is5G = !isSameLAN && (netTypeA === '5g' || netTypeB === '5g');
    const isCellular = !isSameLAN && (telemA.isCellular || telemB.isCellular || netTypeA === '4g' || netTypeB === '4g');

    const lowRam = (telemA.ramEstimateGB && telemA.ramEstimateGB <= 3) || (telemB.ramEstimateGB && telemB.ramEstimateGB <= 3);

    // --------------------------------------------------------------------------
    // CASE 1: Gigabit LAN / Local Wi-Fi (Desktop to Desktop)
    // --------------------------------------------------------------------------
    if (isSameLAN && !hasMobile) {
      return {
        policy: 'GIGABIT_LAN_BEAST',
        label: 'Local LAN Gigabit (Max Throughput)',
        badgeClass: 'badge-lan',
        icon: '⚡',
        engineModule: 'engine-desktop-turbo',
        channelCount: 4,
        initialChunkSize: 262128, // 256 KB - 16 bytes header
        minChunkSize: 131056,
        maxChunkSize: 262128,
        bufferLow: 2 * 1024 * 1024,
        bufferHigh: 8 * 1024 * 1024,
        compression: 'none',
        directDiskStream: Boolean(telemB.hasFileSystemAccess),
        qosPriority: 'high',
        yieldIntervalMs: 20
      };
    }

    // --------------------------------------------------------------------------
    // CASE 2: Local Wi-Fi (Mobile Present or Shared Router)
    // --------------------------------------------------------------------------
    if (isSameLAN && hasMobile) {
      return {
        policy: 'WIFI_LOCAL_TURBO',
        label: 'Local Wi-Fi (5 GHz Direct)',
        badgeClass: 'badge-lan',
        icon: '📶',
        engineModule: isMobileA ? 'engine-mobile-lite' : 'engine-desktop-turbo',
        channelCount: lowRam ? 2 : 4,
        initialChunkSize: 131056, // 128 KB - 16 bytes header
        minChunkSize: 65520,
        maxChunkSize: 262128,
        bufferLow: 1024 * 1024,
        bufferHigh: 4 * 1024 * 1024,
        compression: 'none',
        directDiskStream: Boolean(telemB.hasFileSystemAccess),
        qosPriority: 'high',
        yieldIntervalMs: 16
      };
    }

    // --------------------------------------------------------------------------
    // CASE 3: 5G Cellular Cross-Network Burst
    // --------------------------------------------------------------------------
    if (is5G && !isDataSaver) {
      return {
        policy: 'CELLULAR_5G_BURST',
        label: '5G Mobile Broadband',
        badgeClass: 'badge-cellular',
        icon: '📱',
        engineModule: isMobileA ? 'engine-mobile-lite' : 'engine-desktop-turbo',
        channelCount: 2,
        initialChunkSize: 131056,
        minChunkSize: 65520,
        maxChunkSize: 131056,
        bufferLow: 600 * 1024,
        bufferHigh: 2 * 1024 * 1024,
        compression: 'auto-detect',
        directDiskStream: Boolean(telemB.hasFileSystemAccess),
        qosPriority: 'high',
        yieldIntervalMs: 16
      };
    }

    // --------------------------------------------------------------------------
    // CASE 4: 4G LTE Cellular / Data-Saver / Low-RAM Conservative
    // --------------------------------------------------------------------------
    return {
      policy: 'CELLULAR_LTE_PACED',
      label: isDataSaver ? 'Data Saver Paced' : '4G LTE Cellular',
      badgeClass: 'badge-cellular',
      icon: '📱',
      engineModule: 'engine-mobile-lite',
      channelCount: 1,
      initialChunkSize: 65520, // 64 KB - 16 bytes header
      minChunkSize: 32752,
      maxChunkSize: 65520,
      bufferLow: 300 * 1024,
      bufferHigh: 1024 * 1024,
      compression: 'gzip',
      directDiskStream: Boolean(telemB.hasFileSystemAccess),
      qosPriority: 'normal',
      yieldIntervalMs: 16
    };
  }
}

export const policyEngine = new PolicyEngine();
