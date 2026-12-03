'use strict';
// Is this process still part of the user's login session? A detached job runner started before the user logged out
// keeps running afterwards, and so do the runners it hands over to, but macOS cuts that process tree off from the
// directory service and the keychain: getpwuid fails ("No user exists for uid 502" from ssh) and Claude Code, unable
// to read its login from the keychain, answers every turn with "Not logged in" on every account, though the accounts
// are fine (`claude auth status` from the Relay app, in the new session, says logged in). Such a runner must not
// judge accounts, nor start children (they inherit the dead session): it gives the job back to the Relay app.
const fs = require('fs');
const os = require('os');
const path = require('path');

function gone() {
  // tests: '1' = a runner that outlived its session; an absolute path = gone once that file exists
  const t = process.env.RELAY_TEST_SESSION_GONE;
  if (t) return t === '1' || (path.isAbsolute(t) && fs.existsSync(t));
  if (process.platform === 'win32') return false;
  try { os.userInfo(); return false; } catch { return true; }
}

const GONE_TEXT = 'This job\'s runner outlived the login session it was started in (the user logged out since): it can no longer read the keychain, so every account looks signed out to it. No account was marked.';

module.exports = { gone, GONE_TEXT };
