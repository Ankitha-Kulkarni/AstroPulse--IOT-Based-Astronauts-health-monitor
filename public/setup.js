const $ = (id) => document.getElementById(id);
let lastSuit = '';
const log = (msg) => { $('status').textContent += msg + '\n'; };

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('Log in on the dashboard first, then come back to this page.');
  if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
  return data;
}

async function loadSuits() {
  const { devices } = await api('GET', '/devices');
  $('suit').replaceChildren(new Option('Create a new suit', ''),
    ...devices.filter((d) => !d.demo).map((d) => new Option(d.name + ' (replaces its key)', d.id)));
}

// Reads the board's lines. Only lines starting with "@" are meant for this page.
function listen(port) {
  const reader = port.readable.getReader();
  const lines = [];
  const decoder = new TextDecoder();
  let buf = '';
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        const parts = (buf + decoder.decode(value, { stream: true })).split('\n');
        buf = parts.pop();
        lines.push(...parts.map((l) => l.trim()).filter((l) => l.startsWith('@')));
      }
    } catch { /* unplugged or cancelled */ } finally { reader.releaseLock(); }
  })();
  return { lines, stop: async () => { await reader.cancel().catch(() => {}); await done; } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(rx, pattern, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = rx.lines.findIndex((l) => pattern.test(l));
    if (i >= 0) return rx.lines.splice(0, i + 1).pop();
    await sleep(100);
  }
  return null;
}

async function send(port, text) {
  const writer = port.writable.getWriter();
  await writer.write(new TextEncoder().encode(text));
  writer.releaseLock();
}

// Writes the compiled firmware (public/firmware) to the board over USB.
async function install(port) {
  const get = async (name) => {
    const res = await fetch('/firmware/' + name, { cache: 'no-store' });
    if (!res.ok) throw new Error('The firmware is missing on this site (' + name + '). Run scripts/build-firmware.sh and redeploy.');
    return res;
  };
  const manifest = await (await get('manifest.json')).json();
  const files = [];
  for (const part of manifest.parts) {
    const bytes = new Uint8Array(await (await get(part.file)).arrayBuffer());
    // esptool-js takes each file as a binary string.
    let data = '';
    for (let i = 0; i < bytes.length; i += 0x8000) data += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    files.push({ data, address: part.address });
  }

  const { ESPLoader, Transport, SparkMD5 } = await import('/vendor/esptool.js');
  const transport = new Transport(port, false);
  try {
    log('Connecting to the chip… (if this stalls, hold the BOOT button)');
    const loader = new ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200 });
    await loader.main();
    if (loader.chip.CHIP_NAME !== manifest.chip) {
      throw new Error('This firmware is for a classic ESP32, but the board is ' + loader.chip.CHIP_NAME + '.');
    }
    const status = $('status').textContent;
    await loader.writeFlash({
      fileArray: files, flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep',
      eraseAll: false, compress: true,
      calculateMD5Hash: (image) => SparkMD5.hashBinary(image),
      reportProgress: (i, written, total) => {
        $('status').textContent = status + 'Installing part ' + (i + 1) + ' of ' + files.length + ': ' + Math.round((written / total) * 100) + '%\n';
      },
    });
    log('Firmware installed. Restarting the board…');
    await transport.setDTR(false);   // pulse reset so the new firmware starts
    await transport.setRTS(true);
    await sleep(100);
    await transport.setRTS(false);
  } finally {
    await transport.disconnect().catch(() => {});
  }
}

async function connect() {
  if (!('serial' in navigator)) throw new Error('This browser cannot talk to USB devices. Use desktop Chrome or Edge.');
  if (location.protocol !== 'https:') throw new Error('Open this page on your Render (https) address.');
  const ssid = $('ssid').value, pass = $('pass').value;
  if (/[\t\r\n]/.test(ssid + pass)) throw new Error('Wi-Fi details cannot contain tabs or line breaks.');

  const port = await navigator.serial.requestPort();   // must come straight after the click
  await api('GET', '/devices');   // fail before flashing if not logged in
  await install(port);
  await port.open({ baudRate: 115200 });
  await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  const rx = listen(port);
  try {
    log('Looking for the board…');
    let hello = null;
    for (let i = 0; i < 10 && !hello; i++) {
      await send(port, 'PING\n');
      hello = await waitFor(rx, /^@ASTROPULSE/, 2000);
    }
    if (!hello) throw new Error('The firmware was installed but the board does not reply. Press its EN (reset) button and try again.');

    // The key is created only after the board has answered.
    const id = $('suit').value;
    const { apiKey, device } = id
      ? await api('POST', '/devices/' + id + '/rotate-key')
      : await api('POST', '/devices', { name: 'ESP32 suit', demo: false });

    lastSuit = String(device.id);   // a retry reuses this suit
    log('Sending settings…');
    await send(port, ['CFG', ssid, pass, location.host, apiKey].join('\t') + '\n');
    if (!(await waitFor(rx, /^@SAVED/, 5000))) throw new Error('The board did not save the settings. Try again.');

    log('Saved. Board is restarting and joining Wi-Fi…');
    const wifi = await waitFor(rx, /^@(WIFI_(OK|FAIL)|NOSENSOR)/, 30000);
    if (wifi === '@NOSENSOR') throw new Error('Settings saved, but the MAX30102 sensor was not found. Check SDA (GPIO 21), SCL (GPIO 22) and power, then press reset.');
    if (!wifi?.startsWith('@WIFI_OK')) throw new Error('Could not join Wi-Fi. Check the name and password, and that it is 2.4 GHz.');
    log('Wi-Fi connected. Board IP: ' + wifi.split(' ')[1]);

    log('Now rest your finger on the sensor…');
    const up = await waitFor(rx, /^@UPLOAD/, 90000);
    if (!up) log('No reading yet. Setup is saved; check the dashboard after placing your finger.');
    else if (up.endsWith(' 201')) log('Done. Readings are arriving on the dashboard.');
    else throw new Error('The server did not accept the reading (code ' + up.split(' ')[1] + ').');
  } finally {
    await rx.stop();
    await port.close().catch(() => {});
    $('pass').value = '';
  }
}

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('go').disabled = true;
  $('status').textContent = '';
  try { await connect(); } catch (err) { log(err.message); }
  await loadSuits().then(() => { if (lastSuit) $('suit').value = lastSuit; }).catch(() => {});
  $('go').disabled = false;
});

loadSuits().catch((err) => log(err.message));
