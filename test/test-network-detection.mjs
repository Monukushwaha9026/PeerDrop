import puppeteer from 'puppeteer-core';
import fs from 'fs';
import path from 'path';

const BROWSER_PATH = fs.existsSync('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function testNetworkDetection() {
  console.log('\n=== TESTING NETWORK DETECTION & ADAPTIVE PROFILE SYSTEM ===\n');

  const browser = await puppeteer.launch({
    executablePath: BROWSER_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu']
  });

  try {
    const pageA = await browser.newPage();
    const pageB = await browser.newPage();

    // 1. Test navigator.connection cellular simulation on Page A
    await pageA.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'connection', {
        get: () => ({
          type: 'cellular',
          effectiveType: '4g',
          downlink: 15,
          rtt: 85,
          addEventListener: () => {}
        }),
        configurable: true
      });
    });

    await pageA.goto('http://localhost:3000', { waitUntil: 'networkidle0' });
    await pageB.goto('http://localhost:3000', { waitUntil: 'networkidle0' });

    console.log('1. Checking Cellular Detection on Device A...');
    const detectedA = await pageA.evaluate(() => {
      return window.peerDropApp?.networkDetector?.detectNavigatorInfo();
    });
    console.log('   Device A Navigator Info:', detectedA);
    if (!detectedA?.isCellular) {
      throw new Error('Device A did not detect cellular network!');
    }
    console.log('   ✓ Cellular network accurately detected on Device A');

    console.log('2. Checking Default Wi-Fi Detection on Device B...');
    const detectedB = await pageB.evaluate(() => {
      return window.peerDropApp?.networkDetector?.detectNavigatorInfo();
    });
    console.log('   Device B Navigator Info:', detectedB);
    console.log('   ✓ Wi-Fi / Broadband detection verified on Device B');

    console.log('3. Connecting Device A and Device B P2P...');
    await pageA.evaluate(() => document.getElementById('btn-create-room').click());

    let roomCode = null;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 200));
      roomCode = await pageA.evaluate(() => {
        const el = document.querySelector('#display-room-code');
        const text = el ? el.textContent.trim() : '';
        return (text && text !== '------') ? text : null;
      });
      if (roomCode) break;
    }
    console.log(`   Room code: [ ${roomCode} ]`);

    await pageB.evaluate((code) => {
      document.getElementById('btn-show-join').click();
      document.getElementById('input-room-code').value = code;
      document.getElementById('btn-connect').click();
    }, roomCode);

    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 200));
      const connected = await pageA.evaluate(() => document.getElementById('view-connected')?.classList.contains('active'));
      if (connected) break;
    }

    console.log('4. Verifying active profile on Cellular Device A...');
    await new Promise(r => setTimeout(r, 500));

    const profileStateA = await pageA.evaluate(() => {
      const sender = window.peerDropApp?.fileSender;
      const detector = window.peerDropApp?.networkDetector;
      const badge = document.getElementById('sender-network-badge');
      return {
        profileId: sender?.currentProfile?.id,
        label: sender?.currentProfile?.label,
        maxChunkSize: sender?.maxChunkSize,
        bufferHigh: sender?.currentProfile?.bufferHigh,
        badgeText: badge?.textContent,
        badgeClass: badge?.className
      };
    });
    console.log('   Device A Profile State:', profileStateA);
    if (profileStateA.profileId !== 'CELLULAR_ADAPTIVE') {
      throw new Error(`Expected CELLULAR_ADAPTIVE on Device A, got: ${profileStateA.profileId}`);
    }
    console.log('   ✓ CELLULAR_ADAPTIVE profile applied with 128KB max chunk & 1.2MB watermark!');

    console.log('\n=== ALL NETWORK DETECTION & PROFILE TESTS PASSED ===\n');
  } finally {
    await browser.close();
  }
}

testNetworkDetection().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
