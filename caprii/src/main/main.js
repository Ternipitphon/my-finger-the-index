'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const {
  app, BrowserWindow, Tray, Menu, ipcMain, screen, protocol, net, shell, globalShortcut, nativeImage,
  clipboard, ClipboardItem, dialog: nativeDialog, powerMonitor, desktopCapturer,
} = require('electron');
const { randomUUID } = require('node:crypto');
const imageAttachments=require('./image-attachments').createImageAttachments({nativeImage});

const config = require('./config');
const uiCatalog=require('../renderer/js/ui-catalog');
const ui=(value,slots=[])=>uiCatalog.text(value,resolveLang(config.load().lang),slots);
const uiMessage=value=>uiCatalog.message(value,resolveLang(config.load().lang));
const dialog=uiCatalog.localizeDialog(nativeDialog,()=>resolveLang(config.load().lang));
function localizedHandle(channel,handler){return ipcMain.handle(channel,async(...args)=>{const r=await handler(...args);if(!r||typeof r!=='object'||Array.isArray(r))return r;const output={...r};if(typeof r.error==='string')output.error=uiMessage(r.error);if(channel==='media:run'&&typeof r.text==='string'){
 output.text=uiMessage(r.text);
 const event=args[0],request=args[1]||{},cfg=config.load();
 if(event.sender===overlay?.webContents&&output.ok&&output.verified&&(['play','pause','next','previous'].includes(request.media?.action)||request.autoOpen===true)&&!chats.size){
  const controller=new AbortController();chats.set(request.id,controller);
  try{overlay.webContents.send('chat:delta',{id:request.id,text:resolveLang(cfg.lang)==='en'?'Wrapping that up…':'กำลังสรุปให้…',kind:'status'});}catch{}
  try{return await require('./result-speech').resultSpeech({result:output,media:request.media||{action:'play'},config:cfg,lang:resolveLang(cfg.lang),signal:controller.signal,request:(messages,signal)=>llm.chat(cfg.provider,llmConfig(cfg),{model:pickModel(cfg),messages,jsonMode:true},()=>{},signal)});}
  finally{if(chats.get(request.id)===controller)chats.delete(request.id);}
 }
}return output;});}
const { TRAY, LANGS } = require('./labels');
const { createBridge } = require('./bridge');
const { startWindowWatch } = require('./windows');
const llm = require('./llm');
const ollama = require('./ollama');
const setup = require('./setup');
const apps = require('./apps');
const launch = require('./launch');
const files = require('./files');
const { ASSISTANTS, assistant } = require('./assistants');
const activeAssistant = () => assistant(config.load().assistant); // Claude Code or Codex
const activeHooks = () => activeAssistant().hooks;
const demoSteps = require('../../scripts/demo-sequence');

const ROOT = path.resolve(__dirname, '..', '..');
const DEV = process.argv.includes('--dev');
const PORT = Number(process.env.CAPRI_PORT) || 47823;
const SOUND_EXT = /\.(mp3|wav|ogg|m4a)$/i;

const OLLAMA_SITE = 'https://ollama.com';

