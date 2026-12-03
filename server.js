'use strict';
/**
 * TWF War Callouts — shared backend (Node 18+, zero npm dependencies).
 *
 *   node server.js            (reads env vars; see .env.example)
 *
 * Endpoints (all /api/* need header X-TWF-Passcode: <FACTION_PASSCODE>):
 *   GET  /health
 *   GET  /api/state            (includes chain {current,max,timeout,cooldown,updatedAt} + outsideHitGuard)
 *   GET  /api/summary          leader table + recent hit steals
 *   POST /api/help             Cry for Help { targetId?, callId?, requesterId, requesterName, text, source }
 *   POST /api/help/:id/clear
 *   POST /api/steal            { callId?, targetId, thiefId, thiefName } (Start fight on someone else's call)
 *   POST /api/chat-event          { text, callerId, callerName, ts, messageId?, watcherId, clientMatch? }
 *   POST /api/claim               { targetId, targetName?, callerId, callerName, text? }  -> 409 if already called
 *   POST /api/watcher-heartbeat   { watcherId, name, id, chatLive, watcher }  (watcher:false = drop now)
 *   POST /api/watcher/off         { watcherId, passcode? }  (sendBeacon-friendly release; count drops immediately)
 *   GET  /api/watchers            -> { watchers: N, watcherNames: [{ name, id, chatLive }] }
 *   GET  /api/calllog?before=&limit=  -> full war Call Log, newest first (events only, no chat text)
 *   POST /api/calllog/clear       { actorId, actorName }  (Leader / Co-leader / Matchmaker or admin passcode)
 *   PUT  /api/settings/hit-call-cooldown { actorId, actorName, seconds }  (Matchmaker / Leader / Co-leader / Megastar / TWF Champion)
 *   PUT  /api/settings/stat-ratio        { actorId, actorName, ratio }    (same ranks; battle stat range check, default 2x)
 *   War Mode is AUTOMATIC (v1.3.1): /api/state.warMode = { active, reason, enemyId, enemyName, start, end } from the live war.
 *   POST /api/claim  -> 422 { error:'call_out_too_early', message:'Call out too early' } when > 10 min of hospital is left
 *   POST /api/calls/:id/action    { action: done|clear, actorId, actorName }
 *   PUT  /api/settings            (X-TWF-Admin: <TWF_ADMIN_PASSCODE / ADMIN_PASSCODE> required; wrong ones rate limited)
 *   POST /api/test-mode/refresh   (admin) reload Test Mode last-war-opponent roster
 *   GET  /api/admin/check         { admin } - is the X-TWF-Admin passcode valid? (Test Mode is admin-only)
 *   GET  /twf-war-callouts.user.js  userscript with this server's URL + passcode baked in
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const TWFMatcher = require('./matcher.js');
const TWFTorn = require('./tornShared.js');
const { TWFCallCore, CallStore } = require('./callStore.js');
const { TornClient } = require('./tornClient.js');

const VERSION = '1.7.1';
/** /api/claim sources kept as-is in the Call Log (anything else is 'claim'). */
const CLAIM_SOURCES = ['input', 'profile_phone', 'chat_phone'];
const CALL_LOG_CLEAR_ROLES = ['Leader', 'Co-leader', 'Matchmaker'];

const SAMPLE_TEST_ROSTER = [
  { id: '1000001', name: 'b3yondel3ment', state: 'Okay', until: 0 },
  { id: '1000002', name: 'TheGanjFather', state: 'Okay', until: 0 },
  { id: '1000003', name: 'Johnny', state: 'Okay', until: 0 },
  { id: '1000004', name: 'JohnnyBravo', state: 'Okay', until: 0 },
  { id: '1000005', name: 'Dr_Doom', state: 'Hospital', until: 0 },
  { id: '1000006', name: 'xX_Sn1per_Xx', state: 'Okay', until: 0 }
];

function defaultSettings() {
  return {
    triggerPhrases: TWFMatcher.DEFAULT_TRIGGERS.slice(),
    suffixTriggers: TWFMatcher.DEFAULT_SUFFIX_TRIGGERS.slice(),
    clearPhrases: TWFMatcher.DEFAULT_CLEARS.slice(),
    bailoutPhrases: TWFMatcher.DEFAULT_BAILOUTS.slice(),
    helpPhrases: TWFMatcher.DEFAULT_HELPS.slice(),
    deleteRoles: TWFCallCore.DEFAULT_DELETE_ROLES.slice(),
    overlayText: 'CALLED ALREADY \u2014 DO NOT HIT',
    yourCallText: 'YOUR CALL',
    stopBannerPrefix: 'STOP: HIT CALLED BY',
    alreadyCalledText: 'HIT ALREADY CALLED',
    onPopText: 'ON POP',
    fallbackMinutes: 6,
    helpTimeoutMinutes: 3,
    cancelWindowMinutes: 5,
    fuzzyThreshold: TWFMatcher.DEFAULT_THRESHOLD,
    ambiguityMargin: TWFMatcher.DEFAULT_MARGIN,
    pollIntervalSec: 10,
    outsideHitMode: TWFTorn.DEFAULT_OUTSIDE_HIT.outsideHitMode,
    milestoneLeadHits: TWFTorn.DEFAULT_OUTSIDE_HIT.milestoneLeadHits,
    milestoneMin: TWFTorn.DEFAULT_OUTSIDE_HIT.milestoneMin,
    insideHitText: TWFTorn.DEFAULT_INSIDE_HIT_TEXT,
    testMode: false,
    hitCallCooldownSec: TWFCallCore.HIT_CALL_COOLDOWN_DEFAULT_SEC, // v1.3.0: call-off debounce window (NOT a calling cooldown)
    statRatioMax: TWFCallCore.STAT_RATIO_DEFAULT, // v1.3.0: block a call when target stats > N x caller stats
    attackFeedSteals: true, // v1.3.1: tie hit steals to members from the faction attacks feed (needs faction API access)
    autoManualMode: true, // v1.2.3: automatic Manual Mode (TWFCallCore.MANUAL_MODE: <= 1 watcher / no watcher data 60 s+) blocks chat calls
    sampleTestRoster: SAMPLE_TEST_ROSTER.map((p) => p.name)
  };
}

const SETTINGS_SCHEMA = {
  triggerPhrases: 'list', suffixTriggers: 'list', clearPhrases: 'list', bailoutPhrases: 'list', helpPhrases: 'list', deleteRoles: 'list', sampleTestRoster: 'list',
  overlayText: 'text', yourCallText: 'text', stopBannerPrefix: 'text', alreadyCalledText: 'text', onPopText: 'text',
  fallbackMinutes: [1, 60], helpTimeoutMinutes: [1, 30], cancelWindowMinutes: [0, 60], fuzzyThreshold: [0.3, 0.99], ambiguityMargin: [0, 0.3], pollIntervalSec: [3, 120],
  outsideHitMode: { oneOf: TWFTorn.OUTSIDE_HIT_MODES }, milestoneLeadHits: [1, 100], milestoneMin: [1, 100000], insideHitText: 'text',
  testMode: 'bool', autoManualMode: 'bool', hitCallCooldownSec: [0, 10], statRatioMax: [1, 50], attackFeedSteals: 'bool'
};

