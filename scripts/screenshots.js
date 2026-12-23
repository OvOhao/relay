'use strict';
// The README screenshots, taken from the real panel with the demo accounts (nothing of yours is read or shown):
//   npx electron scripts/screenshots.js
// Writes docs/screenshots/{tasks,overview,accounts,settings,overview-dark}.png at 2x. It runs in a temporary folder
// with its own home, a random port and no tray icon, so a running Relay is left alone; the folder is removed at the end.
process.env.TZ = 'UTC'; // the pictures do not show where they were taken
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, nativeTheme } = require('electron');

const OUT = path.join(__dirname, '..', 'docs', 'screenshots');
const W = 400;
const fake = path.join(__dirname, '..', 'test', 'fake-claude.js');
const root = require('../src/demo').seedDemo({
  claudeCmd: process.platform === 'win32' ? ['node', fake] : ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', process.execPath, fake],
  signedOut: false,
});
app.setPath('userData', path.join(root, 'electron'));
app.dock?.hide();

// The pictures show the seeded state: usage is not read again, the parked job gets no runner and no queue timer is
// left behind (the server calls these through their modules).
const scheduler = require('../src/core/scheduler');
const kick = scheduler.kick;
scheduler.kick = (opts = {}) => (opts.leaving ? false : kick(opts));
require('../src/core/jobs').reviveParked = () => 0;
require('../src/core/usage').stale = () => [];

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  try {
    await require('../src/core/connect').install(); // connected, as after setup: the panel shows the day-to-day view
    const server = await require('../src/server').createServer();
    const win = new BrowserWindow({
      width: W * 2, height: 1280, show: false, frame: false, useContentSize: true, enableLargerThanScreen: true,
      webPreferences: { offscreen: true, zoomFactor: 2, sandbox: true },
    });
    const js = (code) => win.webContents.executeJavaScript(code);
    const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)})?.click()`);
    // to: the last element in the picture; the window is made as tall as needed, so no card is cut in half.
    // from: the element at the top of the picture (the panel scrolls to it); left out, the picture starts at the top.
    const shot = async (name, to, { from = null } = {}) => {
      const find = `const last = document.querySelector(${JSON.stringify(to)}); const box = last.closest('.scroll');
        const first = ${JSON.stringify(from)} && box.querySelector(${JSON.stringify(from)});
        const top = first ? first.getBoundingClientRect().top - 12 : box.getBoundingClientRect().top - box.scrollTop;`;
      const height = await js(`(() => { ${find}
        return Math.ceil(box.getBoundingClientRect().top + last.getBoundingClientRect().bottom - top + 12); })()`);
      win.setContentSize(W * 2, height * 2);
      await pause(700);
      await js(`(() => { ${find} box.scrollTop += top - box.getBoundingClientRect().top; })()`);
      await pause(900);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(OUT, `${name}.png`), img.toPNG());
      console.log(`wrote docs/screenshots/${name}.png (${img.getSize().width}x${img.getSize().height})`);
    };

    fs.mkdirSync(OUT, { recursive: true });
    nativeTheme.themeSource = 'light';
    win.webContents.debugger.attach('1.3');
    await win.loadURL(server.url);
    await win.webContents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
    await win.webContents.debugger.sendCommand('Emulation.setLocaleOverride', { locale: 'en-US' });
    await win.loadURL(server.url);
    await pause(1500);
    await shot('tasks', '.task-project .thread-card:nth-of-type(4)');
    await shot('overview', '[data-key="recent"]', { from: '[data-key="window"]' });
    await click('[data-act="tab"][data-tab="accounts"]');
    await shot('accounts', '[data-act="add"].add-row');
    await click('[data-act="tab"][data-tab="overview"]');
    await click('[data-act="settings"]');
    await shot('settings', '[aria-labelledby="g-perm"]');
    await click('[data-act="back"]');
    nativeTheme.themeSource = 'dark';
    await shot('overview-dark', '[data-key="recent"]', { from: '[data-key="window"]' });
    server.close();
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
  app.quit();
});