protocol.registerSchemesAsPrivileged([
  { scheme: 'capri', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let overlay = null;
const overlayInput=require('./overlay-input').createOverlayInput(()=>overlay);
let tray = null;
let trayMenu = null; // also what she opens when you right-click her
let demoTimer = null;
let windowWatch = null;
// the watcher only speaks when something changes: the overlay asks for this when it (re)loads
let lastWindows = null;
let chatModels = null; // the provider's models, as last seen (null: not reached)
let chatError = null;  // why not, when the provider said
let chatErrorCode = null; // 'nokey' or 'nourl': what her setup should ask for
// Ollama's cloud, as last seen: your account ({ name } or { signin }) and the models free with it
let cloud = { at: 0, account: null, free: [] };
let emergencyStopReady = false;
let spotifyConnecting=false;
const chromePairing=require('./chrome-pairing').createPairingStore({file:()=>path.join(app.getPath('userData'),'chrome-pairing.json'),seal:value=>require('./setup').sealKey(value),open:value=>require('./setup').openKeys({chrome:value}).chrome});
const chromeBroker=require('./chrome-broker').createChromeBroker({tokenProvider:options=>chromePairing.get(options),onRememberChange:on=>chromePairing.remember(on),isBusy:()=>chats.size>0&&!(spotifyConnecting&&chats.size===1),handoffOrigin:()=>spotifyConnecting?'https://open.spotify.com':null});
const testLab=require('./test-lab').createTestLab({openExternal:url=>shell.openExternal(url)});
let automaticActions = false; // Explicit tray opt-in; reset every app launch, never persisted.
const chats = new Map(); // id -> AbortController of an answer being streamed

const userSoundsDir = () => path.join(app.getPath('userData'), 'sounds');

// Her memory of your chats, across restarts: { history: [{ role, content }], claude: Claude Code's session }
const memoryFile = () => path.join(app.getPath('userData'), 'memory.json');
function readMemory() {
  if (!config.load().persistChat) return {};
  try {
    return JSON.parse(fs.readFileSync(memoryFile(), 'utf8'));
  } catch {
    return {};
  }
}
function saveMemory(patch) {
  if (!config.load().persistChat) return;
  try {
    fs.writeFileSync(memoryFile(), JSON.stringify({ ...readMemory(), ...patch }));
  } catch (err) {
    console.error('[capri] could not save her memory:', err.message);
  }
}
function forgetChats() {
  llm.resetClaude();
  saveMemory({ history: [], claude: null });
  sendCommand('forget');
}

// capri://app/...        -> files of this repo
// capri://usersounds/... -> the user's own sound overrides
function serveProtocol() {
  protocol.handle('capri', (request) => {
    const url = new URL(request.url);
    const base = url.host === 'usersounds' ? userSoundsDir() : ROOT;
    const target = path.resolve(base, '.' + decodeURIComponent(url.pathname));
    if (target !== base && !target.startsWith(base + path.sep)) {
      return new Response('forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(target).toString());
  });
}

// Your screens. In --dev with CAPRI_SCREENS=2 and only one screen, it's cut in two halves side by
// side, to try her going from one to the other without a second monitor.
function displays() {
  const real = screen.getAllDisplays();
  if (!DEV || process.env.CAPRI_SCREENS !== '2' || real.length > 1) return real;
  const d = screen.getPrimaryDisplay();
  const half = (r, i) => ({ x: r.x + Math.floor(r.width / 2) * i, y: r.y, width: Math.floor(r.width / 2), height: r.height });
  return [0, 1].map((i) => ({ ...d, id: d.id * 10 + i + 1, bounds: half(d.bounds, i), workArea: half(d.workArea, i), size: { width: Math.floor(d.size.width / 2), height: d.size.height } }));
}

// The screen a point (DIP) is on, else the nearest one.
function displayAt(p) {
  const all = displays();
  const inside = all.find(({ bounds: b }) => p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height);
  if (inside) return inside;
  const near = screen.getDisplayNearestPoint(p);
  return all.find((d) => d.id === near.id) || all[0];
}

function targetDisplay() {
  const { displayId } = config.load();
  const all = displays();
  return all.find((d) => d.id === displayId) || all.find((d) => d.id === screen.getPrimaryDisplay().id) || all[0];
}

// Her window over to another screen (she's on her way there, screens.js). Set twice: going to a
// screen with another scale, Windows resizes the window once it lands there.
function moveOverlay(id) {
  if (!displays().some((d) => d.id === id)) return null;
  config.save({ displayId: id });
  fitOverlay();
  const { area } = overlayArea();
  overlay.setBounds(area);
  windowWatch?.refresh();
  rebuildTray();
  return area;
}

// Her window: the work area, or the whole screen while she rests on the taskbar (her legs hang
// over it), less its top row of pixels: a window on top covering the whole screen is a fullscreen
// app to Windows (animated wallpapers pause, notifications wait). `gap`: how much of her window is
// below the top of the taskbar (0, or its height).
function overlayArea() {
  const { workArea, bounds } = targetDisplay();
  const area = config.load().rest === 'taskbar' ? { ...bounds, y: bounds.y + 1, height: bounds.height - 1 } : workArea;
  return { area, gap: area.y + area.height - (workArea.y + workArea.height) };
}

function fitOverlay() {
  if (!overlay) return;
  const { area, gap } = overlayArea();
  overlay.setBounds(area);
  overlay.webContents.send('overlay:resize', { width: area.width, height: area.height, gap });
}

// The pointer reaches her click-through window through a mouse hook, and Windows drops a hook that
// doesn't answer in time without a word (waking from sleep, a locked screen, a stall): she can't be
// clicked anymore. Off then on puts in a new one; her place on top and her size are set again too.
function rearmOverlay() {
  if (!overlay || overlay.isDestroyed()) return;
  if(!overlayInput.rearm())return;
  overlay.setAlwaysOnTop(true, 'screen-saver');
  fitOverlay();
  sendCommand('rearmed'); // click-through again: she waits for the pointer to be on her
  console.log('[capri] mouse hook set up again');
}

// Back on top of everything, the taskbar included (it comes up over her when it's clicked). Twice:
// the taskbar can come up again a moment later, as its menus and previews open.
function raiseOverlay() {
  for (const wait of [0, 400]) {
    setTimeout(() => {
      if (!overlay || overlay.isDestroyed()) return;
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.moveTop();
    }, wait);
  }
}

function createOverlay() {
  overlay = new BrowserWindow({
    ...overlayArea().area,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    alwaysOnTop: true,
    type: process.platform === 'win32' ? 'toolbar' : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlayInput.reset();
  overlay.webContents.on('did-start-loading',()=>overlayInput.reset());
  overlay.loadURL('capri://app/src/renderer/index.html');
  // always shown: put away, she's still there as her biochip in the corner. Sized again first:
  // Windows keeps a new window inside the work area, and resting on the taskbar it covers it too.
  overlay.once('ready-to-show', () => {
    fitOverlay();
    overlay.showInactive();
  });
  overlay.webContents.on('render-process-gone', (_e, details) => {
    overlayInput.reset();
    console.error('[capri] renderer gone:', details.reason);
  });
  if (DEV) {
    overlay.webContents.on('console-message', (e) => {
      const { level, message, lineNumber, sourceId } = e;
      console.log(`[renderer:${level}] ${message} (${String(sourceId).split('/').pop()}:${lineNumber})`);
    });
    if (process.env.CAPRI_DEVTOOLS) overlay.webContents.openDevTools({ mode: 'detach' });
  }
}

function sendCommand(name, payload = {}) {
  overlay?.webContents.send('capri:command', { name, ...payload });
}

// Ctrl+Alt+C: she folds herself away into her biochip in the corner, or comes back out of it.
function toggleVisible(force) {
  const visible = typeof force === 'boolean' ? force : !config.load().visible;
  config.save({ visible });
  sendCommand('stow', { on: !visible });
  rebuildTray();
}

function playDemo() {
  clearTimeout(demoTimer);
  const steps = demoSteps(resolveLang(config.load().lang)); // in her language
  let i = 0;
  const next = () => {
    if (i >= steps.length) return;
    const [delay, evt] = steps[i++];
    demoTimer = setTimeout(() => {
      overlay?.webContents.send('claude:event', evt);
      next();
    }, delay);
  };
  next();
}

// During the demo, a little fake terminal for her to sit on and take over (window tracking is
// Windows only, so only there). Opened without stealing focus; closing it drops her off it.
let demoWin = null;
const DEMO_TERMINAL = `<body style="margin:0;background:#14101c;color:#8f8aa3;font:13px/1.7 Consolas,monospace;padding:14px 18px">
<div style="color:#36ff7a">PS C:\\night-city-api&gt; npm test -- gigs</div>
<div>&nbsp;&nbsp;GET /gigs</div><div style="color:#36ff7a">&nbsp;&nbsp;&nbsp;&nbsp;✓ returns 20 items per page</div>
<div style="color:#36ff7a">&nbsp;&nbsp;&nbsp;&nbsp;✓ paginates with a cursor</div><div style="color:#36ff7a">&nbsp;&nbsp;&nbsp;&nbsp;✓ rejects a bad cursor</div>
<div>&nbsp;&nbsp;6 passing (212ms)</div><div style="color:#36ff7a">PS C:\\night-city-api&gt; _</div></body>`;

function demoWindow(open) {
  demoWin?.destroy();
  demoWin = null;
  if (!open || process.platform !== 'win32') return false;
  const b = overlay.getBounds();
  demoWin = new BrowserWindow({
    x: Math.round(b.x + b.width * 0.5 - 310), y: Math.round(b.y + b.height * 0.42), width: 620, height: 300,
    show: false, alwaysOnTop: true, title: 'night-city-api — npm test', backgroundColor: '#14101c', autoHideMenuBar: true,
  });
  demoWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DEMO_TERMINAL)}`);
  demoWin.once('ready-to-show', () => demoWin?.showInactive());
  demoWin.on('closed', () => { demoWin = null; });
  return true;
}

// 'auto' -> the first system language Capri speaks, English otherwise.
function resolveLang(setting) { return require('./language').resolveLanguage(setting, app.getLocale()); }

// What the overlay gets: `lang` is the resolved one, `langSetting` what the user picked.
function rendererConfig() {
  const { apiKeys, ...cfg } = config.load(); // the keys stay here: the overlay only learns which ones are set
  return { ...cfg, automaticActions, canDictate:process.platform==='win32', keys: Object.keys(apiKeys || {}), assistant: activeAssistant().id, lang: resolveLang(cfg.lang), langSetting: cfg.lang, floorGap: overlayArea().gap };
}

function updateConfig(patch) {
  config.save(patch);
  if(patch.watchScreen===false)for(const [key,controller] of chats)if(String(key).startsWith('auto-look:'))controller.abort();
  if ('rest' in patch) {
    fitOverlay(); // the taskbar in her window or not
    windowWatch?.refresh();
  }
  const cfg = rendererConfig();
  overlay?.webContents.send('capri:config', cfg);
  rebuildTray();
  return cfg;
}

function rebuildTray() {
  if (!tray) return;
  const cfg = config.load();
  const hookState = activeHooks().status();
  const watched = activeAssistant();
  const t = Object.fromEntries(Object.entries(TRAY[resolveLang(cfg.lang)]).map(([key, value]) =>
    [key, typeof value === 'string' && watched.id !== 'claude' ? value.replaceAll('Claude Code', watched.name) : value]));

  const screens = displays();
  const current = targetDisplay().id;
  // how close she is to you (bond.js): STAGES there, 1000 xp is 100 %
  const xp = cfg.bond?.xp || 0;
  const stage = [0, 100, 300, 550, 850].filter((at) => xp >= at).length - 1;
  // the reminders she keeps (reminders.js), soonest first
  const reminders = [...(cfg.reminders || [])].sort((a, b) => a.at - b.at);
  const when = (at) => {
    const d = new Date(at);
    const sameDay = d.toDateString() === new Date().toDateString();
    return new Intl.DateTimeFormat(resolveLang(cfg.lang), sameDay ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(d);
  };
  const cancelReminder = (id) => updateConfig({ reminders: (config.load().reminders || []).filter((r) => r.id !== id) });

  const items = [
    { id:'caprii-online', label: t.online(PORT), enabled: false },
    { id:'caprii-version', label: 'Caprii ' + app.getVersion(), enabled: false },
    {id:'caprii-lab',label:ui('เปิดเว็บทดสอบ Caprii'),click:async()=>{try{await testLab.open();}catch(err){await dialog.showMessageBox({type:'error',message:ui('เปิดเว็บทดสอบไม่สำเร็จ'),detail:err.message});}}},
    {id:'caprii-extension',label:ui('เปิดโฟลเดอร์ส่วนขยาย Chrome'),click:()=>shell.openPath(app.isPackaged?path.join(process.resourcesPath,'browser-extension'):path.join(__dirname,'../../browser-extension'))},
    {id:'caprii-forget-chrome',label:resolveLang(cfg.lang)==='en'?'Forget Chrome pairing…':ui('ลืมการจับคู่ Chrome…'),click:async()=>{const answer=await dialog.showMessageBox({type:'question',message:ui('ลืมการจับคู่ Chrome?'),detail:ui('ส่วนขยายที่จำไว้จะเชื่อมกลับไม่ได้จนกว่าจะจับคู่ใหม่'),buttons:[ui('ยกเลิก'),ui('ลืมการจับคู่')],defaultId:0,cancelId:0});if(answer.response!==1)return;try{await chromeBroker.revoke();}catch(err){await dialog.showMessageBox({type:'error',message:ui('ยังลืมการจับคู่ไม่ได้'),detail:err.message});}}},
    {id:'caprii-pair',label:ui('เชื่อมแท็บ Chrome…'),click:async()=>{
      try{const info=await chromeBroker.start();const selected=chromeBroker.status();await captureQueue;privateCaptureDialog++;let answer;try{answer=await dialog.showMessageBox({type:'info',message:ui('เชื่อมส่วนขยาย Caprii กับแท็บ Chrome ที่คุณเลือก'),detail:ui('ใช้เมนู เปิดโฟลเดอร์ส่วนขยาย Chrome แล้วติดตั้งผ่าน chrome://extensions (Load unpacked)\nเปิดแท็บที่ต้องการ คลิกส่วนขยาย แล้ววางรหัสนี้และกดอนุญาตให้ใช้แท็บนี้\n\n')+info.code+'\n\n'+(selected.connected?(selected.responsive?ui('แท็บตอบรับอยู่: '):ui('มีการอนุญาตแท็บไว้ แต่กำลังรอสัญญาณ: '))+selected.title:ui('ยังไม่ได้เชื่อมแท็บ'))+ui('\nจับคู่ครั้งแรกครั้งเดียว เปิดโหมดจำ Chrome ในส่วนขยายแล้วเปิดแอปใหม่จะเชื่อมกลับเอง รหัสนี้ไม่ใช่คีย์ Gemini'),buttons:[ui('ปิด'),ui('คัดลอกรหัส')],defaultId:0,cancelId:0});}finally{privateCaptureDialog--;}if(answer.response===1)require('electron').clipboard.writeText(info.code);}catch(err){await dialog.showMessageBox({type:'error',message:ui('เปิดการเชื่อม Chrome ไม่สำเร็จ'),detail:err.message});}
    }},
    {id:'caprii-speech',label:resolveLang(cfg.lang)==='en'?'Read dialogue aloud (English voice)':ui('อ่านบทพูดด้วยเสียงไทย'),type:'checkbox',checked:cfg.speechThai===true,click:item=>updateConfig({speechThai:item.checked})},
    { id:'caprii-auto-actions', label:ui('โหมดไม่ถาม: จอ/เว็บ/เปิดไฟล์และโปรแกรม (จนปิด Caprii)'), type:'checkbox', checked:automaticActions, click:item=>{
      for(const controller of chats.values())controller.abort();
      automaticActions=item.checked===true;
      updateConfig({});
    } },
    { id:'caprii-desktop-test', label: ui('ทดสอบเมาส์และการพิมพ์'), enabled: process.platform === 'win32', click: async () => {
      if (chats.size) { await dialog.showMessageBox({ message: ui('หยุดงานปัจจุบันก่อนเริ่มทดสอบ') }); return; }
      const controller = new AbortController(); chats.set('selftest', controller);
      try { await require('./desktop-self-test').desktopSelfTest({ BrowserWindow, screen, desktopCapturer, dialog, lang:resolveLang(config.load().lang), signal: controller.signal }); }
      catch (err) { await dialog.showMessageBox({ type: 'error', message: ui('ทดสอบไม่สำเร็จ'), detail: err.message }); }
      finally { chats.delete('selftest'); }
    } },
    { id:'caprii-bond', label: t.sync(Math.min(100, Math.floor(xp / 10)), t.stages[stage]), enabled: false },
    { type: 'separator' },
    {id:'caprii-pickup',label:resolveLang(cfg.lang)==='en'?'Pick up character — move and click to place':ui('จับย้ายตัวละคร — ขยับเมาส์แล้วคลิกวาง'),click:()=>sendCommand('pickup')},
    { id:'caprii-teleport', label: t.teleport, click: () => sendCommand('teleport') },
    { id:'caprii-satellite', label: t.satellite, click: () => sendCommand('satellite') },
    {id:'caprii-task-animations',label:resolveLang(cfg.lang)==='en'?'AI task reactions':ui('ท่าทางประกอบงาน AI'),type:'checkbox',checked:cfg.taskAnimations!==false,click:item=>updateConfig({taskAnimations:item.checked})},
    { id:'caprii-demo', label: t.demo, click: playDemo },
    { id:'caprii-help', label: t.help, click: () => sendCommand('welcome') },
    ...(cfg.claude ? [{ id:'caprii-report', label: t.report, click: () => sendCommand('report') }] : []),
    { id:'caprii-talk', label: t.talk, click: () => sendCommand('chat') },
    { id:'caprii-look', label: t.lookNow, click: () => sendCommand('look') },
    {
      id:'caprii-reminders', label: t.reminders,
      submenu: reminders.length
        ? reminders.map((r) => ({
          label: `${when(r.at)} · ${(r.text || '…').slice(0, 50)}`,
          submenu: [{ label: t.cancelReminder, click: () => cancelReminder(r.id) }],
        }))
        : [{ label: t.noReminders, enabled: false }],
    },
    { id:'caprii-custom', label: t.custom, click: () => sendCommand('customize') },
    { id:'caprii-visibility', label: cfg.visible ? t.hide : t.show, accelerator: 'Ctrl+Alt+C', click: () => toggleVisible() },
    { type: 'separator' },
    {
      id:'caprii-size', label: t.size,
      submenu: [[t.small, 0.45], [t.medium, 0.6], [t.large, 0.8]].map(([label, scale]) => ({
        label, type: 'radio', checked: Math.abs(cfg.scale - scale) < 0.01, click: () => updateConfig({ scale }),
      })),
    },
    {
      id:'caprii-sound', label: t.sound,
      submenu: [
        { label: t.mute, type: 'checkbox', checked: cfg.muted, click: (item) => updateConfig({ muted: item.checked }) },
        { type: 'separator' },
        {
          label: t.soundsDir,
          click: () => {
            fs.mkdirSync(userSoundsDir(), { recursive: true });
            shell.openPath(userSoundsDir());
          },
        },
      ],
    },
    {
      id:'caprii-screen', label: t.screen,
      enabled: screens.length > 1,
      submenu: [
        ...screens.map((d, i) => ({
          label: `${i + 1} — ${d.size.width}×${d.size.height}`,
          type: 'radio',
          checked: d.id === current,
          click: () => d.id !== current && sendCommand('goScreen', { id: d.id }), // she goes over there herself
        })),
        { type: 'separator' },
        { label: t.follow, type: 'checkbox', checked: cfg.follow !== false, click: (item) => updateConfig({ follow: item.checked }) },
      ],
    },
    {id:'caprii-task-window',label:ui('แสดงหน้าต่างติดตามงาน'),type:'checkbox',checked:cfg.showTaskWindow===true,click:item=>updateConfig({showTaskWindow:item.checked})},
    {id:'caprii-reach',label:ui('Agent Reach: ตรวจความพร้อม'),click:async()=>{try{const r=await require('./agent-reach').createReach({packaged:app.isPackaged,resourcesPath:process.resourcesPath}).status(AbortSignal.timeout(10000));await dialog.showMessageBox({message:ui('Agent Reach พร้อมใช้งาน'),detail:ui('รุ่น ')+r.version+ui(' — อ่านเว็บ ค้นข้อมูล และคำบรรยาย YouTube แบบสาธารณะ ไม่คัดลอกบัญชีและไม่ถอดเสียงแบบมีค่าใช้จ่าย')});}catch(err){await dialog.showMessageBox({type:'error',message:ui('Agent Reach ยังไม่พร้อม'),detail:err.message});}}},
    {id:'caprii-model-profile',label:ui('โหมดคุณภาพโมเดล'),submenu:[
      {label:ui('เลือกโมเดลเอง'),type:'radio',checked:!cfg.modelProfile||cfg.modelProfile==='manual',click:()=>updateConfig({modelProfile:'manual'})},
      ...[['speed',ui('รวดเร็ว — Flash Lite')],['balanced',ui('สมดุล — Flash ที่ไม่ใช่ Lite')],['quality',ui('คุณภาพสูง — Pro ถ้ามีใน API')]].map(([profile,label])=>({id:'caprii-profile-'+profile,label,type:'radio',checked:cfg.modelProfile===profile,enabled:cfg.provider==='gemini'&&!!chatModels?.length,click:()=>chooseModelProfile(profile)})),
      {label:ui('API อาจมีค่าใช้จ่าย/โควตา แยกจาก Gemini บนเว็บ'),enabled:false},
    ]},
    require('./response-style').responseLengthMenu(cfg.responseLength,value=>updateConfig({responseLength:value}),resolveLang(cfg.lang)),
    require('./personality').personalityMenu(cfg,value=>{const mode=require('./personality').resolvePersonality(value);updateConfig({personalityStyle:mode,rebeccaPersonality:mode!=='normal'});},resolveLang(cfg.lang)),
    {id:'caprii-focus',label:ui('โฟกัสงาน: ตอบตามข้อเท็จจริงและความยาก'),type:'checkbox',checked:cfg.assistantFocus!==false,click:item=>updateConfig({assistantFocus:item.checked})},
    {
      id:'caprii-model', label: t.chatModel,
      submenu: [
        { label: t.aiSetup, click: () => sendCommand('setupChat') },
        { type: 'separator' },
        ...Object.entries(llm.PROVIDERS).map(([provider, p]) => ({
          label: p.label, type: 'radio', checked: cfg.provider === provider, click: () => pickProvider(provider),
        })),
        { type: 'separator' },
        ...(chatModels?.length
          ? chatModels.map((name) => ({
            label: cloud.free.includes(name) ? `${name} · ${t.cloudFree}` : name,
            type: 'radio', checked: name === pickModel(cfg), click: () => updateConfig({ chatModel: name, modelProfile:'manual' }),
          }))
          : [{ label: (chatError || t.noOllama).slice(0, 80), enabled: false }]),
        // Ollama's free cloud models when you're signed in to it, fetched on the click (it takes a second)
        ...(cfg.provider === 'ollama' && chatModels ? [
          ...cloud.free.filter((name) => !chatModels.includes(name)).map((name) => ({
            label: `${name} · ${t.cloudFree}`, type: 'radio', checked: false, click: () => fetchModel(name).catch(() => rebuildTray()),
          })),
          ...(cloud.account?.signin ? [{ label: t.cloudSignin, click: signInToOllama }] : []),
        ] : []),
        { type: 'separator' },
        ...(cfg.provider === 'claude' ? [
          { label: `Claude Code: ${cfg.claudeCwd || app.getPath('home')}`, click: pickClaudeFolder },
          {
            label: 'Claude Code permissions',
            submenu: llm.CLAUDE_MODES.map((mode) => ({
              label: mode, type: 'radio', checked: cfg.claudeMode === mode, click: () => updateConfig({ claudeMode: mode }),
            })),
          },
        ] : []),
        { label: t.forget, click: forgetChats },
        // the key (or the address) of the one picked, pasted in her panel
        { label: t.apiKey, click: () => sendCommand('setupKey') },
      ],
    },
    {id:'caprii-spotify-desktop',label:resolveLang(cfg.lang)==='en'?'Use Spotify Windows for music and library playback':'ใช้แอป Spotify Windows เล่นเพลงและคลังเพลง',type:'checkbox',enabled:process.platform==='win32',checked:cfg.spotifyDesktop!==false,click:item=>updateConfig({spotifyDesktop:item.checked})},
    {id:'caprii-spotify-auto',label:resolveLang(cfg.lang)==='en'?'Play music automatically when opening Spotify':ui('เล่นเพลงอัตโนมัติเมื่อเปิด Spotify'),type:'checkbox',checked:cfg.spotifyAutoPlay!==false,click:item=>updateConfig({spotifyAutoPlay:item.checked})},
    { id:'caprii-idle-chatter',label:resolveLang(cfg.lang)==='en'?'Idle small talk':ui('พูดเล่นตอนว่าง'),type:'checkbox',checked:cfg.idleChatter===true,click:item=>updateConfig({idleChatter:item.checked}) },
    { id:'caprii-wander', label: t.wander, type: 'checkbox', checked: cfg.wander, click: (item) => updateConfig({ wander: item.checked }) },
    { id:'caprii-possess', label: t.possess, type: 'checkbox', checked: cfg.possess, click: (item) => updateConfig({ possess: item.checked }) },
    { id:'caprii-jealous', label: t.jealous, type: 'checkbox', checked: cfg.jealous !== false, click: (item) => updateConfig({ jealous: item.checked }) },
    { id:'caprii-pc-react', label: t.pcReact, type: 'checkbox', checked: cfg.pcReact !== false, click: (item) => updateConfig({ pcReact: item.checked }) },
    {
      // she asks first (what she'll send where), then turns it on herself
      id:'caprii-screen-commentary',label:resolveLang(cfg.lang)==='en'?'Observe screen and comment (AI)':ui('ดูจอแล้วพูดสิ่งที่เห็น (AI)'), type: 'checkbox', checked: Boolean(cfg.watchScreen),
      click: (item) => {
        sendCommand('watchScreen', { on: item.checked });
        rebuildTray(); // as it is until she's asked
      },
    },
    {
      id:'caprii-rest', label: t.rest,
      submenu: [['corner', t.restCorner], ['taskbar', t.restTaskbar]].map(([rest, label]) => ({
        label, type: 'radio', checked: cfg.rest === rest, click: () => updateConfig({ rest }),
      })),
    },
    // the coding assistant she watches (a new one: she says hello and offers to plug herself in), or none
    {
      id:'caprii-watch', label: t.watch,
      submenu: [
        ...Object.entries(ASSISTANTS).map(([id, { name }]) => ({
          label: name,
          type: 'radio',
          checked: cfg.claude && watched.id === id,
          click: () => {
            const other = watched.id !== id;
            updateConfig({ claude: true, assistant: id, ...(other && { linked: false, welcomed: false }) });
            if (other) sendCommand('assistantChanged');
          },
        })),
        { label: t.watchNone, type: 'radio', checked: !cfg.claude, click: () => updateConfig({ claude: false }) },
      ],
    },
    {
      id:'caprii-motion', label: t.motion,
      submenu: [['auto', t.motionAuto], ['full', t.motionFull], ['reduced', t.motionReduced]].map(([motion, label]) => ({
        label, type: 'radio', checked: cfg.motion === motion, click: () => updateConfig({ motion, motionAsked: true }),
      })),
    },
    {
      id:'caprii-display', label: t.display,
      // only read when she starts: she restarts in the mode picked
      submenu: [['auto', t.displayAuto], ['gl', t.displayGl], ['software', t.displaySoftware]].map(([render, label]) => ({
        label, type: 'radio', checked: cfg.render === render,
        click: () => {
          if (cfg.render === render) return;
          config.save({ render });
          app.relaunch();
          app.exit(0);
        },
      })),
    },
    {
      id:'caprii-language', label: t.lang,
      submenu: require('./language').languageMenu(resolveLang(cfg.lang), lang=>updateConfig({lang})),
    },
    {
      id:'caprii-startup', label: t.startup,
      type: 'checkbox',
      checked: app.getLoginItemSettings(loginItemOptions()).openAtLogin,
      click: (item) => app.setLoginItemSettings({ ...loginItemOptions(), openAtLogin: item.checked }),
    },
    // her hooks, while she watches Claude Code
    ...(cfg.claude ? [
      { type: 'separator' },
      hookState.installed
        ? { id:'caprii-hooks-status', label: t.hooksOn, enabled: false }
        : { id:'caprii-hooks-status', label: t.hooksOff, click: () => runHooks('install') },
      ...(hookState.installed ? [{ id:'caprii-hooks-remove', label: t.hooksRemove, click: () => runHooks('uninstall') }] : []),
    ] : []),
    { type: 'separator' },
    { id:'caprii-quit', label: t.quit, click: () => app.quit() },
  ];
  const menu = Menu.buildFromTemplate(require('./context-menu').organizeMenu(items,{lang:resolveLang(cfg.lang),version:app.getVersion()}));
  tray.setContextMenu(menu);
  trayMenu = menu;
}

// Run from a clone (`npm start`), electron.exe alone would open the default Electron app at login:
// it needs the project folder as argument.
function loginItemOptions() {
  return app.isPackaged ? {} : { path: process.execPath, args: [ROOT] };
}

// From the tray, she says how it went; from her welcome panel (quiet), the panel does.
function runHooks(action, { quiet = false } = {}) {
  let outcome;
  try {
    const result = action === 'install' ? activeHooks().install() : activeHooks().uninstall();
    outcome = { action, ok: true, file: result.file };
  } catch (err) {
    outcome = { action, ok: false, error: err.message };
  }
  if (!quiet) sendCommand('hooks', outcome);
  rebuildTray();
  return outcome;
}

// The model she talks with: the one picked in her menu if it's still installed, else the first one
// on this PC (a cloud model only once you pick it).
async function chooseModelProfile(profile){
  if(chats.size){await dialog.showMessageBox({message:ui('หยุดงานปัจจุบันก่อนเปลี่ยนโมเดล')});rebuildTray();return;}
  const cfg=config.load(),model=require('./model-profiles').candidates(chatModels,profile)[0];
  if(cfg.provider!=='gemini'||!model){await dialog.showMessageBox({message:ui('ไม่พบโมเดลสำหรับโหมดนี้ในรายชื่อ API'),detail:ui('เลือกผู้ให้บริการ Gemini และตรวจรายชื่อโมเดลก่อน รายชื่อไม่ได้ยืนยันสิทธิ์หรือโควตาในการตอบจริง')});rebuildTray();return;}
  const controller=new AbortController();chats.set('model-profile',controller);
  try{
    const answer=await dialog.showMessageBox(overlay,{type:'question',message:ui('ทดสอบและใช้โมเดลนี้?'),detail:model+ui('\n\nจะส่งคำถามทดสอบสั้นหนึ่งครั้งก่อนบันทึก การเรียก API อาจใช้โควตาหรือคิดค่าบริการตามบัญชี และสิทธิ์ Gemini บนเว็บไม่ใช่สิทธิ์ API โมเดลนี้ไม่รับประกันว่าทำงานเหมือน Gemini บนเว็บทุกอย่าง'),buttons:[ui('ยกเลิก'),ui('ทดสอบแล้วใช้')],defaultId:0,cancelId:0,signal:controller.signal});
    if(answer.response!==1)return;
    const result=await require('./chat-runner').runChat({models:[model],signal:controller.signal,timeoutMs:profile==='quality'?60000:30000,maxAttempts:1,request:(chosen,_delta,signal)=>llm.chat(cfg.provider,llmConfig(cfg),{model:chosen,messages:[{role:'system',content:ui('ตอบเป็นภาษาไทยสั้น ๆ')},{role:'user',content:ui('ตอบว่าพร้อมใช้งาน เป็นภาษาไทย')}]},()=>{},signal)});
    if(!(resolveLang(cfg.lang)==='en'?/[A-Za-z]/:/[\u0e00-\u0e7f]/).test(result.text))throw Error(ui('โมเดลยังไม่ตอบภาษาไทยตามการทดสอบ'));
    controller.signal.throwIfAborted();updateConfig({modelProfile:profile,chatModel:model});
  }catch(err){if(!controller.signal.aborted)await dialog.showMessageBox({type:'error',message:ui('ยังไม่ได้เปลี่ยนโมเดล ทดสอบไม่สำเร็จ'),detail:err.message});}
  finally{chats.delete('model-profile');rebuildTray();}
}

function pickModel(cfg = config.load()) {
  if (!chatModels?.length) return null;
  if (chatModels.includes(cfg.chatModel)) return cfg.chatModel;
  if(cfg.modelProfile && cfg.modelProfile!=='manual')return null; // Retest explicitly if an opted-in model disappears.
  return chatModels.find((m) => !ollama.isCloud(m)) || chatModels[0];
}

async function refreshModels() {
  const cfg = config.load();
  chatError = null;
  chatErrorCode = null;
  chatModels = await llm.models(cfg.provider, llmConfig(cfg)).catch((err) => {
    chatError = err.message;
    chatErrorCode = err.code || null;
    return null;
  });
  rebuildTray();
  if (cfg.provider === 'ollama' && chatModels) refreshCloud(); // in the background: it asks ollama.com
  return chatModels;
}

// Whether you're signed in to Ollama, and its free cloud models if so. Once a minute at most.
let cloudCheck = null; // the look under way
function refreshCloud(force = false) {
  if (!force && Date.now() - cloud.at < 60000) return cloudCheck || Promise.resolve(cloud);
  const at = Date.now();
  cloud.at = at;
  cloudCheck = (async () => {
    const account = await ollama.account();
    const free = account?.name ? await ollama.freeModels() : [];
    cloud = { at, account, free };
    rebuildTray();
    return cloud;
  })().finally(() => { cloudCheck = null; });
  return cloudCheck;
}

// A model fetched with Ollama (a cloud one is only a small file), then her chat on it.
async function fetchModel(name, onProgress, signal) {
  await setup.pullModel(name, onProgress, signal);
  updateConfig({ provider: 'ollama' });
  await refreshModels();
  const model = chatModels?.find((m) => m === name || m.startsWith(`${name}:`));
  if (model) updateConfig({ chatModel: model });
  return model;
}

// The page that links this PC to your Ollama account, then a look every few seconds until you're in.
async function signInToOllama() {
  if (!cloud.account?.signin) return;
  shell.openExternal(cloud.account.signin);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    if ((await refreshCloud(true)).account?.name) return;
  }
}

// Her answer from the model picked, or from the next one when that one can't: too busy twice in a row
// (Gemini's "high demand", an Ollama cloud model out of free use), not served anymore (an older model
// closed to new keys), or signed out of Ollama. A model on this PC first. The model that answered is
// kept for next time.
async function chatWithFallback(cfg, messages, send, signal, {agent=false}={}) {
  messages=require('./personality').personalityMessages(messages,cfg);
  messages=require('./response-style').responseMessages(messages,cfg.responseLength,agent?{question:messages.find(m=>m.role==='user')?.content}:{});
  const selected = pickModel(cfg);
  let requests=0;
  const { text, model } = await require('./chat-runner').runChat({
    models: require('./model-profiles').fallbackModels({provider:cfg.provider,selected,models:chatModels||[]}), signal, onDelta: send, timeoutMs:cfg.modelProfile==='quality'?60000:30000,
    request: async (model, onDelta, signal) => {
      const text=await require('./thai-language').thaiResponse({messages,personality:cfg,lang:resolveLang(cfg.lang),request:async fixed=>{if(++requests>3)throw Object.assign(Error(ui('ถึงขีดจำกัดการขอคำตอบ กรุณาลองใหม่')),{code:'budget'});return llm.chat(cfg.provider,llmConfig(cfg),{model,messages:fixed,jsonMode:llm.isTaskActionRequest(fixed, agent)},()=>{},signal);}});
      onDelta(text);return text;
    },
  });
  if (model !== selected && config.load().provider === cfg.provider && config.load().chatModel === cfg.chatModel) updateConfig({ chatModel: model });
  return text;
}

// She looks at your screen (look.js): a picture of the screen she's on, kept here in memory a moment
// for her AI to look at, never written anywhere. 1280 px wide at most: enough to read, light to send.
let privateCaptureDialog=0;
let captureQueue=Promise.resolve();
function withoutCapriiOverlay(capture){
  const next=captureQueue.then(async()=>{
    if(privateCaptureDialog)throw Error(ui('ปิดหน้าต่างรหัสเชื่อมต่อก่อนจับภาพหน้าจอ'));
    const windows=BrowserWindow.getAllWindows().filter(w=>!w.isDestroyed()&&w.webContents.getURL().startsWith('capri://app/')&&w.isVisible()&&!w.isMinimized()).map(window=>({window,focused:window.isFocused()}));
    try{for(const {window} of windows)window.hide();if(windows.length)await new Promise(r=>setTimeout(r,100));return await capture();}
    finally{for(const {window,focused} of windows){if(!window.isDestroyed()){if(focused&&chats.size===0){window.show();window.focus();}else window.showInactive();}}}
  });
  captureQueue=next.then(()=>{},()=>{});return next;
}
const snaps = new Map(); // id -> the picture, base64 JPEG
async function snapScreen() {
  const d = targetDisplay();
  const k = d.scaleFactor || 1;
  const fit = Math.min(1, 1280 / (d.bounds.width * k));
  const size = { width: Math.round(d.bounds.width * k * fit), height: Math.round(d.bounds.height * k * fit) };
  const sources = await withoutCapriiOverlay(()=>desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size }));
  const src = sources.find((s) => s.display_id === String(d.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('no picture of the screen');
  return src.thumbnail.toJPEG(72).toString('base64');
}

// What her AI says about that picture, as her (`persona`), asked `prompt`. With a code when it can't:
// 'noai' (nothing to ask), 'novision' (that model can't look at pictures).
async function sayAboutSnap({ id, persona, prompt, history = [], automatic = false }, signal) {
  if(automatic && (!config.load().watchScreen || !config.load().lookAsked)){snaps.delete(id);return {ok:false,code:'disabled'};}
  const image = snaps.get(id);
  snaps.delete(id);
  if (!image) return { ok: false, error: 'the picture is gone' };
  const cfg = config.load();
  if (!chatModels?.length) await refreshModels();
  const model = pickModel(cfg);
  if (!model) return { ok: false, code: 'noai' };
  if (cfg.provider === 'claude') return { ok: false, code: 'novision', model: 'Claude Code' };
  if (cfg.provider === 'ollama' && !(await ollama.canSee(model))) return { ok: false, code: 'novision', model };
  const user = cfg.provider === 'ollama'
    ? { role: 'user', content: prompt, images: [image] }
    : { role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } }] };
  // Each screen observation is grounded in this image/question, not unrelated previous tasks.
  const messages = require('./response-style').responseMessages(require('./personality').personalityMessages([{role:'system',content:persona},{...user}],cfg),cfg.responseLength,{question:prompt});
  let requests=0;
  try {
    const result = await require('./chat-runner').runChat({ models: [model], signal, maxAttempts: 2,
      request: (model, delta, signal) => require('./thai-language').thaiResponse({messages,personality:cfg,lang:resolveLang(cfg.lang),request:fixed=>{if(++requests>2)throw Object.assign(Error(ui('ถึงขีดจำกัดการขอคำตอบ กรุณาลองใหม่')),{code:'budget'});return llm.chat(cfg.provider,llmConfig(cfg),{model,messages:fixed},()=>{},signal);}}),
    });
    return { ok: true, text: result.text, model };
  } catch (err) {
    const novision = /image|vision|multimodal|modalit|image_url|content.*(part|type)/i.test(err.message);
    return { ok: false, error: err.message, code: novision ? 'novision' : err.code || null, model };
  }
}

async function pickProvider(provider) {
  for (const controller of chats.values()) controller.abort();
  updateConfig({ provider, modelProfile:'manual' });
  await refreshModels();
  if (chatErrorCode) sendCommand('setupKey'); // it needs a key or an address: she asks for it
}

// What llm.js gets: the config with its keys opened (they're kept encrypted, setup.js)
function llmConfig(cfg = config.load()) {
  return { ...cfg, apiKeys: setup.openKeys(cfg.apiKeys) };
}

async function pickClaudeFolder() {
  const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openDirectory'], defaultPath: config.load().claudeCwd || app.getPath('home') });
  if (canceled || !filePaths[0]) return;
  llm.resetClaude(); // a new folder, a new Claude Code conversation (hers goes on)
  saveMemory({ claude: null });
  updateConfig({ claudeCwd: filePaths[0] });
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(ROOT, 'assets', 'icons', 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('Capri');
  tray.on('click', () => sendCommand('status'));
  rebuildTray();
}

function registerIpc() {
  ipcMain.on('overlay:interactive', (e, on) => {
    if(e.sender===overlay?.webContents)overlayInput.setInteractive(on);
  });
  ipcMain.on('overlay:hold', (e, on) => {if(e.sender===overlay?.webContents)overlayInput.hold(on);});
  ipcMain.on('overlay:rearm', () => rearmOverlay()); // the pointer moved over her and she never heard of it
  localizedHandle('overlay:cursor', () => {
    const p = screen.getCursorScreenPoint();
    const b = overlay.getBounds();
    const inside = p.x >= b.x && p.y >= b.y && p.x < b.x + b.width && p.y < b.y + b.height;
    return { x: p.x - b.x, y: p.y - b.y, inside, display: displayAt(p).id, primaryDown:windowWatch?.primaryDown?.()??null };
  });
  // your screens (their bounds), the one she's on, and where her window is
  localizedHandle('screens:list', () => {
    const o = overlay.getBounds();
    return {
      current: targetDisplay().id,
      origin: { x: o.x, y: o.y },
      list: displays().map(({ id, bounds: b }) => ({ id, x: b.x, y: b.y, w: b.width, h: b.height })),
    };
  });
  localizedHandle('screens:move', async (_e, id) => {
    const area = moveOverlay(id);
    if (!area) return null;
    await new Promise((r) => setTimeout(r, 60));
    overlay.setBounds(area); // again, once Windows has settled it on its new screen
    const o = overlay.getBounds();
    return { origin: { x: o.x, y: o.y }, width: o.width, height: o.height, gap: overlayArea().gap };
  });
  localizedHandle('config:get', () => rendererConfig());
  localizedHandle('hooks:status', () => activeHooks().status());
  localizedHandle('config:set', (_e, patch) => updateConfig(patch));
  localizedHandle('voice:dictate',async event=>{
    if(event.sender!==overlay?.webContents)return{error:ui('ผู้เรียกไม่ถูกต้อง')};
    if(process.platform!=='win32')return{error:ui('ใช้ Windows Voice Typing ได้บน Windows เท่านั้น')};
    if(chats.size)return{error:ui('หยุดงานปัจจุบันก่อนเริ่มพิมพ์ด้วยเสียง')};
    const controller=new AbortController();chats.set('dictation',controller);
    try{
      const answer=await dialog.showMessageBox(overlay,{type:'info',message:ui('เริ่มพิมพ์คำสั่งด้วยเสียงผ่าน Windows?'),detail:ui('เลือกภาษาแป้นพิมพ์เป็นไทยก่อน Windows เป็นผู้ประมวลผลเสียงตามการตั้งค่าระบบ ซึ่งอาจใช้บริการออนไลน์ของ Microsoft แอปไม่บันทึกเสียงเอง\nข้อความจะลงช่องแชตให้คุณตรวจ หยุดไมค์แล้วกดส่งเอง ไม่มีการส่งคำสั่ง AI อัตโนมัติ\nหยุดไมค์จากแถบ Windows หรือกด Win+H อีกครั้ง (Ctrl+Alt+Esc หยุดงาน AI แต่ไม่ได้ปิดไมค์ของ Windows)'),buttons:[ui('ยกเลิก'),ui('เริ่มพิมพ์ด้วยเสียง')],defaultId:0,cancelId:0,signal:controller.signal});
      if(answer.response!==1)return{cancelled:true};
      controller.signal.throwIfAborted();overlay.setFocusable(true);overlay.show();overlay.focus();overlay.webContents.focus();
      const focused=await overlay.webContents.executeJavaScript(`(()=>{const e=document.querySelector('.panel__input'),form=document.querySelector('.panel__chat');if(!e||e.type==='password'||e.disabled||!form||form.hidden||!e.getClientRects().length)return false;e.focus();return document.activeElement===e;})()`);
      if(!focused)return{error:ui('เปิดช่องแชตปกติก่อน ไม่ใช้การพิมพ์เสียงในช่องคีย์หรือรหัสผ่าน')};
      return await require('./windows-dictation').startWindowsDictation({signal:controller.signal});
    }catch(err){return{error:controller.signal.aborted?ui('ยกเลิกแล้ว'):err.message};}finally{chats.delete('dictation');}
  });
  localizedHandle('demo:window', (_e, open) => demoWindow(open));
  // right-clicking her: the same menu as the tray icon (which Windows often hides behind the ^ by the clock)
  ipcMain.on('menu:open', () => trayMenu?.popup({ window: overlay }));
  // her welcome panel's buttons
  localizedHandle('hooks:install', () => runHooks('install', { quiet: true }));
  localizedHandle('claude:found', () => fs.existsSync(path.dirname(activeHooks().status().file))); // Claude Code keeps its settings there
  ipcMain.on('claude:help', () => shell.openExternal(activeAssistant().help));
  localizedHandle('windows:get', () => lastWindows);
  // talking to her (chat.js): is Ollama there, with a model to talk with
  localizedHandle('chat:status', async () => {
    const cfg = config.load(true); // keys may have been edited by hand
    const { provider } = cfg;
    const models = await refreshModels();
    if (!models) return { ok: false, error: chatError || 'offline', code: chatErrorCode, provider };
    if (!models.length) return { ok: false, error: 'nomodel', provider };
    const model = pickModel();
    llm.warm(provider, model); // loading while you type your first message
    const local = llm.isLocal(provider, cfg, model);
    return { ok: true, version:app.getVersion(), provider, model, agent: provider === 'claude', local, warmup: provider === 'ollama' && local };
  });
  // her answer, streamed to the overlay piece by piece as `chat:delta`
  require('./agent-window').registerAgentWindowIpc(ipcMain);
  localizedHandle('agent:run', async (_e, request = {}) => {
    const { id, goal, scope, previousInstruction } = request;
    if (_e.sender !== overlay?.webContents || !Number.isSafeInteger(id) || typeof goal !== 'string' || !goal.trim() || goal.length > 8000 || (previousInstruction!==undefined&&(typeof previousInstruction!=='string'||previousInstruction.length>8000)) || (scope!==undefined&&!['public-web','selected-tab'].includes(scope))) return { ok: false, error: 'Invalid agent request' };
    if (chats.size) return { ok: false, error: 'Another task is running' };
    const abort = new AbortController();
    chats.set(id, abort);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]);
    const animate=phase=>overlay?.webContents.send('task:animation',{id,phase});
    let task = null, browser = null, taskPermissions = null;
    try {
      if(scope==='selected-tab'&&!chromeBroker.status().connected)throw Error(ui('ยังไม่ได้เชื่อมแท็บ Chrome ที่พร้อมใช้งาน เปิดเมนู เชื่อมแท็บ Chrome… แล้วอนุญาตแท็บนี้ก่อน ยังไม่ได้อ่านหรือกรอกข้อมูล'));
      if(!automaticActions)animate('waiting');
      const consent = automaticActions ? {response:1} : await dialog.showMessageBox(overlay, {
        type: 'question', buttons: scope==='public-web'?[ui('ยกเลิก'),ui('อ่านเว็บสาธารณะ')]:scope==='selected-tab'?[ui('ยกเลิก'),ui('อ่าน/กรอกแท็บที่เชื่อม')]:[ui('ยกเลิก'), ui('ทำงานบนจอ/เว็บ'), ui('เลือกโฟลเดอร์โปรเจกต์')], defaultId: 0, cancelId: 0, signal,
        message: ui('เริ่มงาน Agent แบบไหน?'),
        detail: ui('คำสั่งและข้อมูลที่คุณอนุมัติจะส่งให้ผู้ให้บริการ AI ขออนุญาตแยกก่อนอ่าน/แก้ไฟล์ เปิดเว็บ ควบคุมหน้าจอ หรือรันสคริปต์ ไม่เก็บความจำข้ามงาน\nหยุดฉุกเฉิน Ctrl+Alt+Esc\n') + goal,
      });
      signal.throwIfAborted();
      animate('working');
      if (consent.response === 0) return { ok: false, canceled:true, error: ui('ยกเลิกแล้ว') };
      let projectRoot = app.getPath('temp');
      const allowProjectFiles = scope===undefined&&consent.response === 2;
      if (allowProjectFiles) {
        const picked = await dialog.showOpenDialog(overlay, { properties: ['openDirectory'] });
        signal.throwIfAborted();
        if (picked.canceled) return { ok: false, canceled:true, error: ui('ยกเลิกแล้ว') };
        projectRoot = picked.filePaths[0];
      }
      const cfg = config.load();
      if (cfg.provider === 'claude') throw new Error('Project Agent requires Gemini or another chat/vision provider. Claude Code has its own agent mode.');
      task = require('./agent-window').createAgentWindow({ BrowserWindow, goal, show:cfg.showTaskWindow===true,lang:resolveLang(cfg.lang), stop: () => abort.abort() });
      browser = (chromeBroker.status().paired||chromeBroker.status().connected) ? chromeBroker.browser() : require('./agent-browser').createBrowser({ BrowserWindow, session: require('electron').session });
      const desktop = require('./agent-desktop').createDesktop({ desktopCapturer, screen, platform: emergencyStopReady ? process.platform : 'unavailable', withCapture:withoutCapriiOverlay,
        beforeCapture: async () => { if (emergencyStopReady) task.hide(); await new Promise(resolve => setTimeout(resolve, 200)); },
      });
      const tools = require('./agent-tools').createAgentTools({ ...(scope==='public-web'?{}:scope==='selected-tab'?{browser}:{browser,desktop,screen}), reach:scope==='selected-tab'?null:require('./agent-reach').createReach({packaged:app.isPackaged,resourcesPath:process.resourcesPath}), openExternal:scope!==undefined?null:url=>launch.site(url), launcher:scope!==undefined?null:require('./agent-launcher').createLauncher({shell,roots:require('./agent-launcher').defaultRoots(app)}), uia:scope===undefined&&desktop.supportedInput?require('./agent-uia').createUIAutomation({desktop}):null });
      if(scope==='selected-tab'){const wanted=require('./task-completion').requirements(goal);if(wanted.noInput&&wanted.noSubmit)for(const name of tools.tools.keys())if(!name.startsWith('math.')&&!['browser.read','browser.expect','browser.expect_value'].includes(name))tools.tools.delete(name);}
      taskPermissions = require('./task-permissions').createTaskPermissions({signal, automatic:()=>automaticActions, prompt: async (action, reusable) => {
        signal.throwIfAborted();
        if(task.window.isDestroyed())return 'deny';
        if(config.load().showTaskWindow===true){task.window.restore();task.window.show();}
        animate('waiting');
        const answer=await dialog.showMessageBox(task.window,{
          type:'warning',buttons:[ui('ไม่อนุญาต'),ui('อนุญาตครั้งนี้'),...(reusable?[ui('อนุญาตตลอดงานนี้')]:[])],defaultId:0,cancelId:0,signal,
          message:ui('Caprii ขออนุญาต: ')+action.tool,
          detail:(reusable?ui('อนุญาตตลอดงานนี้: ใช้จอหรือหน้าต่างเดิมต่อได้จนจบงาน กดหยุด หรือครบ 5 นาที การควบคุมหน้าต่างรวมการพิมพ์ คลิก และส่งแบบฟอร์ม พร้อมส่งภาพจอและชื่อหน้าต่างให้ AI เมื่อเปลี่ยนหน้าต่างหรือจอจะถามใหม่\n\n'):'')+JSON.stringify(action,null,2)
        });
        animate('working');
        if(action.tool.startsWith('desktop.'))task.hide();
        return answer.response===2?'task':answer.response===1?'once':'deny';
      }});
      if (!chatModels?.length) await refreshModels();
      const result = await require('./project-agent').runProjectAgent({
        root: projectRoot, goal, signal, tools, allowProjectFiles, requirePlan:true, previousInstruction, browserContext:scope!=='public-web'&&browser.connected?browser.description():null,
        ask: async (messages, signal) => chatWithFallback(cfg, messages, () => {}, signal,{agent:true}),
        approve: action => taskPermissions.approve(action),
        onProgress: event => {
          task.update(event);
          if(event.status==='recovering')overlay?.webContents.send('chat:delta',{id,text:ui('กำลังตรวจและแก้ขั้นตอนที่ติดขัด…\n')});
          if (event.status === 'running' || event.tool === 'plan') overlay?.webContents.send('chat:delta', { id, text: ui("ขั้นตอน {0}: {1}\n",[event.step,({'desktop.look':'ดูหน้าจอ','desktop.windows':'อ่านหน้าต่าง','desktop.input':'ควบคุมหน้าจอ','browser.read':'อ่านแท็บเว็บ','browser.type':'กรอกช่องคำตอบ','browser.select':'เลือกค่าบนเว็บ','browser.check':'ตั้งค่าช่องตัวเลือก','browser.click':'คลิกปุ่ม','browser.expect_value':'ตรวจค่าที่กรอกจริง','browser.expect':'ตรวจผลหน้าเว็บ','math.solve':'ค้นหาคำตอบ','math.evaluate':'คำนวณ','math.verify':'ตรวจคำตอบ','plan':'วางแผน'})[event.tool]||'กำลังดำเนินการ']) });
        },
      });
      const safeSummary=require('./task-result').taskResultText(result,resolveLang(config.load().lang));
      task.finish({ ...result,summary:safeSummary, state: result.verified ? 'done' : 'partial' });
      return { ok: true, text: safeSummary + ui('\nผลตรวจ: ผ่าน ') + result.checks.filter(c=>c.passed).length + ui(' จาก ') + result.checks.length + ui(' รายการ'), verified: result.verified };
    } catch (err) {
      if(signal.aborted)animate('cancelled');
      const error = abort.signal.aborted ? ui('หยุดงานแล้ว') : signal.aborted ? ui('หมดเวลางาน 5 นาที') : err.message;
      task?.finish({ state: signal.aborted ? 'stopped' : 'failed', summary: error });
      return { ok: false, error };
    } finally {
      taskPermissions?.clear();
      await browser?.close().catch(() => {});
      chats.delete(id);
    }
  });
  localizedHandle('chat:image-pick',async event=>{
    if(event.sender!==overlay?.webContents||chats.size)return{ok:false,error:ui('มีคำขออื่นทำงานอยู่')};
    try{const choice=await dialog.showOpenDialog(overlay,{title:ui('แนบรูปให้ Caprii ดู'),properties:['openFile'],filters:[{name:ui('รูปภาพ'),extensions:['png','jpg','jpeg','webp']}]});
      if(choice.canceled||!choice.filePaths[0])return{ok:false,canceled:true};
      const file=choice.filePaths[0],stat=await fs.promises.stat(file);if(!stat.isFile()||stat.size>require('./image-attachments').MAX_FILE)throw Error(ui('เลือกรูปขนาดไม่เกิน 15 MB'));
      return{ok:true,attachment:imageAttachments.add(await fs.promises.readFile(file),path.basename(file))};
    }catch(e){return{ok:false,error:e.message};}
  });
  localizedHandle('chat:image-paste',async event=>{
    if(event.sender!==overlay?.webContents||chats.size)return{ok:false,error:ui('มีคำขออื่นทำงานอยู่')};
    try{const buffer=await require('./image-attachments').clipboardImageBuffer(clipboard);return{ok:true,attachment:imageAttachments.add(buffer)};}catch(e){return{ok:false,error:e.message};}
  });
  ipcMain.on('chat:image-remove',(event,id)=>{if(event.sender===overlay?.webContents)imageAttachments.remove(id);});
  localizedHandle('chat:image-send',async(event,request={})=>{
    if(event.sender!==overlay?.webContents||chats.size||!Number.isSafeInteger(request.id))return{ok:false,error:'Invalid or concurrent image request'};
    const abort=new AbortController();chats.set(request.id,abort);
    try{
      const dataURL=imageAttachments.get(request.attachmentId),cfg=config.load();
      if(!chatModels?.length)await refreshModels();const model=pickModel(cfg);if(!model)throw Error(ui('ยังไม่มีโมเดลพร้อมใช้งาน'));
      if(cfg.provider==='claude'||(cfg.provider==='ollama'&&!await ollama.canSee(model)))return{ok:false,code:'novision',error:ui('โมเดลนี้ยังดูรูปไม่ได้ เลือก Gemini หรือโมเดลที่รองรับภาพแล้วส่งใหม่')};
      const messages=require('./image-attachments').imageMessages({prompt:request.prompt,persona:request.persona||'คุณคือ Caprii ผู้ช่วย AI',dataURL,personality:cfg,responseLength:cfg.responseLength});
      const result=await require('./chat-runner').runChat({models:[model],signal:abort.signal,timeoutMs:cfg.modelProfile==='quality'?60000:30000,maxAttempts:1,request:(chosen,_delta,signal)=>require('./thai-language').thaiResponse({messages,personality:cfg,lang:resolveLang(cfg.lang),request:fixed=>llm.chat(cfg.provider,llmConfig(cfg),{model:chosen,messages:fixed},()=>{},signal)})});
      imageAttachments.remove(request.attachmentId);return{ok:true,text:result.text,model};
    }catch(e){return require('./image-attachments').imageError(e,abort.signal.aborted);}
    finally{chats.delete(request.id);}
  });
  localizedHandle('command:interpret',async(event,request={})=>{
    if(event.sender!==overlay?.webContents||chats.size||!Number.isSafeInteger(request.id)||typeof request.text!=='string'||request.text.length>8000||typeof (request.previous??'')!=='string'||(request.previous||'').length>8000)return{ok:false,error:'Invalid or concurrent command interpretation'};
    const abort=new AbortController();chats.set(request.id,abort);
    try{const cfg=config.load();if(cfg.provider==='claude')return{ok:false,error:'Claude Code uses its own agent. Reopen chat after changing provider.'};
      const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(cfg.modelProfile==='quality'?60000:30000)]);
      let chosen,modelRequests=0;
      const ask=(model,messages,jsonMode,bounded)=>{
        if(++modelRequests>3)throw Object.assign(Error(ui('ถึงขีดจำกัดการขอคำตอบ กรุณาลองใหม่')),{code:'budget'});
        return llm.chat(cfg.provider,llmConfig(cfg),{model,messages,jsonMode},()=>{},bounded);
      };
      const result=await require('./command-interpreter').interpretCommand({
        text:request.text,environment:chromeBroker.status(),history:request.history,profile:cfg,previous:request.previous||'',media:request.media,
        connected:chromeBroker.status().connected===true,lang:resolveLang(cfg.lang),personality:cfg,signal,
        timeoutMs:cfg.modelProfile==='quality'?60000:30000,
        request:async(messages,bounded)=>{
          if(!chatModels?.length)await refreshModels();bounded.throwIfAborted();
          const selected=pickModel(cfg);
          const answer=await require('./chat-runner').runChat({
            models:require('./model-profiles').fallbackModels({provider:cfg.provider,selected,models:chatModels||[]}),
            signal:bounded,timeoutMs:cfg.modelProfile==='quality'?60000:30000,
            request:(model,_delta,attemptSignal)=>ask(model,messages,true,attemptSignal),
          });
          chosen=answer.model;return answer.text;
        },
      });
      if(result.route==='chat'){
        // Validate the existing final answer; only an invalid wording/language draft needs another request.
        let first=true;
        result.reply=await require('./thai-language').thaiResponse({
          messages:[],personality:cfg,lang:resolveLang(cfg.lang),
          request:fixed=>{signal.throwIfAborted();if(first){first=false;return Promise.resolve(result.reply);}return ask(chosen||pickModel(cfg),fixed,undefined,signal);},
        });
        signal.throwIfAborted();
      }
      return{ok:true,...result};
    }catch(error){return{ok:false,error:abort.signal.aborted?ui('หยุดงานแล้ว'):error.message};}finally{chats.delete(request.id);}
  });
  localizedHandle('task:interpret',async(event,request={})=>{
    if(event.sender!==overlay?.webContents||chats.size||!Number.isSafeInteger(request.id)||typeof request.text!=='string'||request.text.length>8000||typeof (request.previous??'')!=='string'||(request.previous||'').length>8000)return{ok:false,error:'Invalid or concurrent interpretation request'};
    const abort=new AbortController();chats.set(request.id,abort);
    try{
      const cfg=config.load();
      if(cfg.provider==='claude')return{ok:true,route:'chat'};
      return{ok:true,...await require('./task-interpreter').interpretTask({text:request.text,previous:request.previous||'',connected:chromeBroker.status().connected===true,lang:resolveLang(cfg.lang),signal:abort.signal,
        request:async(messages,signal)=>{if(!chatModels?.length)await refreshModels();signal.throwIfAborted();return llm.chat(cfg.provider,llmConfig(cfg),{model:pickModel(cfg),messages,jsonMode:true},()=>{},signal);}})};
    }catch(error){return{ok:false,error:abort.signal.aborted?ui('หยุดงานแล้ว'):error.message};}
    finally{chats.delete(request.id);}
  });
  localizedHandle('chat:send', async (_e, { id, messages }) => {
    if (_e.sender !== overlay?.webContents || chats.size || !Array.isArray(messages)) return { ok: false, error: 'Invalid or concurrent chat request' };
    if(require('./task-result').toolRequest(require('./response-style').userText([...messages].reverse().find(m=>m.role==='user'))))return{ok:false,code:'tool_required',error:ui('ยังไม่ได้อ่านหรือกรอกข้อมูล คำสั่งนี้ต้องใช้ Agent และแท็บที่เชื่อมต่อ ไม่ใช่แชตข้อความล้วน')};
    const abort = new AbortController();
    chats.set(id, abort);
    try {
      let streamed = false;
      const send = (text) => {
        streamed = true;
        overlay?.webContents.send('chat:delta', { id, text });
      };
      const cfg = config.load();
      const text = await chatWithFallback(cfg, messages, send, abort.signal);
      if (cfg.provider === 'claude') saveMemory({ claude: llm.claudeMemory() });
      return { ok: true, text };
    } catch (err) {
      return { ok: false, error: abort.signal.aborted ? 'stopped' : err.message, code: err.code || null };
    } finally {
      chats.delete(id);
    }
  });
  ipcMain.on('chat:stop', (_e, id) => { if (_e.sender === overlay?.webContents) {chats.get(id)?.abort();} });
  // she looks at your screen (look.js): the picture first, then what her AI says about it
  localizedHandle('look:snap', async (e, request = {}) => {
    if(e.sender!==overlay?.webContents)return {ok:false,error:'Invalid sender'};
    if(request.automatic && (!config.load().watchScreen || !config.load().lookAsked))return {ok:false,code:'disabled'};
    try {
      const id = randomUUID();
      snaps.set(id, await snapScreen());
      setTimeout(() => snaps.delete(id), 120000);
      return { ok: true, id };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  localizedHandle('look:say', async (_e, request = {}) => {
    if (_e.sender !== overlay?.webContents) return { ok: false, error: 'Invalid sender' };
    if (chats.size) return { ok: false, error: 'Another request is running' };
    const key = Number.isSafeInteger(request.turnId) ? request.turnId : (request.automatic?'auto-look:':'look:') + String(request.id);
    const abort = new AbortController(); chats.set(key, abort);
    try { return await sayAboutSnap(request, abort.signal); }
    finally { chats.delete(key); }
  });
  // how hard the processor works, in %, since the last time she asked (pc.js)
  let cpuBefore = null;
  localizedHandle('pc:cpu', () => {
    const now = os.cpus().map(({ times: t }) => ({ idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }));
    const before = cpuBefore;
    cpuBefore = now;
    if (!before) return null;
    let idle = 0, total = 0;
    now.forEach((c, i) => {
      idle += c.idle - (before[i]?.idle || 0);
      total += c.total - (before[i]?.total || 0);
    });
    return total > 0 ? Math.round(100 * (1 - idle / total)) : null;
  });
  // where her AI runs, for what she tells you before she looks: { local, provider, model }
  localizedHandle('look:where', () => {
    const cfg = config.load();
    const model = pickModel(cfg);
    const provider = cfg.provider === 'ollama' && ollama.isCloud(model) ? 'Ollama' : llm.PROVIDERS[cfg.provider]?.label || cfg.provider;
    return { local: llm.isLocal(cfg.provider, cfg, model), provider, model };
  });
  localizedHandle('chat:memory', () => readMemory().history || []);
  ipcMain.on('chat:remember', (_e, history) => Array.isArray(history) && saveMemory({ history }));
  ipcMain.on('chat:ollama', () => shell.openExternal(OLLAMA_SITE));
  // setting her up with buttons (setup.js): Ollama and a model, or a key, or an address
  const progress = (payload) => overlay?.webContents.send('setup:progress', payload);
  let pulling = null; // AbortController of the model being fetched
  localizedHandle('setup:info', async () => {
    // the free cloud models too, when Ollama is up and you're signed in to it
    const { free } = (await ollama.models().catch(() => null)) ? await refreshCloud() : { free: [] };
    return { models: setup.MODELS, cloud: free, ram: os.totalmem(), keyed: Object.keys(setup.KEY_PAGES) };
  });
  localizedHandle('setup:ollama', () => setup.ollamaState());
  localizedHandle('setup:install', () => setup.installOllama((line) => progress({ kind: 'install', line })));
  localizedHandle('setup:start', async () => {
    const res = await setup.startOllama();
    await refreshModels();
    return res;
  });
  localizedHandle('setup:pull', async (_e, name) => {
    if (!setup.MODELS.some((m) => m.name === name) && !cloud.free.includes(name)) return { ok: false, error: 'unknown model' };
    pulling?.abort();
    const abort = new AbortController();
    pulling = abort;
    try {
      const model = await fetchModel(name, (p) => progress({ kind: 'pull', ...p }), abort.signal);
      return { ok: true, model };
    } catch (err) {
      return { ok: false, error: abort.signal.aborted ? 'stopped' : err.message };
    } finally {
      if (pulling === abort) pulling = null;
    }
  });
  ipcMain.on('setup:cancel', () => pulling?.abort());
  // who answers her chat, with its key or address if it needs one: saved, tried, and undone if it fails
  localizedHandle('setup:use', async (_e, { provider, key, url }) => {
    if (_e.sender !== overlay?.webContents || !llm.PROVIDERS[provider]) return { ok: false, error: 'unknown provider' };
    try {
      if (chats.size) return { ok: false, error: 'Stop the current task before changing provider' };
      const before = config.load();
      const trial = { ...llmConfig(before), provider, ...(url ? { customUrl: String(url).trim() } : {}) };
      if (key) trial.apiKeys = { ...trial.apiKeys, [provider]: String(key).trim() };
      const available = await llm.models(provider, trial);
      if (!available?.length) return { ok: false, error: 'No models available' };
      let model = available.includes(before.chatModel) ? before.chatModel : available[0];
      // A model list is not evidence that a provider can answer. Probe remote chat once at setup.
      if (!['ollama', 'claude'].includes(provider)) {
        const verified = await require('./chat-runner').runChat({ models: [model, ...available], maxAttempts: 2,
          request: (model, delta, signal) => llm.chat(provider, trial, { model, messages: [{ role: 'user', content: ui('ตอบสั้น ๆ ว่าพร้อม') }] }, delta, signal),
        });
        model = verified.model;
      }
      const patch = { provider, chatModel: model };
      if (key) patch.apiKeys = { ...before.apiKeys, [provider]: setup.sealKey(String(key).trim()) };
      if (url) patch.customUrl = String(url).trim();
      updateConfig(patch);
      await refreshModels();
      return { ok: true, model, responseVerified: !['ollama', 'claude'].includes(provider) };
    } catch (err) {
      return { ok: false, code: err.code || null, error: err.message };
    }
  });
  ipcMain.on('setup:keyPage', (_e, provider) => setup.KEY_PAGES[provider] && shell.openExternal(setup.KEY_PAGES[provider]));
  localizedHandle('setup:launch', (_e, integration) => setup.launchThroughOllama(integration));
  // closing an app you asked her to close, once you've clicked to confirm (apps.js)
  const appInfo = (app) => app && { name: app.process, label: app.label };
  localizedHandle('apps:list', async () => (await apps.list().catch(() => [])).map(appInfo));
  localizedHandle('apps:find', async (_e, wanted) => appInfo(await apps.find(wanted).catch(() => null)));
  localizedHandle('apps:close', (_e, { name, force }) => apps.close(name, { force }).catch((err) => ({ error: err.message })));
  // opening things you ask her to (launch.js): an app or a game, your music, a website
  localizedHandle('apps:findLaunch', async (_e, text) => {
    const item = await launch.find(String(text || '')).catch(() => null);
    return item && { ...item, risky: launch.risky(item) }; // a program or a script: behind a button
  });
  localizedHandle('apps:youtube', (_e, query) => launch.youtube(query).catch(() => null));
  localizedHandle('apps:roblox', (_e, query) => launch.roblox(query).catch(() => null));
  // your files (files.js): a search, opening what it found, a screenshot, a search on the web
  localizedHandle('files:search', (_e, query) => files.search(query).catch(() => []));
  localizedHandle('files:open', (_e, { file, reveal }) => files.open(String(file), { reveal: Boolean(reveal) }).then(() => true, () => false));
  localizedHandle('files:screenshot', () => files.screenshot(targetDisplay()).catch(() => null));
  localizedHandle('web:search', (_e, query) => {
    const q = String(query || '').trim().slice(0, 300);
    if (!q) return false;
    return shell.openExternal(`https://www.google.com/search?q=${encodeURIComponent(q)}`).then(() => true, () => false);
  });
  localizedHandle('apps:launch', (_e, item) => launch.launch(item).then(() => ({ ok: true }), (err) => ({ ok: false, error: err.message })));
  localizedHandle('apps:media', (_e, action) => launch.media(action));
  localizedHandle('media:interpret',async(event,request={})=>{
    if(event.sender!==overlay?.webContents||chats.size||!Number.isSafeInteger(request.id)||typeof request.text!=='string'||request.text.length>8000)return{ok:false,error:'Invalid or concurrent media interpretation'};
    const abort=new AbortController();chats.set(request.id,abort);
    try{const cfg=config.load();if(cfg.provider==='claude')return{ok:true,route:'legacy'};
      return{ok:true,...await require('./media-interpreter').interpretMedia({text:request.text,previous:request.previous,lang:resolveLang(cfg.lang),signal:abort.signal,request:async(messages,signal)=>{if(!chatModels?.length)await refreshModels();signal.throwIfAborted();return llm.chat(cfg.provider,llmConfig(cfg),{model:pickModel(cfg),messages,jsonMode:true},()=>{},signal);}})};
    }catch(error){return{ok:false,error:abort.signal.aborted?ui('หยุดงานแล้ว'):error.message};}finally{chats.delete(request.id);}
  });
  localizedHandle('media:run',async(e,request={})=>{
    if(e.sender!==overlay?.webContents||!Number.isSafeInteger(request.id))return{ok:false,text:'Invalid media request'};
    if(chats.size)return{ok:false,text:ui('มีงานอื่นกำลังทำอยู่ รอสักครู่ก่อนเล่นเพลง')};
    const {validateMedia,destination,runSpotify}=require('./media-player');let media;
    if(request.autoOpen===true&&config.load().spotifyAutoPlay===false){
      try{const opened=await require('./launch').site('https://open.spotify.com/');return{ok:opened,text:opened?ui('เปิด Spotify แล้ว ปิดการเล่นอัตโนมัติไว้'):ui('เปิด Spotify ไม่สำเร็จ')};}catch{return{ok:false,text:ui('เปิด Spotify ไม่สำเร็จ')};}
    }
    try{media=validateMedia(request.autoOpen===true?{service:'spotify',action:'play',collection:'current'}:request.media);}catch(error){return{ok:false,text:error.message};}
    const abort=new AbortController();chats.set(request.id,abort);const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(90000)]);
    try{
      let lastProgress='';
      const onProgress=text=>{if(text===lastProgress)return;lastProgress=text;overlay?.webContents.send('chat:delta',{id:request.id,text,kind:'status'});};
      const nativeRequested=media.player==='desktop'||process.platform==='win32'&&config.load().spotifyDesktop!==false&&(media.collection==='current'||media.collection==='track'&&media.query&&!media.url||media.action==='play'&&['liked','playlist'].includes(media.collection))&&media.player!=='web'&&request.autoOpen!==true;
      if(nativeRequested){
        if(media.action==='play'&&['liked','playlist'].includes(media.collection))return await require('./windows-spotify-library').playWindowsSpotifyCollection({collection:media.collection,query:media.query,url:media.url,lang:resolveLang(config.load().lang),signal,onProgress,open:uri=>shell.openExternal(uri)});
        if(media.collection==='track'&&media.action==='play'&&media.query&&!media.url)return await require('./windows-spotify-search').searchWindowsSpotify({query:media.query,artist:media.artist,lang:resolveLang(config.load().lang),signal,onProgress,open:uri=>shell.openExternal(uri)});
        if(media.collection!=='current')return{ok:false,verified:false,text:resolveLang(config.load().lang)==='en'?'This media target is not supported by the Spotify Windows driver.':'ตัวเล่น Spotify Windows ยังไม่รองรับเป้าหมายนี้'};
        return await require('./windows-spotify').runWindowsSpotify({action:media.action,lang:resolveLang(config.load().lang),signal,onProgress,open:()=>shell.openExternal('spotify:')});
      }
      spotifyConnecting=true;
      let browser;
      try{browser=await require('./spotify-session').connectSpotify({broker:chromeBroker,lang:resolveLang(config.load().lang),open:()=>require('./launch').site(destination(media)),signal,alreadyOpened:request.alreadyOpened===true,onProgress});}
      finally{spotifyConnecting=false;}
      const result=await runSpotify({request:media,lang:resolveLang(config.load().lang),browser,signal,onProgress,fallbackTrack:config.load().spotifyLastTrack});
      result.backend='chrome';
      if(result.ok&&result.track&&result.trackUrl){try{const trackURL=new URL(result.trackUrl);trackURL.search='';trackURL.hash='';const last=validateMedia({service:'spotify',action:'play',collection:'track',query:result.track,url:trackURL.href,...(result.artists?.[0]?{artist:result.artists[0]}:{})});config.save({spotifyLastTrack:last});}catch{}}
      if(resolveLang(config.load().lang)==='en'&&result.verified&&media.action==='play')result.text='Spotify playback is advancing '+(result.track?'for “'+result.track+'”. ':'in the current player (track name unavailable). ')+(result.audioVerified?'Chrome reports audio from this tab; speaker output is not verified.':'Audio output could not be verified.');
      return result;
    }catch(error){return{ok:false,verified:false,text:signal.aborted?ui('หยุดคำสั่งแล้ว ยังไม่ยืนยันการเล่นเพลง'):error.message};}
    finally{chats.delete(request.id);}
  });
  localizedHandle('apps:music', (_e, query) => launch.music(query).catch(() => false));
  localizedHandle('apps:site', async (_e, address) => {
    if (_e.sender !== overlay?.webContents) return false;
    try {
      const parsed=launch.siteUrl(String(address));
      if(!parsed)return false;
      const url=parsed.href;
      if(automaticActions)return await launch.site(url);
      const answer = await dialog.showMessageBox(overlay, { type: 'question', message: ui('เปิดเว็บไซต์ในเบราว์เซอร์?'), detail: url,
        buttons: [ui('ยกเลิก'), ui('เปิดเว็บไซต์')], defaultId: 0, cancelId: 0 });
      return answer.response === 1 ? await launch.site(url) : false;
    } catch { return false; }
  });
  // typing to her: the overlay takes the keyboard while the chat is open, and gives it back after
  ipcMain.on('overlay:focus', (_e, on) => {
    if (!overlay) return;
    overlay.setFocusable(Boolean(on));
    if (on) overlay.focus();
    else overlay.blur();
  });
  // her report card's copy button: a picture of that part of the overlay, on the clipboard
  localizedHandle('panel:copy', async (_e, rect) => {
    const image = await overlay.webContents.capturePage(rect);
    if (image.isEmpty()) return false;
    const png = new Blob([image.toPNG()], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  });
  // her guide: where her tray icon is (it lives in the taskbar, off the overlay, hence overlay
  // coordinates past its edge), and the corner by the clock in case Windows hid it behind the ^
  localizedHandle('guide:tray', () => {
    const o = overlay.getBounds();
    const d = targetDisplay().bounds;
    const b = tray?.getBounds();
    const icon = b && b.width > 0 ? { x: b.x - o.x, y: b.y - o.y, w: b.width, h: b.height } : null;
    const corner = { x: d.x + d.width - 150 - o.x, y: d.y + d.height - 44 - o.y, w: 140, h: 40 };
    return { icon, corner };
  });
  // her guide: Claude Code's folder (~/.claude) in Explorer, its settings file selected
  localizedHandle('guide:claudeFolder', () => {
    const file = activeHooks().status().file;
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) return { found: false, dir };
    if (fs.existsSync(file)) shell.showItemInFolder(file);
    else shell.openPath(dir);
    return { found: true, dir, file: fs.existsSync(file), label: fs.existsSync(file) ? path.basename(file) : path.basename(dir) };
  });
  localizedHandle('sounds:list', () => {
    try {
      return fs.readdirSync(userSoundsDir())
        .filter((f) => SOUND_EXT.test(f))
        .map((f) => ({ name: f.replace(SOUND_EXT, '').toLowerCase(), url: `capri://usersounds/${encodeURIComponent(f)}` }));
    } catch {
      return [];
    }
  });
}

// Only in --dev: lets scripts drive the overlay and grab frames of it (no desktop content, just our window).
const testWins = new Map(); // name -> test window

async function debugHandler(route, body) {
  if (!DEV) throw new Error('debug routes need --dev');
  if (route === 'command') {
    sendCommand(body.name, body);
    return { ok: true };
  }
  if (route === 'reload') {
    overlay.webContents.reloadIgnoringCache();
    return { ok: true };
  }
  if (route === 'unhook') {
    // the pointer no longer passed on to her, as when Windows drops the mouse hook
    overlay.setIgnoreMouseEvents(true);
    return { ok: true };
  }
  if (route === 'testwin') {
    // plain windows to sit on, opened without stealing focus, by name (`id`, default "main");
    // each one opened goes in front of the others. { open: false } without an id closes them all.
    const id = body.id ?? 'main';
    if (!body.open && body.id === undefined) {
      for (const win of testWins.values()) win.destroy();
      testWins.clear();
      return { ok: true };
    }
    testWins.get(id)?.destroy();
    testWins.delete(id);
    if (body.open) {
      const b = overlay.getBounds();
      const win = new BrowserWindow({
        x: b.x + (body.x ?? 300), y: b.y + (body.y ?? 380), width: body.w ?? 720, height: body.h ?? 380,
        show: false, alwaysOnTop: true, title: `Capri test window ${id}`, backgroundColor: '#1b1726',
      });
      win.loadURL('data:text/html,<body style="background:%231b1726"></body>');
      win.showInactive();
      testWins.set(id, win);
    }
    return { ok: true };
  }
  if (route === 'movewin' && testWins.has(body.id ?? 'main')) {
    const win = testWins.get(body.id ?? 'main');
    const [x, y] = win.getPosition();
    win.setPosition(x + (body.dx || 0), y + (body.dy || 0));
    return { ok: true };
  }
  if (route === 'mouse') {
    // the pointer moving over the overlay (css px), and clicking if asked, without touching the real one
    const at = { x: Math.round(body.x), y: Math.round(body.y) };
    overlay.webContents.sendInputEvent({ type: 'mouseMove', ...at });
    if (body.click) {
      overlay.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...at });
      overlay.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...at });
    }
    return { ok: true };
  }
  if (route === 'menu') {
    // her menu as labels, and a click on one of them if asked ({ click: 'beam:cloud · ...' })
    const items = (menu) => menu.items.filter((i) => i.label).map((i) => (i.submenu ? { [i.label]: items(i.submenu) } : i.label));
    const find = (menu) => menu.items.reduce((hit, i) => hit || (i.label === body.click ? i : i.submenu && find(i.submenu)), null);
    if (body.click) find(trayMenu)?.click();
    return { ok: true, value: items(trayMenu) };
  }
  if (route === 'eval') {
    // a look inside the overlay (app.js puts what's there on window.dev in --dev)
    return { ok: true, value: await overlay.webContents.executeJavaScript(String(body.js || 'null')) };
  }
  if (route === 'drag') {
    // a drag over the overlay with a stand-in pointer, the real one untouched: the button goes down
    // at the first point, follows the others (each `ms` after the one before), and comes up at the last
    const points = Array.isArray(body.points) ? body.points : [];
    if (!points.length) throw new Error('drag needs points');
    const at = (p) => ({ x: Math.round(p.x), y: Math.round(p.y) });
    overlay.webContents.sendInputEvent({ type: 'mouseMove', ...at(points[0]) });
    overlay.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...at(points[0]) });
    for (const p of points.slice(1)) {
      await new Promise((r) => setTimeout(r, p.ms ?? 16));
      overlay.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...at(p) });
    }
    if (body.up !== false) overlay.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...at(points.at(-1)) });
    return { ok: true };
  }
  if (route === 'type') {
    // typing into the overlay (her chat), and Enter if asked
    if (body.text) await overlay.webContents.insertText(body.text);
    if (body.enter) {
      overlay.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      overlay.webContents.sendInputEvent({ type: 'char', keyCode: 'Return' });
      overlay.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    }
    return { ok: true };
  }
  if (route === 'capture') {
    const image = await overlay.webContents.capturePage();
    // installed, the app's own folder is read-only: its data folder instead
    const dir = path.join(app.isPackaged ? app.getPath('userData') : ROOT, 'captures');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${(body.name || 'frame').replace(/[^\w-]/g, '')}.png`);
    fs.writeFileSync(file, image.toPNG());
    return { ok: true, file };
  }
  throw new Error('unknown debug route');
}

// How her window is drawn, set before Electron starts (her menu › Display). On some PCs her see-through
// window shows up black (NVIDIA with FXAA, MFAA or HDR on, for one): drawing it through OpenGL, or
// without the graphics card, often fixes it.
function applyRender() {
  const { render } = config.load();
  if (render === 'gl') app.commandLine.appendSwitch('use-angle', 'gl');
  if (render === 'software') {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('enable-unsafe-swiftshader'); // her drawing still needs WebGL, done on the CPU
  }
  // --dev: what Chromium ended up drawing with
  if (DEV) app.whenReady().then(() => setTimeout(() => console.log('[capri] display:', render, JSON.stringify(app.getGPUFeatureStatus())), 4000));
}

function main() {
  applyRender();
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => sendCommand('status'));
  if (process.platform === 'win32') app.setAppUserModelId('capri.desktop');

  app.whenReady().then(() => {
    if (!['codex', 'claude'].includes(config.load().assistant)) config.save({ assistant: activeAssistant().id });
    serveProtocol();
    registerIpc();
    // Listen at startup so a remembered extension can reconnect without opening the pairing menu.
    chromeBroker.start().catch(()=>console.error('[caprii] Chrome pairing listener could not start; open Chrome pairing from the menu.'));
    createOverlay();
    createTray();
    windowWatch = startWindowWatch({
      overlay,
      onUpdate: (data) => {
        // a click on the taskbar brings it up over her: sitting on it, her legs would vanish behind it
        if (data.taskbar && !lastWindows?.taskbar && config.load().rest === 'taskbar') raiseOverlay();
        lastWindows = data;
        overlay?.webContents.send('windows:update', data);
      },
    });
    createBridge({
      port: PORT,
      // her own Claude Code chat's hooks would cover its answer with theirs
      onEvent: (evt) => !llm.isChatSession(evt.session_id) && overlay?.webContents.send('claude:event', evt),
      onDebug: DEV ? debugHandler : null,
    });
    globalShortcut.register('Control+Alt+M',()=>sendCommand('pickup'));
    globalShortcut.register('Control+Alt+C', () => toggleVisible());
    emergencyStopReady = globalShortcut.register('Control+Alt+Escape', () => { for (const controller of chats.values()) controller.abort(); sendCommand('cancelDrag');overlayInput.hold(false); });
    llm.restoreClaude(readMemory().claude);
    refreshModels(); // for her menu's model list
    setTimeout(() => launch.launchables().catch(() => {}), 20000); // what she can open, before you ask
    // a screen plugged in, unplugged, or rearranged: her window fitted again, and she learns of it
    const screensChanged = () => {
      fitOverlay();
      windowWatch?.refresh();
      rebuildTray();
      sendCommand('screens');
    };
    screen.on('display-metrics-changed', screensChanged);
    screen.on('display-added', screensChanged);
    screen.on('display-removed', screensChanged);
    // after sleep or a locked screen, once Windows has settled
    powerMonitor.on('resume', () => setTimeout(rearmOverlay, 2000));
    powerMonitor.on('unlock-screen', () => setTimeout(rearmOverlay, 1000));
  });

  app.on('will-quit', () => {
    for (const controller of chats.values()) controller.abort();
    imageAttachments.clear();
    void chromeBroker.close();
    void testLab.close();
    globalShortcut.unregisterAll();
    windowWatch?.stop();
  });
  app.on('window-all-closed', (e) => e.preventDefault());
}

main();