function sanitizeSettings(input, base) {
  const out = Object.assign({}, base);
  const errors = [];
  for (const k of Object.keys(input || {})) {
    const rule = SETTINGS_SCHEMA[k];
    const v = input[k];
    if (!rule) continue;
    if (rule === 'list') {
      const arr = Array.isArray(v) ? v : String(v || '').split(/[\n,]/);
      const clean = arr.map((x) => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 200);
      if (!clean.length) errors.push(k + ' cannot be empty'); else out[k] = clean;
    } else if (rule === 'text') {
      const t = String(v == null ? '' : v).trim().slice(0, 80);
      if (!t) errors.push(k + ' cannot be empty'); else out[k] = t;
    } else if (rule.oneOf) {
      if (rule.oneOf.indexOf(v) < 0) errors.push(k + ' must be one of ' + rule.oneOf.join(', ')); else out[k] = v;
    } else if (rule === 'bool') {
      out[k] = v === true || v === 'true' || v === 1 || v === '1';
    } else {
      const n = Number(v);
      if (!Number.isFinite(n) || n < rule[0] || n > rule[1]) errors.push(k + ' must be between ' + rule[0] + ' and ' + rule[1]);
      else out[k] = n;
    }
  }
  return { settings: out, errors };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  if (x.length !== y.length) { crypto.timingSafeEqual(x, x); return false; }
  return crypto.timingSafeEqual(x, y);
}

function createApp(options) {
  const o = Object.assign({
    port: Number(process.env.PORT) || 8787,
    host: process.env.HOST || '0.0.0.0',
    apiKey: process.env.TORN_API_KEY || '',
    factionId: process.env.TORN_FACTION_ID || '',
    testEnemyFactionId: process.env.TEST_ENEMY_FACTION_ID || '',
    passcode: process.env.FACTION_PASSCODE || '',
    adminPasscode: process.env.TWF_ADMIN_PASSCODE || process.env.ADMIN_PASSCODE || 'boganmania', // v1.6.1: default; env var overrides. Compared by SHA-256.
    publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
    discordHelpWebhook: process.env.DISCORD_HELP_WEBHOOK || '',  // optional; manual Cry for Help BUTTON only
    tornStatsKey: process.env.TORNSTATS_API_KEY || '',             // optional; caches faction spy totals on help cards
    webhookFetch: null,
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    // flat repo (script next to server.js) or the bundle layout (server/ + script one level up)
    userscriptPath: process.env.USERSCRIPT_PATH || [path.join(__dirname, 'twf-war-callouts.user.js'), path.join(__dirname, '..', 'twf-war-callouts.user.js')].find((f) => { try { return fs.existsSync(f); } catch (e) { return false; } }) || path.join(__dirname, '..', 'twf-war-callouts.user.js'),
    testMode: process.env.TEST_MODE === '1' || process.env.TEST_MODE === 'true',
    warPollSec: Number(process.env.WAR_POLL_SEC) || 30, // v1.3.1: War Mode flips within ~30 s (plus a precise start/end timer)
    rosterPollSec: Number(process.env.ROSTER_POLL_SEC) || 12,
    idleRosterPollSec: 60,
    tickMs: 2000,
    autoStartLoops: true,
    fetch: undefined,
    tornBaseUrl: undefined,
    now: () => Date.now(),
    log: (...a) => console.log(new Date().toISOString(), ...a)
  }, options || {});

  if (!o.passcode) o.log('[warn] FACTION_PASSCODE is empty — anyone who knows the URL can read/post calls. Set one!');

  const store = new CallStore(path.join(o.dataDir, 'state.json'), { sync: !!o.syncSave });
  const settingsFile = path.join(o.dataDir, 'settings.json');
  let settings = defaultSettings();
  try { if (fs.existsSync(settingsFile)) settings = sanitizeSettings(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), settings).settings; } catch (e) { o.log('[warn] settings.json unreadable, using defaults'); }
  if (o.autoManualMode === false) settings.autoManualMode = false; // tests / single-watcher setups
  if (o.testMode) settings.testMode = true;
  settings.settingsVersion = settings.settingsVersion || 1;

  function saveSettings() {
    fs.mkdirSync(o.dataDir, { recursive: true });
    const tmp = settingsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, settingsFile);
  }

  const torn = new TornClient({ apiKey: o.apiKey, factionId: o.factionId, fetch: o.fetch, baseUrl: o.tornBaseUrl });
  const runtime = {
    startedAt: o.now(), keyOk: false, keyError: '', war: null, roster: [], rosterAt: 0, rosterSource: 'none',
    rosterFactionId: '', rosterFactionName: '', testRoster: null, lastError: '', rosterDiag: '', loops: [],
    memberRoles: {}, rolesAt: 0, chain: null, chainError: '',
    attacksAt: 0, attacksError: '', attacksRetryAt: 0, seenAttacks: new Set()
  };

  /**
   * v1.3.1 stolen hits from the Torn API (root fix): read TWF's outgoing attack feed and register a steal whenever a
   * TWF member other than the caller attacked a target that had an open call at that moment - even when the attacker
   * does not run the userscript (the script's Start-fight report is only a fast path; both dedupe per call + attacker).
   * Needs a key with faction API access; without it this quietly backs off (10 min) and reports attacksError.
   */
  async function refreshAttacks() {
    if (!o.apiKey || !settings.attackFeedSteals || settings.testMode) return 0;
    const now = o.now();
    if (runtime.attacksRetryAt && now < runtime.attacksRetryAt) return 0;
    let list;
    try { list = await torn.factionAttacks(Math.floor((now - 20 * 60000) / 1000)); runtime.attacksAt = now; runtime.attacksError = ''; runtime.attacksRetryAt = 0; }
    catch (e) { runtime.attacksError = e.message; runtime.attacksRetryAt = now + 10 * 60000; o.log('[torn] attack feed unavailable (steals only from Start fight):', e.message); return 0; }
    const ownFid = String(torn.factionId || '');
    const calls = store.state.calls.concat(store.state.log || []);
    let n = 0;
    for (const a of list.slice().reverse()) {
      if (runtime.seenAttacks.has(a.id)) continue;
      runtime.seenAttacks.add(a.id);
      const member = (ownFid && a.attackerFactionId === ownFid) || runtime.memberRoles[a.attackerId] !== undefined;
      if (!member) continue;
      const t = a.started * 1000;
      const call = calls.find((c) => String(c.targetId) === a.defenderId && (c.createdAt || 0) <= t + 2000 && (!c.closedAt || c.closedAt >= t - 2000));
      if (!call) continue;
      const r = TWFCallCore.recordSteal(store.state, { callId: call.id, targetId: a.defenderId, targetName: a.defenderName, thiefId: a.attackerId, thiefName: a.attackerName, ts: t, source: 'attack_feed', attackId: a.id, result: a.result }, now);
      if (r.result === 'recorded' || r.result === 'duplicate') n += 1;
      if (r.result === 'recorded') o.log('[steal] ' + a.attackerName + ' hit ' + call.targetName + ' (called by ' + call.callerName + ') - attack feed');
    }
    if (runtime.seenAttacks.size > 5000) runtime.seenAttacks = new Set(Array.from(runtime.seenAttacks).slice(-1000));
    if (n) store.save();
    return n;
  }

  /** TWF's live chain via the server key (/v2/faction/chain, v1 fallback). Drives the outside-hit guard. */
  async function refreshChain() {
    if (!o.apiKey) return runtime.chain;
    try { runtime.chain = await torn.chain(); runtime.chain.updatedAt = o.now(); runtime.chainError = ''; } catch (e) { runtime.chainError = e.message; o.log('[torn] chain refresh failed:', e.message); }
    return runtime.chain;
  }

  /** TWF's own members -> { id: position } (real Torn positions via the server key; never invented). */
  async function refreshRoles() {
    if (!o.apiKey) return runtime.memberRoles;
    try {
      const list = await torn.ownMembers();
      const map = {};
      for (const m of list) if (m.id) map[String(m.id)] = m.position || '';
      runtime.memberRoles = map; runtime.rolesAt = o.now();
    } catch (e) { o.log('[torn] own faction roles refresh failed:', e.message); }
    return runtime.memberRoles;
  }
  function cooldownEditorIds() {
    return Object.keys(runtime.memberRoles).filter((id) => TWFCallCore.roleAllowed(runtime.memberRoles[id], TWFCallCore.COOLDOWN_EDIT_ROLES));
  }
  function authorizedDeleterIds() {
    return Object.keys(runtime.memberRoles).filter((id) => TWFCallCore.roleAllowed(runtime.memberRoles[id], settings.deleteRoles));
  }

  function sampleRoster() {
    return (settings.sampleTestRoster || []).map((name, i) => {
      const fromDefault = SAMPLE_TEST_ROSTER.find((p) => p.name === name);
      return fromDefault ? Object.assign({}, fromDefault) : { id: String(1000100 + i), name, state: 'Okay', until: 0 };
    });
  }

  /** Same roster path as normal mode (Test Mode does not use a separate loader). */
  async function loadTestRoster() { return refreshRoster(); }

  function setRoster(list, source, fid, fname, meta) {
    runtime.roster = list; runtime.rosterAt = o.now(); runtime.rosterSource = source;
    runtime.rosterFactionId = String(fid || ''); runtime.rosterFactionName = fname || '';
    const m = meta || {};
    runtime.rosterStart = Number(m.start) || 0; runtime.rosterEnd = Number(m.end) || 0;
    const closed = TWFCallCore.applyRoster(store.state, list, o.now(), settings);
    if (closed.length) { o.log('[calls] auto-cleared', closed.map((c) => c.targetName + ':' + c.clearReason).join(', ')); store.save(); }
  }

  function currentRoster() {
    if (runtime.roster.length) return runtime.roster;
    // Sample is last-resort only: Test Mode and no API key (and nothing already ingested).
    if (settings.testMode && !o.apiKey) return sampleRoster();
    return [];
  }

  async function verifyKey() {
    if (!o.apiKey) { runtime.keyError = 'TORN_API_KEY not set (roster + hospital auto-clear disabled; timer fallback still works)'; return; }
    try { const info = await torn.keyInfo(); runtime.keyOk = true; runtime.keyError = ''; o.log('[torn] key ok, access', info.accessType, 'faction', info.factionId); }
    catch (e) { runtime.keyOk = false; runtime.keyError = e.message; o.log('[torn] key check failed:', e.message); }
  }

  async function refreshWar() {
    if (!o.apiKey) return;
    try {
      if (o.testEnemyFactionId && !settings.testMode) runtime.war = { type: 'override', enemyId: String(o.testEnemyFactionId), enemyName: '' };
      else runtime.war = await torn.activeWar();
      scheduleWarEdges();
      // Call Log covers one whole war: a NEW war archives the old log and starts fresh (kept on disk with the state).
      const wk = runtime.war && runtime.war.enemyId ? String(runtime.war.warId || runtime.war.id || '') + ':' + String(runtime.war.enemyId) : '';
      if (wk && wk !== (store.state.callLogWar || '')) {
        if (store.state.callLogWar) { TWFCallCore.resetCallLog(store.state, wk, o.now(), 'new_war'); o.log('[calllog] new war ' + wk + ': previous log archived'); }
        else store.state.callLogWar = wk;
        store.save();
      }
    } catch (e) { runtime.lastError = e.message; }
  }

  /** v1.3.1 automatic War Mode: active from the war START time until its END (Test Mode overrides with its test opponent). */
  function warMode(now) {
    const tr = runtime.testRoster || {};
    return TWFTorn.warModeStatus(runtime.war, now == null ? o.now() : now, { testMode: !!settings.testMode, testName: tr.factionName || '', testId: tr.factionId || '' });
  }
  /** Precise timers to the known start / end timestamps, so War Mode flips on time (not on the next poll). */
  function scheduleWarEdges() {
    for (const t of runtime.warTimers || []) clearTimeout(t);
    runtime.warTimers = [];
    if (!o.autoStartLoops || !runtime.war) return;
    const now = o.now();
    const wm = warMode(now);
    for (const at of [wm.callsOpenAt, Number(runtime.war.start) * 1000, Number(runtime.war.end) * 1000]) {
      if (at > now && at - now < 7 * 86400000) runtime.warTimers.push(setTimeout(async () => { try { await refreshWar(); await refreshRoster(); } catch (e) { /* next poll */ } }, at - now + 500));
    }
  }

  async function refreshRoster() {
    // v1.7.1: one path for normal and Test Mode — upcoming/paired first, else last finished war.
    // Do not wait for the 15-minute callsOpen window. Sample only when Test Mode is on and there is no API key.
    if (!o.apiKey) {
      if (settings.testMode) {
        runtime.testRoster = { source: 'sample', factionId: '', factionName: 'Sample test roster', memberCount: sampleRoster().length, loadedAt: o.now() };
        runtime.rosterDiag = 'Test Mode: add your API key in the API Keys tab (or set TORN_API_KEY on the server)';
      }
      return runtime.testRoster || null;
    }
    try {
      const nowSec = Math.floor(o.now() / 1000);
      let opp;
      if (o.testEnemyFactionId) {
        opp = { enemyId: String(o.testEnemyFactionId), enemyName: '', type: 'override', source: 'override', trace: ['override → ' + o.testEnemyFactionId] };
      } else if (runtime.war && runtime.war.enemyId) {
        opp = Object.assign({ source: (runtime.war.start > nowSec) ? 'upcoming' : 'paired', trace: ['/faction/wars → ' + (runtime.war.enemyName || runtime.war.enemyId)] }, runtime.war);
      } else {
        opp = await torn.resolveEnemy(nowSec);
      }
      let list;
      try {
        list = await torn.factionMembers(opp.enemyId);
      } catch (e) {
        const step = 'members → ' + e.message;
        const steps = (opp.trace || []).concat([step]);
        runtime.rosterDiag = TWFTorn.formatRosterTrace(steps, { testMode: !!settings.testMode });
        runtime.lastError = e.message;
        throw e;
      }
      const name = opp.enemyName || await torn.factionBasic(opp.enemyId) || ('Faction ' + opp.enemyId);
      const src = opp.source === 'override' ? 'last_war' : (opp.source || 'last_war');
      const steps = (opp.trace || []).concat(['members → ' + list.length]);
      runtime.rosterDiag = TWFTorn.formatRosterTrace(steps, { testMode: !!settings.testMode });
      runtime.lastError = '';
      setRoster(list, src, opp.enemyId, name, opp);
      runtime.testRoster = { source: src, warType: opp.type, warId: opp.warId || 0, factionId: opp.enemyId, factionName: name, memberCount: list.length, start: opp.start || 0, end: opp.end || 0, loadedAt: o.now(), trace: steps };
      return runtime.testRoster;
    } catch (e) {
      runtime.lastError = e.message;
      if (!runtime.rosterDiag) runtime.rosterDiag = TWFTorn.formatRosterTrace(e.trace || [e.message], { testMode: !!settings.testMode });
      o.log('[torn] roster refresh failed:', e.message);
      return null;
    }
  }

  function tick() {
    const closed = TWFCallCore.expireCalls(store.state, o.now(), settings);
    if (closed.length) { o.log('[calls] expired', closed.map((c) => c.targetName).join(', ')); store.save(); }
  }

  function startLoops() {
    const rosterLoop = async () => {
      await refreshRoster();
      await refreshChain();
      if (warMode().callsOpen && runtime.war) { try { await refreshAttacks(); } catch (e) { /* next loop */ } }
      const active = (runtime.war && runtime.war.enemyId) || settings.testMode;
      runtime.loops.push(setTimeout(rosterLoop, (active ? o.rosterPollSec : o.idleRosterPollSec) * 1000));
      if (runtime.loops.length > 20) runtime.loops.splice(0, runtime.loops.length - 5);
    };
    (async () => { await verifyKey(); await refreshRoles(); await refreshWar(); rosterLoop(); })();
    runtime.intervals = [setInterval(refreshWar, o.warPollSec * 1000), setInterval(tick, o.tickMs), setInterval(refreshRoles, 5 * 60000)];
  }

  /**
   * Optional Discord ping for a Cry for Help. ONLY for a manual button press (source 'button'),
   * NEVER for help read out of faction chat. Best effort, non-blocking.
   */
  function notifyHelpWebhook(help, source) {
    if (!o.discordHelpWebhook || source !== 'button' || !help) return false;
    const f = o.webhookFetch || (typeof fetch === 'function' ? fetch : null);
    if (!f) return false;
    const content = '\uD83C\uDD98 **TWF Cry for Help:** ' + (help.requesterName || 'A member') + ' needs help on **' + help.targetName + ' [' + help.targetId + ']** \u2014 https://www.torn.com/loader.php?sid=attack&user2ID=' + help.targetId;
    Promise.resolve().then(() => f(o.discordHelpWebhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) })).catch((e) => o.log('[warn] help webhook failed: ' + e.message));
    return true;
  }

  /** Optional: attach the faction's TornStats spy total to a help card (real spy data only). */
  async function attachSpyStats(help) {
    if (!o.tornStatsKey || !help || help.targetBattleStats) return;
    try {
      const r = await o.fetch('https://www.tornstats.com/api/v2/' + encodeURIComponent(o.tornStatsKey) + '/spy/user/' + encodeURIComponent(help.targetId));
      const j = JSON.parse(await r.text());
      const spy = j && j.spy;
      const total = spy && spy.status !== false ? (Number(spy.total) || ['strength', 'defense', 'speed', 'dexterity'].reduce((a, k) => a + (Number(spy[k]) || 0), 0)) : 0;
      const info = TWFCallCore.statInfoFrom({ total, source: 'Spy', at: Number(spy && spy.timestamp) * 1000 || 0 });
      if (info) { help.targetBattleStats = info; store.save(); }
    } catch (e) { /* optional */ }
  }

  /** Live Torn status for the hospital cap (15 s cache); falls back to the polled roster when the API can't answer. */
  const statusCache = new Map();
  async function liveTargetStatus(targetId) {
    const hit = statusCache.get(targetId);
    if (hit && o.now() - hit.at < 15000) return hit.st;
    let st = null;
    if (o.apiKey && !settings.testMode) { try { st = await torn.userStatus(targetId); } catch (e) { st = null; } }
    if (!st) { const r = currentRoster().find((x) => String(x.id) === String(targetId)); st = r ? { state: r.state, until: Number(r.until) || 0, source: 'roster' } : null; }
    if (st) statusCache.set(targetId, { at: o.now(), st });
    if (statusCache.size > 500) statusCache.clear();
    return st;
  }
  function modeFields(now) { const cm = TWFCallCore.callMode(store.state, now, settings); return { mode: cm.mode, modeReason: cm.reason, lastWatcherDataAt: cm.lastWatcherDataAt, callMode: cm }; }
  function watcherNames(now) { return TWFCallCore.watcherList(store.state, now, settings).map((w) => ({ name: w.name, id: w.id, chatLive: w.chatLive })); }

  function stateView() {
    const now = o.now();
    const snap = TWFCallCore.snapshot(store.state, now, settings);
    const roster = currentRoster();
    const sample = !runtime.roster.length && roster.length;
    const src = runtime.roster.length ? runtime.rosterSource : (sample ? 'sample' : 'none');
    const rosterMeta = {
      source: src,
      factionId: runtime.rosterFactionId, factionName: runtime.rosterFactionName || (sample ? 'Sample test roster' : ''),
      memberCount: roster.length, updatedAt: runtime.rosterAt,
      start: runtime.rosterStart || (runtime.war && runtime.war.start) || 0,
      end: runtime.rosterEnd || (runtime.war && runtime.war.end) || 0,
      names: sample ? roster.map((p) => p.name) : undefined,
      label: (sample && settings.testMode && !o.apiKey)
        ? 'Test Mode: add your API key in the API Keys tab'
        : TWFTorn.formatRosterLabel({
        source: src,
        factionName: runtime.rosterFactionName || (sample ? 'Sample test roster' : ''),
        memberCount: roster.length,
        start: runtime.rosterStart || (runtime.war && runtime.war.start) || 0,
        names: sample ? roster.map((p) => p.name) : undefined
      }, { nowSec: Math.floor(now / 1000) }),
      diag: runtime.rosterDiag || '',
      sourceLine: TWFTorn.formatTestSourceLine({ source: src, factionName: runtime.rosterFactionName, factionId: runtime.rosterFactionId })
    };
    return Object.assign(snap, {
      ok: true, version: VERSION, serverTime: now,
      settings, war: runtime.war, rosterMeta,
      testMode: !!settings.testMode, testRoster: settings.testMode ? (runtime.testRoster || { source: 'sample', factionName: 'Sample test roster', memberCount: roster.length }) : null,
      roster: roster.map((p) => ({ id: p.id, name: p.name, state: p.state, until: p.until, level: p.level || 0, description: p.description || '' })),
      deleteRoles: settings.deleteRoles || TWFCallCore.DEFAULT_DELETE_ROLES, authorizedDeleterIds: authorizedDeleterIds(), cooldownEditorIds: cooldownEditorIds(), stealFeed: { on: !!settings.attackFeedSteals, at: runtime.attacksAt, error: runtime.attacksError },
      warMode: warMode(now),
      chain: runtime.chain, outsideHitGuard: TWFTorn.checkChainMilestoneGuard(runtime.chain, settings, now),
      keyOk: runtime.keyOk, keyError: runtime.keyError
    });
  }

  function parseWithServerRoster(ev) {
    const roster = currentRoster();
    let parsed = TWFMatcher.parseMessage(ev.text, roster, settings);
    if (parsed.type === 'none' && !roster.length && ev.clientMatch && ev.clientMatch.targetId) {
      // Server has no roster yet (no key / between wars): trust the watcher's local match.
      parsed = { type: ev.clientMatch.type || 'call', target: { id: String(ev.clientMatch.targetId), name: String(ev.clientMatch.targetName || ev.clientMatch.targetId) }, score: Number(ev.clientMatch.score) || 0 };
    }
    return { parsed, roster };
  }

  /* ------------------------------ HTTP ------------------------------ */
  function send(res, code, body, headers) {
    const h = Object.assign({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-TWF-Passcode, X-TWF-Admin, X-HTTP-Method-Override',
      'Cache-Control': 'no-store'
    }, headers || {});
    if (typeof body === 'string') { h['Content-Type'] = h['Content-Type'] || 'text/plain; charset=utf-8'; res.writeHead(code, h); res.end(body); return; }
    h['Content-Type'] = 'application/json; charset=utf-8';
    res.writeHead(code, h); res.end(JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 65536) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(Object.assign(new Error('invalid JSON'), { code: 400 })); }
      });
      req.on('error', reject);
    });
  }

  if (!String(o.adminPasscode || '').trim()) o.adminPasscode = process.env.TWF_ADMIN_PASSCODE || process.env.ADMIN_PASSCODE || 'boganmania';
  function authed(req) { return !o.passcode || safeEqual(req.headers['x-twf-passcode'], o.passcode); }
  function adminTokenHash(s) { return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex'); }
  /** Admin check: compare SHA-256 of the X-TWF-Admin header to SHA-256 of the configured passcode (default or TWF_ADMIN_PASSCODE). */
  function adminVerified(req) {
    const got = req.headers['x-twf-admin'];
    if (!got || !o.adminPasscode) return false;
    return safeEqual(adminTokenHash(got), adminTokenHash(o.adminPasscode));
  }
  function adminOk(req) { return adminVerified(req); } // v1.5.1: shared settings need the real admin passcode (no open fallback)
  /** v1.5.1: wrong admin passcodes are rate limited per IP: 5 misses -> locked 60 s, doubling up to 15 min; a correct one resets. */
  const adminFails = new Map();
  function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
  function adminLocked(req) { const f = adminFails.get(clientIp(req)); return !!(f && f.until > o.now()); }
  function noteAdmin(req, good) {
    if (!req.headers['x-twf-admin']) return;
    const ip = clientIp(req);
    if (good) { adminFails.delete(ip); return; }
    const f = adminFails.get(ip) || { n: 0, strikes: 0, until: 0 };
    f.n++;
    if (f.n >= 5) { f.strikes++; f.n = 0; f.until = o.now() + Math.min(15 * 60000, 60000 * Math.pow(2, f.strikes - 1)); }
    adminFails.set(ip, f); if (adminFails.size > 5000) adminFails.clear();
  }

  function baseUrlFor(req) {
    if (o.publicBaseUrl) return o.publicBaseUrl.replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + o.port)).split(',')[0].trim();
    return proto + '://' + host;
  }

  function jsStr(s) { return JSON.stringify(String(s)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029').replace(/^"|"$/g, '').replace(/'/g, "\\'"); }

  function injectUserscript(src, req) {
    const base = baseUrlFor(req);
    return src
      .replace(/serverUrl:\s*'[^']*',\s*\/\/ @@INJECT_SERVER_URL/, "serverUrl: '" + jsStr(base) + "', // @@INJECT_SERVER_URL")
      .replace(/factionPasscode:\s*'[^']*',\s*\/\/ @@INJECT_PASSCODE/, "factionPasscode: '" + jsStr(o.passcode) + "', // @@INJECT_PASSCODE")
      .replace(/^\/\/ @downloadURL.*$/m, '// @downloadURL  ' + base + '/twf-war-callouts.user.js')
      .replace(/^\/\/ @updateURL.*$/m, '// @updateURL    ' + base + '/twf-war-callouts.user.js');
  }

  const rate = new Map();
  function rateLimited(req) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const now = o.now(); const w = rate.get(ip) || { start: now, n: 0 };
    if (now - w.start > 10000) { w.start = now; w.n = 0; }
    w.n++; rate.set(ip, w);
    if (rate.size > 5000) rate.clear();
    return w.n > (o.rateLimitPer10s || 200);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const override = String(req.headers['x-http-method-override'] || '').toUpperCase();
    const method = req.method === 'POST' && (override === 'PUT' || override === 'DELETE') ? override : req.method;
    if (method === 'OPTIONS') return send(res, 204, '');
    if (rateLimited(req)) return send(res, 429, { ok: false, error: 'rate_limited' });

    if (p === '/health' && method === 'GET') {
      return send(res, 200, { ok: true, version: VERSION, uptimeSec: Math.round((o.now() - runtime.startedAt) / 1000), keyOk: runtime.keyOk, war: !!(runtime.war && runtime.war.enemyId), testMode: !!settings.testMode, activeCalls: TWFCallCore.activeCalls(store.state).length });
    }
    if (p === '/' && method === 'GET') {
      return send(res, 200, 'TWF War Callouts server ' + VERSION + ' is running.\nInstall the Torn PDA userscript from: ' + baseUrlFor(req) + '/twf-war-callouts.user.js\n');
    }
    if (p === '/twf-war-callouts.user.js' && method === 'GET') {
      let src;
      try { src = fs.readFileSync(o.userscriptPath, 'utf8'); } catch (e) { return send(res, 404, 'userscript not found on server'); }
      return send(res, 200, injectUserscript(src, req), { 'Content-Type': 'application/javascript; charset=utf-8', 'Content-Disposition': 'inline; filename="twf-war-callouts.user.js"' });
    }
    if (!p.startsWith('/api/')) return send(res, 404, { ok: false, error: 'not_found' });
    // navigator.sendBeacon can't set headers: /api/watcher/off also accepts the passcode in its (text/plain JSON) body.
    let beaconBody = null;
    if (p === '/api/watcher/off' && method === 'POST' && !authed(req)) {
      beaconBody = await readBody(req).catch(() => ({}));
      if (!(!o.passcode || safeEqual(beaconBody.passcode, o.passcode))) return send(res, 401, { ok: false, error: 'bad_passcode' });
    } else if (!authed(req)) return send(res, 401, { ok: false, error: 'bad_passcode' });

    const now = o.now();
    if (p === '/api/state' && method === 'GET') {
      // v1.5.1: low data: the client sends the settings version it has (?sv=N); unchanged settings are not re-sent
      const view = stateView(); const sv = url.searchParams.get('sv');
      view.settingsVersion = settings.settingsVersion || 1;
      if (sv && sv === String(view.settingsVersion)) { delete view.settings; view.settingsSame = true; }
      return send(res, 200, view);
    }
    const ADMIN_PATHS = ['/api/settings', '/api/admin/check', '/api/test-mode/refresh'];
    if (ADMIN_PATHS.indexOf(p) >= 0 && req.headers['x-twf-admin'] && adminLocked(req)) return send(res, 429, { ok: false, error: 'too_many_admin_attempts', message: 'Too many wrong admin passcodes: try again later' });

    if (p === '/api/watcher-heartbeat' && method === 'POST') {
      const b = await readBody(req);
      if (!b.watcherId) return send(res, 400, { ok: false, error: 'watcherId required' });
      const n = TWFCallCore.heartbeat(store.state, { watcherId: String(b.watcherId).slice(0, 64), name: String(b.name || '').slice(0, 40), id: b.id ? String(b.id).slice(0, 12) : '', chatLive: b.chatLive !== false, watcher: b.watcher === undefined ? undefined : !!b.watcher }, now, settings);
      return send(res, 200, Object.assign({ ok: true, watchers: n, watcherNames: watcherNames(now) }, modeFields(now)));
    }
    if (p === '/api/watcher/off' && method === 'POST') {
      const b = beaconBody || await readBody(req);
      if (!b.watcherId) return send(res, 400, { ok: false, error: 'watcherId required' });
      const n = TWFCallCore.releaseWatcher(store.state, String(b.watcherId).slice(0, 64), now, settings);
      return send(res, 200, Object.assign({ ok: true, watchers: n, watcherNames: watcherNames(now) }, modeFields(now)));
    }
    if (p === '/api/watchers' && method === 'GET') {
      const names = watcherNames(now);
      const cm = TWFCallCore.callMode(store.state, now, settings);
      return send(res, 200, { ok: true, watchers: names.length, watcherNames: names, ttlSec: Number(settings.watcherTtlSec) || 15, serverTime: now, mode: cm.mode, modeReason: cm.reason, lastWatcherDataAt: cm.lastWatcherDataAt, callMode: cm });
    }

    if (p === '/api/chat-event' && method === 'POST') {
      const b = await readBody(req);
      const events = Array.isArray(b.events) ? b.events.slice(0, 50) : [b];
      const results = [];
      for (const raw of events) {
        if (!raw || !raw.text) { results.push({ result: 'invalid' }); continue; }
        // chat-ingest from a watcher keeps Manual Mode fresh (TWFCallCore.callMode)
        if (raw.watcherId) TWFCallCore.noteWatcherData(store.state, now);
        const ev = { text: String(raw.text).slice(0, 500), callerId: raw.callerId ? String(raw.callerId).slice(0, 12) : '', callerName: String(raw.callerName || '').slice(0, 40), ts: Math.min(Number(raw.ts) || now, now + 5000), messageId: raw.messageId ? String(raw.messageId).slice(0, 80) : '', watcherId: String(raw.watcherId || '').slice(0, 64), clientMatch: raw.clientMatch };
        const { parsed, roster } = parseWithServerRoster(ev);
        ev.parsed = parsed;
        if (parsed.type === 'call' && parsed.target) ev.targetStatus = await liveTargetStatus(String(parsed.target.id));
        if (parsed.type === 'call') {
          const wmc = warMode(now);
          if (!wmc.callsOpen) { results.push({ result: 'calls_not_open', type: parsed.type, message: TWFTorn.callsOpenMessage(wmc.callsOpenAt), callsOpenAt: wmc.callsOpenAt, target: parsed.target ? { id: parsed.target.id, name: parsed.target.name } : null }); continue; }
          // Manual Mode: chat calls are rejected server-side too (use the Call buttons / /api/claim).
          const cm = TWFCallCore.callMode(store.state, now, settings);
          if (cm.mode === 'manual') { results.push({ result: 'blocked_manual', type: parsed.type, mode: 'manual', modeReason: cm.reason, target: parsed.target ? { id: parsed.target.id, name: parsed.target.name } : null }); continue; }
        }
        const r = TWFCallCore.processChatEvent(store.state, ev, roster, now, settings);
        results.push({ result: r.result, type: parsed.type, callId: r.call ? r.call.id : undefined, target: parsed.target ? { id: parsed.target.id, name: parsed.target.name } : null, score: parsed.score, conflict: r.conflict || null });
      }
      store.save();
      const single = !Array.isArray(b.events);
      return send(res, 200, single ? Object.assign({ ok: true }, results[0]) : { ok: true, results });
    }

    if (p === '/api/claim' && method === 'POST') {
      const b = await readBody(req);
      if (!b.targetId || !(b.callerId || b.callerName)) return send(res, 400, { ok: false, error: 'targetId and callerId/callerName required' });
      // v1.3.1: call-outs open 15 min before the war start and close when the war ends (Test Mode: always open)
      const wmc = warMode(o.now());
      if (!wmc.callsOpen) return send(res, 422, { ok: false, error: 'calls_not_open', message: wmc.reason === 'ended' ? 'War is over: call-outs are closed' : TWFTorn.callsOpenMessage(wmc.callsOpenAt), callsOpenAt: wmc.callsOpenAt, warMode: wmc });
      const roster = currentRoster();
      const targetStatus = await liveTargetStatus(String(b.targetId)); // hospital cap, validated with the Torn API
      // Battle stats: the official Torn API has no other-player stats, so the client sends what it knows
      // (own total from its key / Settings; target from TornStats spy / FF Scouter / page estimate). Unknown -> allowed.
      const callerStats = Number(b.callerStats) > 0 ? Number(b.callerStats) : 0;
      const targetStats = Number(b.targetStats) > 0 ? Number(b.targetStats) : 0;
      const r = TWFCallCore.claim(store.state, { targetId: String(b.targetId), targetName: b.targetName, callerId: b.callerId, callerName: b.callerName, ts: o.now(), text: b.text || '', score: 1, source: CLAIM_SOURCES.indexOf(b.source) >= 0 ? b.source : 'claim', targetStatus, callerStats, targetStats }, roster, o.now(), settings);
      store.save();
      if (r.result === 'conflict') return send(res, 409, { ok: false, error: 'already_called', conflict: r.conflict });
      if (r.result === 'call_out_too_early') return send(res, 422, { ok: false, error: 'call_out_too_early', message: r.message, remainingSec: r.remainingSec, capMinutes: r.capMinutes });
      if (r.result === 'opponent_too_strong') return send(res, 422, { ok: false, error: 'opponent_too_strong', message: r.message, ratio: r.ratio, maxRatio: r.maxRatio });
      return send(res, 200, { ok: true, result: r.result, call: r.call });
    }

    if (p === '/api/steal' && method === 'POST') {
      const b = await readBody(req);
      const str = (v, n) => (v == null ? '' : String(v).slice(0, n));
      const ev = { callId: str(b.callId, 64), targetId: str(b.targetId, 12), targetName: str(b.targetName, 40), originalCallerId: str(b.originalCallerId, 12), originalCallerName: str(b.originalCallerName, 40), thiefId: str(b.thiefId, 12), thiefName: str(b.thiefName, 40), ts: Number(b.ts) || now };
      const r = TWFCallCore.recordSteal(store.state, ev, now);
      if (r.result === 'invalid') return send(res, 400, { ok: false, error: 'callId/targetId and thiefId/thiefName required' });
      if (r.result === 'recorded') store.save();
      return send(res, 200, { ok: true, result: r.result, steal: r.steal || null, call: r.call || null });
    }

    if (p === '/api/help' && method === 'POST') {
      const b = await readBody(req);
      const str = (v, n) => (v == null ? '' : String(v).slice(0, n));
      const source = b.source === 'button' ? 'button' : 'chat';
      const q = { targetId: str(b.targetId, 12), targetName: str(b.targetName, 40), callId: str(b.callId, 64), requesterId: str(b.requesterId, 12), requesterName: str(b.requesterName, 40), text: str(b.text, 300), source, ts: now };
      // Only explicit Test Mode values are accepted from clients (never fabricated for real players).
      if (settings.testMode && b.targetBattleStats) q.targetBattleStats = Object.assign({}, typeof b.targetBattleStats === 'object' ? b.targetBattleStats : { total: b.targetBattleStats }, { source: 'Test' });
      const r = TWFCallCore.requestHelp(store.state, q, currentRoster(), now, settings);
      if (r.result === 'invalid') return send(res, 400, { ok: false, error: 'requesterId/requesterName required' });
      if (!r.ok) { if (r.released && r.released.length) store.save(); return send(res, 200, { ok: false, result: r.result, released: (r.released || []).map((x) => x.id) }); }
      store.save();
      if (r.result === 'created') {
        notifyHelpWebhook(r.help, source);
        attachSpyStats(r.help);
      }
      return send(res, 200, { ok: true, result: r.result, help: r.help, released: (r.released || []).map((x) => x.id) });
    }
    const hm = p.match(/^\/api\/help\/([^/]+)\/clear$/);
    if (hm && method === 'POST') {
      const b = await readBody(req);
      const r = TWFCallCore.clearHelp(store.state, decodeURIComponent(hm[1]), now, 'manual_clear', String(b.byName || '').slice(0, 40));
      if (!r.ok) return send(res, 404, r);
      store.save();
      return send(res, 200, { ok: true, help: r.help });
    }

    if (p === '/api/summary' && method === 'GET') {
      const snap = TWFCallCore.snapshot(store.state, now, settings);
      return send(res, 200, { ok: true, summary: snap.summary, steals: snap.steals, serverTime: now });
    }

    const m = p.match(/^\/api\/calls\/([^/]+)\/(action|clear|done)$/);
    if (m && method === 'POST') {
      const b = await readBody(req);
      const action = m[2] === 'action' ? String(b.action || '') : m[2];
      // War Mode: same caller, OR a TWF officer rank (verified from Torn's own faction member list), OR the admin passcode.
      const actorId = b.actorId ? String(b.actorId) : '';
      const officer = (o.adminPasscode && safeEqual(req.headers['x-twf-admin'], o.adminPasscode)) || (!!actorId && TWFCallCore.roleAllowed(runtime.memberRoles[actorId], settings.deleteRoles));
      const r = TWFCallCore.actOnCall(store.state, decodeURIComponent(m[1]), action, { id: b.actorId, name: b.actorName }, now, { testMode: !!settings.testMode, officer, settings });
      if (r.ok) store.save();
      return send(res, r.ok ? 200 : (r.error === 'not_found' ? 404 : (r.error === 'not_caller' ? 403 : 400)), r);
    }

    if (p === '/api/calllog' && method === 'GET') {
      return send(res, 200, Object.assign({ ok: true }, TWFCallCore.callLogPage(store.state, { before: url.searchParams.get('before'), limit: url.searchParams.get('limit') })));
    }
    if (p === '/api/calllog/clear' && method === 'POST') {
      // Only Leader / Co-leader / Matchmaker (verified from Torn's member list) or the admin passcode.
      const b = await readBody(req);
      const actorId = b.actorId ? String(b.actorId) : '';
      const ok = (o.adminPasscode && safeEqual(req.headers['x-twf-admin'], o.adminPasscode)) || (!!actorId && TWFCallCore.roleAllowed(runtime.memberRoles[actorId], CALL_LOG_CLEAR_ROLES));
      if (!ok) return send(res, 403, { ok: false, error: 'not_allowed', roles: CALL_LOG_CLEAR_ROLES });
      const r = TWFCallCore.resetCallLog(store.state, null, now, 'cleared_by_' + (b.actorName || actorId || 'admin'));
      store.save();
      return send(res, 200, { ok: true, archived: r.archived });
    }

    if (p === '/api/settings/stat-ratio' && method === 'PUT') {
      const b = await readBody(req);
      const actorId = b.actorId ? String(b.actorId) : '';
      const ok = (o.adminPasscode && safeEqual(req.headers['x-twf-admin'], o.adminPasscode)) || (!!actorId && TWFCallCore.roleAllowed(runtime.memberRoles[actorId], TWFCallCore.COOLDOWN_EDIT_ROLES));
      if (!ok) return send(res, 403, { ok: false, error: 'not_allowed', roles: TWFCallCore.COOLDOWN_EDIT_ROLES });
      const v = Number(b.ratio);
      if (!Number.isFinite(v) || v < 1 || v > 50) return send(res, 400, { ok: false, error: 'ratio must be between 1 and 50' });
      settings.statRatioMax = Math.round(v * 100) / 100; settings.settingsVersion = (settings.settingsVersion || 1) + 1;
      saveSettings();
      o.log('[settings] stat ratio -> ' + settings.statRatioMax + 'x by ' + (b.actorName || actorId || 'admin'));
      return send(res, 200, { ok: true, statRatioMax: settings.statRatioMax, settingsVersion: settings.settingsVersion });
    }

    if (p === '/api/settings/hit-call-cooldown' && method === 'PUT') {
      // Only Matchmaker / Leader / Co-leader / Megastar / TWF Champion (position read from Torn, case-insensitive) or the
      // admin passcode. Saved server-side and pushed to every script through /api/state settings on the next poll.
      const b = await readBody(req);
      const actorId = b.actorId ? String(b.actorId) : '';
      const ok = (o.adminPasscode && safeEqual(req.headers['x-twf-admin'], o.adminPasscode)) || (!!actorId && TWFCallCore.roleAllowed(runtime.memberRoles[actorId], TWFCallCore.COOLDOWN_EDIT_ROLES));
      if (!ok) return send(res, 403, { ok: false, error: 'not_allowed', roles: TWFCallCore.COOLDOWN_EDIT_ROLES });
      const v = Number(b.seconds);
      if (!Number.isFinite(v) || v < 0 || v > 10) return send(res, 400, { ok: false, error: 'seconds must be between 0 and 10' });
      settings.hitCallCooldownSec = Math.round(v * 10) / 10; settings.settingsVersion = (settings.settingsVersion || 1) + 1;
      saveSettings();
      o.log('[settings] hit call cooldown -> ' + settings.hitCallCooldownSec + 's by ' + (b.actorName || actorId || 'admin'));
      return send(res, 200, { ok: true, hitCallCooldownSec: settings.hitCallCooldownSec, settingsVersion: settings.settingsVersion });
    }

    if (p === '/api/settings' && method === 'PUT') {
      const okA = adminOk(req); noteAdmin(req, okA);
      if (!okA) return send(res, 403, { ok: false, error: o.adminPasscode ? 'bad_admin_passcode' : 'admin_not_configured', message: o.adminPasscode ? 'Admin passcode required' : 'Set TWF_ADMIN_PASSCODE (or ADMIN_PASSCODE) on the server' });
      const b = await readBody(req);
      if (b) { delete b.localApiKey; delete b.tornStatsKey; delete b.ffScouterKey; delete b.apiKey; delete b.tornApiKey; }
      // v1.4.0: Test Mode is admin-only. Turning it ON needs a configured ADMIN_PASSCODE that matches (no open fallback).
      if (b && b.testMode === true && !settings.testMode && !adminVerified(req)) return send(res, 403, { ok: false, error: 'admin_required', message: 'Test Mode needs the admin passcode (ADMIN_PASSCODE must be set on the server)' });
      delete b.hitCallCooldownSec; // rank-gated: only via PUT /api/settings/hit-call-cooldown
      delete b.statRatioMax; // rank-gated: only via PUT /api/settings/stat-ratio
      const wasTest = settings.testMode;
      const r = sanitizeSettings(b, settings);
      if (r.errors.length) return send(res, 400, { ok: false, errors: r.errors });
      settings = r.settings; settings.settingsVersion = (settings.settingsVersion || 1) + 1;
      saveSettings();
      if (settings.testMode !== wasTest) {
        runtime.roster = []; runtime.rosterSource = 'none'; runtime.testRoster = null;
        if (settings.testMode) { try { await loadTestRoster(); } catch (e) { runtime.lastError = e.message; } }
        else { await refreshWar(); await refreshRoster(); }
      }
      return send(res, 200, { ok: true, settings, testRoster: runtime.testRoster });
    }

    // v1.4.0: lets the script confirm an Admin Passcode (only then does it offer Test Mode). Faction passcode required.
    if (p === '/api/admin/check' && method === 'GET') {
      const good = adminVerified(req); noteAdmin(req, good);
      return send(res, 200, { ok: true, admin: good, adminConfigured: !!o.adminPasscode });
    }

    // v1.7.1: client-fetched roster (personal API key) may be pushed in Test Mode. Never accepts API keys in the body.
    if (p === '/api/roster' && method === 'POST') {
      if (!settings.testMode) return send(res, 403, { ok: false, error: 'test_mode_off', message: 'Pushing a roster is only allowed while Test Mode is on' });
      if (!adminVerified(req)) return send(res, 403, { ok: false, error: 'bad_admin_passcode' });
      const b = await readBody(req) || {};
      delete b.localApiKey; delete b.tornStatsKey; delete b.ffScouterKey; delete b.apiKey; delete b.tornApiKey;
      const list = TWFTorn.normalizeRoster({ members: b.members || b.roster || [] });
      if (!list.length) return send(res, 400, { ok: false, error: 'empty_roster' });
      const src = b.source || 'last_war';
      const fid = String(b.factionId || b.enemyId || '');
      const fname = String(b.factionName || b.enemyName || '');
      const meta = { start: b.start || 0, end: b.end || 0 };
      setRoster(list, src, fid, fname, meta);
      runtime.testRoster = { source: src, factionId: fid, factionName: fname, memberCount: list.length, start: meta.start, end: meta.end, loadedAt: o.now(), pushed: true };
      runtime.rosterDiag = TWFTorn.formatRosterTrace((b.trace || []).concat(['client push → ' + list.length]), { testMode: true });
      runtime.lastError = '';
      return send(res, 200, { ok: true, testRoster: runtime.testRoster, memberCount: list.length, rosterMeta: stateView().rosterMeta });
    }

    if (p === '/api/test-mode/refresh' && method === 'POST') {
      if (!adminVerified(req)) return send(res, 403, { ok: false, error: 'bad_admin_passcode' });
      try { const tr = await refreshRoster(); return send(res, 200, { ok: true, testRoster: tr || runtime.testRoster, memberCount: currentRoster().length, rosterMeta: stateView().rosterMeta, diag: runtime.rosterDiag || '' }); }
      catch (e) { return send(res, 502, { ok: false, error: e.message, diag: runtime.rosterDiag || '' }); }
    }

    return send(res, 404, { ok: false, error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => send(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { ok: false, error: e.code ? e.message : 'server_error' }));
  });

  return {
    server, store, runtime, torn,
    get settings() { return settings; },
    listen(port) { return new Promise((r) => server.listen(port != null ? port : o.port, o.host, () => { if (o.autoStartLoops) startLoops(); r(server.address()); })); },
    async close() {
      for (const t of runtime.loops) clearTimeout(t);
      for (const t of runtime.intervals || []) clearInterval(t);
      for (const t of runtime.warTimers || []) clearTimeout(t);
      store.flush();
      await new Promise((r) => server.close(() => r()));
    },
    // exposed for tests
    refreshWar, refreshRoster, refreshRoles, refreshChain, refreshAttacks, loadTestRoster, setRoster, tick, verifyKey, stateView, injectUserscript
  };
}

module.exports = { createApp, defaultSettings, sanitizeSettings, SAMPLE_TEST_ROSTER, VERSION };

if (require.main === module) {
  // Minimal .env loader (no dependency): KEY=value lines in server/.env
  try {
    const envFile = path.join(__dirname, '.env');
    if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const mm = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (mm && process.env[mm[1]] == null) process.env[mm[1]] = mm[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* ignore */ }
  const app = createApp();
  app.listen().then((addr) => console.log('[twf] War Callouts server ' + VERSION + ' listening on ' + addr.address + ':' + addr.port));
  const stop = () => { app.close().then(() => process.exit(0)); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
