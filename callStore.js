'use strict';
/**
 * TWF War Callouts — call lifecycle state machine + persistence.
 *
 * TWFCallCore (between the @@TWF_CALL_CORE markers) is pure, storage-agnostic logic shared
 * byte-for-byte with the userscript's Local Chat Mode. CallStore (below) wraps it with atomic
 * JSON persistence for the server.
 */
// @@TWF_CALL_CORE_START
const TWFCallCore = (function () {
  /**
   * v1.2.3 Manual Mode thresholds -- the ONE shared constant pair used by the server, the client fail-safe, the red
   * chat overlay, the chat-call block and the sidebar reasons: Manual when live watchers <= MAX_WATCHERS (1), or
   * watchers are online but no new watcher data for STALE_SEC (60 s). HYSTERESIS_SEC: hold time before going back.
   */
  const MANUAL_MODE = Object.freeze({ MAX_WATCHERS: 1, STALE_SEC: 60, HYSTERESIS_SEC: 3 });
  /** v1.3.0: a target in Hospital can only be called when <= HOSPITAL_CAP_MIN minutes of hospital time are left. */
  const HOSPITAL_CAP_MIN = 10;
  const CALL_OUT_TOO_EARLY = 'Call out too early';
  /**
   * v1.3.0 "hit call cooldown time": NOT a cooldown on calling. It is the server-side debounce window that ignores a
   * duplicate call-off of the same target by the same person (default 1.5 s). Editable only by these ranks.
   */
  const HIT_CALL_COOLDOWN_DEFAULT_SEC = 0; // Matt: no debounce by default; leaders may raise it (0-10 s)
  /** v1.3.0 battle stat range check: block when target total > ratio x caller total (both known); unknown -> allow. */
  const STAT_RATIO_DEFAULT = 2;
  const OPPONENT_TOO_STRONG = 'Opponent too strong, please select new target';
  const COOLDOWN_EDIT_ROLES = ['Matchmaker', 'Leader', 'Co-leader', 'Megastar', 'TWF Champion'];
  /** Call Log events that never ping / badge / toast (target got hit = silent release; hit-landed suppressed). */
  const SILENT_LOG_TYPES = ['hospitalized', 'done'];
  /** v1.3.1: hit / attack-landed event types: NOT written to the Call Log at all (older stored ones are hidden). */
  const HIT_EVENT_TYPES = ['hospitalized', 'done'];
  const DEFAULT_SETTINGS = {
    fallbackMinutes: 6,
    helpTimeoutMinutes: 3,        // Cry for Help lifetime (strict; never extended)
    helpRepeatBlockMinutes: 10,   // same requester + target via CHAT can't re-open an ended help for this long
    dedupeWindowSec: 45,
    hospitalCapMinutes: HOSPITAL_CAP_MIN,
    hitCallCooldownSec: HIT_CALL_COOLDOWN_DEFAULT_SEC,
    statRatioMax: STAT_RATIO_DEFAULT,
    manualMaxWatchers: MANUAL_MODE.MAX_WATCHERS,     // live watchers <= this -> Manual Mode
    manualStaleSec: MANUAL_MODE.STALE_SEC,           // no watcher heartbeat / chat-ingest for this long -> Manual Mode
    manualHysteresisSec: MANUAL_MODE.HYSTERESIS_SEC, // conditions must stay good this long before switching back
    watcherTtlSec: 15, // v1.2.3: a watcher counts only with a heartbeat in the last ~15 s (clients beat every 5 s)
    rehospJumpSec: 60,
    cancelWindowMinutes: 5,
    maxLog: 500
  };

  function newState() {
    return { version: 1, calls: [], log: [], watchers: {}, seen: {}, tallies: {}, steals: [], helps: [], helpDone: {}, seq: 0 };
  }

  function ensureState(st) {
    const s = st && typeof st === 'object' ? st : newState();
    s.calls = Array.isArray(s.calls) ? s.calls : [];
    s.log = Array.isArray(s.log) ? s.log : [];
    s.watchers = s.watchers && typeof s.watchers === 'object' ? s.watchers : {};
    s.seen = s.seen && typeof s.seen === 'object' ? s.seen : {};
    s.tallies = s.tallies && typeof s.tallies === 'object' ? s.tallies : {};
    s.steals = Array.isArray(s.steals) ? s.steals : [];
    s.helps = Array.isArray(s.helps) ? s.helps.filter((h) => h && h.status === 'active') : [];
    s.helpDone = s.helpDone && typeof s.helpDone === 'object' ? s.helpDone : {};
    s.seq = Number(s.seq) || 0;
    s.callLog = Array.isArray(s.callLog) ? s.callLog.filter((e) => e && CALL_LOG_TYPES.indexOf(e.type) >= 0) : [];
    s.callLogSeq = Math.max(Number(s.callLogSeq) || 0, s.callLog.length ? Number(s.callLog[s.callLog.length - 1].id) || 0 : 0);
    s.callLogWar = s.callLogWar ? String(s.callLogWar) : '';
    // v1.2.3: acknowledgments were removed; strip leftovers from older saved state.
    for (const x of s.calls.concat(s.log)) if (x && typeof x === 'object') { delete x.acked; delete x.ackBy; }
    for (const k of Object.keys(s.tallies)) if (s.tallies[k] && typeof s.tallies[k] === 'object') delete s.tallies[k].acks;
    return s;
  }

  function cfg(settings) {
    const o = Object.assign({}, DEFAULT_SETTINGS);
    if (settings) for (const k of Object.keys(DEFAULT_SETTINGS)) if (settings[k] != null && Number.isFinite(Number(settings[k]))) o[k] = Number(settings[k]);
    return o;
  }

  function hashStr(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(36);
  }

  /** Stable message fingerprint: same sender + same normalized text in the same ~minute => same message. */
  function fingerprint(ev) {
    if (ev.messageId) return 'm:' + String(ev.messageId);
    const txt = String(ev.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const bucket = Math.floor((Number(ev.ts) || 0) / 60000);
    return 'f:' + hashStr(String(ev.callerId || ev.callerName || '') + '|' + txt + '|' + bucket);
  }

  function nextId(state, now) {
    state.seq += 1;
    return 'c' + now.toString(36) + '-' + state.seq.toString(36);
  }

  function tally(state, who, field) {
    const key = String(who.id || who.name || 'unknown');
    const t = state.tallies[key] || (state.tallies[key] = { id: who.id ? String(who.id) : '', name: who.name || '', calls: 0, completed: 0, expired: 0, cleared: 0, conflicts: 0, bailouts: 0, steals: 0, stolenFrom: 0, helps: 0, lastAt: 0 });
    if (who.name) t.name = who.name;
    t[field] = (t[field] || 0) + 1;
    return t;
  }

  function activeCalls(state) { return state.calls.filter((c) => c.status === 'active'); }

  function findActiveForTarget(state, targetId) {
    return state.calls.find((c) => c.status === 'active' && String(c.targetId) === String(targetId)) || null;
  }

  function rosterEntry(roster, targetId) {
    if (!roster) return null;
    if (Array.isArray(roster)) return roster.find((p) => String(p.id) === String(targetId)) || null;
    return roster[String(targetId)] || null;
  }

  function pruneSeen(state, now, c) {
    const ttl = Math.max(c.dedupeWindowSec * 1000 * 4, 10 * 60000);
    for (const k of Object.keys(state.seen)) if (now - state.seen[k] > ttl) delete state.seen[k];
  }

  function closeCall(state, call, status, reason, now, extra) {
    call.status = status;
    call.clearReason = reason;
    call.closedAt = now;
    if (extra) Object.assign(call, extra);
    state.calls = state.calls.filter((c) => c !== call);
    state.log.unshift(call);
    const type = reason === 'hospitalized' ? 'hospitalized' : reason === 'stolen_auto_calloff' ? 'done' : (status === 'expired' ? 'expired' : (status === 'released' ? 'released' : (status === 'completed' ? 'done' : (reason === 'manual_clear' ? 'called_off' : 'cleared'))));
    // v1.3.1: hits are never logged (target hospitalized / attack landed / done): the release is silent and leaves no entry
    if (HIT_EVENT_TYPES.indexOf(type) < 0) logCallEvent(state, type, call, now);
    return call;
  }

  /* ---------- Call Log (v1.2.3): call EVENTS only, never chat text; full history for the whole war ---------- */
  const CALL_LOG_TYPES = ['called', 'called_off', 'released', 'expired', 'hospitalized', 'done', 'cleared', 'help'];
  const CALL_LOG_MAX = 20000; // safety cap only (a war never gets near this)
  /** Append { id, at, type, callerId, callerName, targetId, targetName } -- nothing else is stored. */
  function logCallEvent(state, type, call, now) {
    if (HIT_EVENT_TYPES.indexOf(type) >= 0) return null; // v1.3.1: hits are never logged
    if (!Array.isArray(state.callLog)) state.callLog = [];
    state.callLogSeq = (Number(state.callLogSeq) || 0) + 1;
    const e = { id: state.callLogSeq, at: now, type, callerId: call.callerId ? String(call.callerId) : '', callerName: call.callerName || '', targetId: String(call.targetId || ''), targetName: call.targetName || String(call.targetId || '') };
    state.callLog.push(e);
    if (state.callLog.length > CALL_LOG_MAX) state.callLog.splice(0, state.callLog.length - CALL_LOG_MAX);
    return e;
  }
  /** Newest first. opts = { before?: id, limit?: n (default 100, max 500) } -> { entries, total, hasMore, latestId } */
  function callLogPage(state, opts) {
    const o = opts || {};
    const all = (Array.isArray(state.callLog) ? state.callLog : []).filter((e) => HIT_EVENT_TYPES.indexOf(e.type) < 0);
    const limit = Math.max(1, Math.min(500, Number(o.limit) || 100));
    const before = Number(o.before) || 0;
    let end = all.length;
    if (before) { end = 0; for (let i = all.length - 1; i >= 0; i--) if (all[i].id < before) { end = i + 1; break; } }
    const start = Math.max(0, end - limit);
    const entries = all.slice(start, end).reverse();
    return { entries, total: all.length, hasMore: start > 0, latestId: all.length ? all[all.length - 1].id : 0, warKey: state.callLogWar || '' };
  }
  /** New war (or an explicit officer clear): archive the finished war's log and start fresh. */
  function resetCallLog(state, warKey, now, why) {
    const prev = Array.isArray(state.callLog) ? state.callLog : [];
    if (prev.length) state.callLogArchive = { warKey: state.callLogWar || '', archivedAt: now, reason: why || 'new_war', entries: prev };
    state.callLog = [];
    state.callLogWar = warKey == null ? (state.callLogWar || '') : String(warKey);
    return { archived: prev.length };
  }
  /** One terse line per event, e.g. "Dave called Johnny". */
  function callLogText(e) {
    const caller = e.callerName || (e.callerId ? '#' + e.callerId : 'Someone'), target = e.targetName || e.targetId;
    if (e.type === 'called') return caller + ' called ' + target;
    if (e.type === 'called_off') return caller + ' called off ' + target;
    if (e.type === 'released') return caller + ' released ' + target;
    if (e.type === 'expired') return target + ' call expired';
    if (e.type === 'hospitalized') return target + ' hospitalized'; // silent release: no "call released" text
    if (e.type === 'done') return caller + ' finished ' + target;
    if (e.type === 'help') return 'CRY FOR HELP: ' + caller + ' needs help on ' + target;
    return target + ' call cleared';
  }

  function conflictInfo(call, now, c) {
    return {
      callId: call.id, targetId: call.targetId, targetName: call.targetName,
      callerId: call.callerId, callerName: call.callerName,
      calledAt: call.createdAt, expiresAt: call.expiresAt,
      remainingSec: Math.max(0, Math.round((call.expiresAt - now) / 1000))
    };
  }

  /**
   * Claim a target. claim = { targetId, targetName, callerId, callerName, ts, text, score, source, watcherId, messageId }
   * Returns { result: 'created'|'duplicate'|'conflict'|'reassigned', call, conflict }
   * First-come-first-served by MESSAGE timestamp: a later competing claim never overwrites the owner.
   */
  function claim(state, claimIn, roster, now, settings) {
    const c = cfg(settings);
    const cl = Object.assign({}, claimIn);
    cl.ts = Number(cl.ts) || now;
    const existing = findActiveForTarget(state, cl.targetId);
    const sameCaller = existing && ((cl.callerId && String(existing.callerId) === String(cl.callerId)) || (!cl.callerId && existing.callerName === cl.callerName));
    if (existing && sameCaller) {
      if (Math.abs(cl.ts - existing.messageTs) <= c.dedupeWindowSec * 1000 || cl.ts <= existing.messageTs) {
        if (cl.watcherId && existing.watchers.indexOf(cl.watcherId) === -1) existing.watchers.push(cl.watcherId);
        return { result: 'duplicate', call: existing, conflict: null };
      }
      // Same caller re-calls later: refresh the timer, keep ownership.
      existing.messageTs = cl.ts; existing.createdAt = now; existing.expiresAt = now + c.fallbackMinutes * 60000;
      existing.rawText = cl.text || existing.rawText;
      return { result: 'duplicate', call: existing, conflict: null };
    }
    if (existing) {
      if (cl.ts < existing.messageTs - 1000 && cl.source === 'chat') {
        // A watcher reported an EARLIER message late: the earlier caller is the true owner.
        const prev = { id: existing.callerId, name: existing.callerName, ts: existing.messageTs, text: existing.rawText };
        existing.conflicts.push({ callerId: prev.id, callerName: prev.name, ts: prev.ts, text: prev.text, at: now, note: 'superseded_by_earlier_message' });
        existing.callerId = cl.callerId ? String(cl.callerId) : ''; existing.callerName = cl.callerName || '';
        existing.messageTs = cl.ts; existing.rawText = cl.text || '';
        tally(state, { id: cl.callerId, name: cl.callerName }, 'calls');
        logCallEvent(state, 'called', existing, now);
        return { result: 'reassigned', call: existing, conflict: conflictInfo(existing, now, c) };
      }
      const already = existing.conflicts.some((x) => String(x.callerId || x.callerName) === String(cl.callerId || cl.callerName) && Math.abs(x.ts - cl.ts) <= c.dedupeWindowSec * 1000);
      if (!already) {
        existing.conflicts.push({ callerId: cl.callerId ? String(cl.callerId) : '', callerName: cl.callerName || '', ts: cl.ts, text: cl.text || '', at: now });
        tally(state, { id: cl.callerId, name: cl.callerName }, 'conflicts');
      }
      return { result: 'conflict', call: existing, conflict: conflictInfo(existing, now, c) };
    }
    const r0 = rosterEntry(roster, cl.targetId);
    const r = cl.targetStatus && cl.targetStatus.state ? Object.assign({}, r0 || {}, { state: cl.targetStatus.state, until: Number(cl.targetStatus.until) || 0 }) : r0;
    const early = hospitalTooLong(r, now, c);
    if (early) return { result: 'call_out_too_early', call: null, conflict: null, message: CALL_OUT_TOO_EARLY, remainingSec: early.remainingSec, capMinutes: c.hospitalCapMinutes };
    const sc = statRangeCheck(cl.callerStats, cl.targetStats, c.statRatioMax);
    if (sc.result === 'too_strong') return { result: 'opponent_too_strong', call: null, conflict: null, message: OPPONENT_TOO_STRONG, ratio: sc.ratio, maxRatio: sc.maxRatio };
    const call = {
      id: nextId(state, now),
      targetId: String(cl.targetId), targetName: cl.targetName || (r && r.name) || String(cl.targetId),
      callerId: cl.callerId ? String(cl.callerId) : '', callerName: cl.callerName || '',
      rawText: cl.text || '', score: Number(cl.score) || 0, source: cl.source || 'chat',
      messageTs: cl.ts, createdAt: now, expiresAt: now + c.fallbackMinutes * 60000,
      initialState: r ? String(r.state || 'Unknown') : 'Unknown', initialUntil: r ? Number(r.until) || 0 : 0,
      lastState: r ? String(r.state || 'Unknown') : 'Unknown', lastUntil: r ? Number(r.until) || 0 : 0,
      onPop: !!(r && r.state === 'Hospital'), sawOutOfHospital: false,
      status: 'active', watchers: cl.watcherId ? [cl.watcherId] : [], conflicts: [],
      clearReason: '', closedAt: 0, hospitalizedBy: ''
    };
    state.calls.push(call);
    tally(state, { id: call.callerId, name: call.callerName }, 'calls');
    logCallEvent(state, 'called', call, now);
    return { result: 'created', call, conflict: null };
  }

  /** Hospital cap: { remainingSec } when the target has MORE than hospitalCapMinutes of hospital left, else null. */
  /**
   * Battle stat range check (pure). callerTotal / targetTotal are numbers (0 / missing = unknown).
   * -> { result: 'ok' | 'too_strong' | 'unknown', ratio, maxRatio }. Unknown stats NEVER block.
   */
  function statRangeCheck(callerTotal, targetTotal, maxRatio) {
    const me = Number(callerTotal) || 0, en = Number(targetTotal) || 0;
    const mx = Number(maxRatio) > 0 ? Number(maxRatio) : STAT_RATIO_DEFAULT;
    if (!(me > 0) || !(en > 0)) return { result: 'unknown', ratio: null, maxRatio: mx };
    const ratio = en / me;
    return { result: ratio > mx ? 'too_strong' : 'ok', ratio: Math.round(ratio * 100) / 100, maxRatio: mx };
  }

  function hospitalTooLong(r, now, settings) {
    const c = cfg(settings);
    if (!r || String(r.state) !== 'Hospital') return null;
    const until = Number(r.until) || 0;
    if (!until) return null; // unknown time left: don't block
    const remainingSec = Math.round(until - now / 1000);
    return remainingSec > c.hospitalCapMinutes * 60 ? { remainingSec } : null;
  }

  /**
   * Feed one chat event (already parsed by TWFMatcher.parseMessage).
   * ev = { messageId?, text, callerId, callerName, ts, watcherId, parsed }
   */
  function processChatEvent(state, ev, roster, now, settings) {
    const c = cfg(settings);
    pruneSeen(state, now, c);
    const fp = fingerprint(ev);
    const p = ev.parsed || { type: 'none' };
    if (state.seen[fp] && p.type !== 'call') return { result: 'duplicate', fingerprint: fp };
    if (state.seen[fp] && p.type === 'call') {
      const ex = findActiveForTarget(state, p.target && p.target.id);
      if (ex && ev.watcherId && ex.watchers.indexOf(ev.watcherId) === -1) ex.watchers.push(ev.watcherId);
      return { result: 'duplicate', fingerprint: fp, call: ex || null };
    }
    state.seen[fp] = now;
    const who = { id: ev.callerId ? String(ev.callerId) : '', name: ev.callerName || '' };
    if (p.type === 'call' && p.target) {
      const r = claim(state, { targetId: p.target.id, targetName: p.target.name, callerId: who.id, callerName: who.name, ts: ev.ts, text: ev.text, score: p.score, source: 'chat', watcherId: ev.watcherId, messageId: ev.messageId, targetStatus: ev.targetStatus }, roster, now, settings);
      r.fingerprint = fp;
      return r;
    }
    if (p.type === 'clear') {
      const mine = activeCalls(state).filter((x) => (who.id && x.callerId === who.id) || (!who.id && x.callerName === who.name));
      const targets = p.target ? mine.filter((x) => String(x.targetId) === String(p.target.id)) : mine;
      const closed = targets.map((x) => { tally(state, who, 'cleared'); return closeCall(state, x, 'cleared', 'chat_clear', now, { clearedBy: who.name }); });
      return { result: closed.length ? 'cleared' : 'ignored', calls: closed, fingerprint: fp };
    }
    if (p.type === 'help') {
      const r = requestHelp(state, { targetId: p.target ? p.target.id : '', targetName: p.target ? p.target.name : '', requesterId: who.id, requesterName: who.name, text: ev.text || '', source: 'chat', ts: ev.ts, msgKey: helpMsgKey(ev) }, roster, now, settings);
      return Object.assign({}, r, { fingerprint: fp });
    }
    if (p.type === 'bailout') {
      // Only the SAME caller can bail out of their own call, and only within cancelWindowMinutes of calling it.
      const limit = c.cancelWindowMinutes * 60000;
      const evTs = Number(ev.ts) || now;
      const mine = activeCalls(state).filter((x) => ((who.id && x.callerId === who.id) || (!who.id && who.name && x.callerName === who.name))
        && evTs >= x.messageTs - 1000 && evTs - x.messageTs <= limit);
      const targets = p.target ? mine.filter((x) => String(x.targetId) === String(p.target.id)) : mine;
      if (!targets.length && p.target && isDuplicateCalloff(state, who, p.target.id, now, settings)) return { result: 'debounced', calls: [], fingerprint: fp };
      const closed = targets.map((x) => { tally(state, who, 'bailouts'); noteCalloff(state, who, x, now); return closeCall(state, x, 'released', 'caller_bailout', now, { clearedBy: who.name, bailoutText: ev.text || '' }); });
      return { result: closed.length ? 'released' : 'ignored', calls: closed, fingerprint: fp };
    }
    return { result: 'ignored', fingerprint: fp, parsed: p.type };
  }

  /**
   * Apply a fresh enemy roster snapshot. Hospital-transition auto-clear:
   *  - not in Hospital when called -> now Hospital => completed ('hospitalized')
   *  - called "on pop" (already Hospital): after any non-Hospital observation, next Hospital => completed;
   *    or still Hospital but `until` jumped forward > rehospJumpSec => completed (fast re-hosp between polls).
   */
  function applyRoster(state, roster, now, settings) {
    const c = cfg(settings);
    const closed = [];
    for (const call of activeCalls(state)) {
      const r = rosterEntry(roster, call.targetId);
      if (!r) continue;
      const st = String(r.state || 'Unknown');
      const until = Number(r.until) || 0;
      if (call.initialState === 'Unknown') {
        call.initialState = st; call.initialUntil = until; call.onPop = st === 'Hospital';
        call.lastState = st; call.lastUntil = until;
        continue;
      }
      let done = false;
      // v1.3.1: a STOLEN target (steal on record) that ends up in hospital and then comes back out is auto called off
      // (covers a hospital stay the roster polls never saw, via the attack feed result, and on-pop calls). Silent.
      if (call.steals && call.steals.length) {
        const lastSteal = call.steals[call.steals.length - 1];
        if (st === 'Hospital') call.stolenHospSeen = true;
        else if (call.stolenHospSeen || (lastSteal.hosp && now >= (lastSteal.at || 0))) {
          call.lastState = st; call.lastUntil = until;
          closed.push(closeCall(state, call, 'released', 'stolen_auto_calloff', now, { stolenBy: lastSteal.thiefName || lastSteal.thiefId || '' }));
          continue;
        }
      }
      if (call.initialState !== 'Hospital') {
        if (st === 'Hospital') done = true;
      } else {
        if (st !== 'Hospital') call.sawOutOfHospital = true;
        else if (call.sawOutOfHospital) done = true;
        else if (until > call.initialUntil + c.rehospJumpSec) done = true;
      }
      call.lastState = st; call.lastUntil = until;
      if (done) {
        const by = (typeof TWFTorn !== 'undefined' && TWFTorn.parseHospitalizedBy) ? TWFTorn.parseHospitalizedBy(r) : null;
        tally(state, { id: call.callerId, name: call.callerName }, 'completed');
        closed.push(closeCall(state, call, 'completed', 'hospitalized', now, { hospitalizedBy: by || '' }));
      }
    }
    // Cry for Help: unlike an "on pop" call, a help is gone the moment its target IS in Hospital
    // (just entered or already there) or its 3-minute timer is up, whichever comes first. Permanently.
    pruneHelps(state, roster, now, settings);
    trimLog(state, c);
    return closed;
  }

  /** 6-minute (configurable) safety fallback. */
  function expireCalls(state, now, settings) {
    const c = cfg(settings);
    const closed = [];
    for (const call of activeCalls(state)) {
      if (now >= call.expiresAt) {
        tally(state, { id: call.callerId, name: call.callerName }, 'expired');
        closed.push(closeCall(state, call, 'expired', 'timer_expired', now));
      }
    }
    pruneHelps(state, null, now, settings);
    trimLog(state, c);
    return closed;
  }

  function trimLog(state, c) { if (state.log.length > c.maxLog) state.log.length = c.maxLog; }

  /** Is this actor the call's caller? (id first; name only when an id is missing on either side) */
  function isCaller(call, who) {
    const id = who && who.id ? String(who.id) : '';
    const nm = String((who && who.name) || '').toLowerCase();
    if (id && call.callerId) return id === String(call.callerId);
    return !!nm && nm === String(call.callerName || '').toLowerCase();
  }

  /** War Mode officer ranks allowed to delete anyone's call (TWF: Leader, Co-leader, Megastars, Matchmaker). */
  const DEFAULT_DELETE_ROLES = ['Leader', 'Co-leader', 'Megastars', 'Matchmaker'];
  function normRole(r) { return String(r || '').toLowerCase().replace(/[^a-z]/g, '').replace(/s$/, ''); }
  /** Case / hyphen / space / plural tolerant: "Co-Leader" == "coleader", "Megastar" == "Megastars". */
  function roleAllowed(position, roles) {
    const p = normRole(position);
    if (!p) return false;
    const list = Array.isArray(roles) && roles.length ? roles : DEFAULT_DELETE_ROLES;
    return list.some((r) => normRole(r) === p);
  }

  /**
   * Manual actions from the panel/overlay: done | clear.
   * War Mode: only the CALLER, or an officer (options.officer: Leader / Co-leader / Megastars / Matchmaker, or admin
   * passcode), may done/clear a call ({ ok:false, error:'not_caller' } otherwise).
   * Test Mode (options.testMode): anyone may clear/delete test calls.
   */
  function actOnCall(state, id, action, actor, now, options) {
    const call = state.calls.find((x) => x.id === id && x.status === 'active');
    const who = actor || {};
    if (!call) {
      // Debounce: a repeated call-off of the same call by the same person inside hitCallCooldownSec is ignored quietly.
      const d = (state.calloffs || {})[calloffKey(who, null, id)];
      if (action === 'clear' && d && now - d.at <= cfg(options && options.settings).hitCallCooldownSec * 1000) return { ok: true, result: 'debounced', debounced: true };
      return { ok: false, error: 'not_found' };
    }
    const testMode = !!(options && options.testMode);
    const officer = !!(options && options.officer);
    if ((action === 'done' || action === 'clear') && !testMode && !officer && !isCaller(call, who)) return { ok: false, error: 'not_caller', callerName: call.callerName };
    if (action === 'done') { tally(state, { id: call.callerId, name: call.callerName }, 'completed'); return { ok: true, call: closeCall(state, call, 'completed', 'manual_done', now, { clearedBy: who.name || '' }) }; }
    if (action === 'clear') {
      const byOther = !isCaller(call, who);
      tally(state, { id: call.callerId, name: call.callerName }, 'cleared');
      const reason = !byOther ? 'manual_clear' : (testMode ? 'test_delete' : 'officer_delete');
      noteCalloff(state, who, call, now);
      return { ok: true, call: closeCall(state, call, 'cleared', reason, now, { clearedBy: who.name || '' }) };
    }
    return { ok: false, error: 'bad_action' };
  }

  function calloffKey(who, targetId, callId) { return String((who && (who.id || who.name)) || '?').toLowerCase() + '>' + String(callId || targetId || ''); }
  function noteCalloff(state, who, call, now) {
    const m = state.calloffs && typeof state.calloffs === 'object' ? state.calloffs : (state.calloffs = {});
    m[calloffKey(who, null, call.id)] = { at: now };
    m[calloffKey(who, call.targetId, null)] = { at: now, callId: call.id };
    for (const k of Object.keys(m)) if (now - m[k].at > 60000) delete m[k];
  }
  /** Same person called off this target (any call) inside the window and no NEW call exists since -> duplicate. */
  function isDuplicateCalloff(state, who, targetId, now, settings) {
    const d = (state.calloffs || {})[calloffKey(who, targetId, null)];
    const win = Number(cfg(settings).hitCallCooldownSec) || 0;
    if (!(win > 0) || !d || now - d.at > win * 1000) return false; // 0 = no debounce (default)
    const active = findActiveForTarget(state, targetId);
    return !active || active.id === d.callId;
  }

  /* ---------------- Cry for Help ---------------- */
  const MAX_HELPS = 200;
  /** Active helps; with `now`, also strictly unexpired (a stale help never shows for even one frame). */
  function activeHelps(state, now) { return (state.helps || []).filter((h) => h.status === 'active' && (now == null || h.expiresAt > now)); }
  const HELP_DONE_TTL = 24 * 3600000, HELP_DONE_MAX = 400;
  function helpPairKey(requester, targetId) { return 'rt:' + String(requester || '').toLowerCase() + '|' + String(targetId || ''); }
  /** Time-independent key for a chat help message (same sender + same text = same message, whatever page re-renders it). */
  function helpMsgKey(ev) {
    if (ev.messageId) return 'hm:' + String(ev.messageId);
    return 'hk:' + hashStr(String(ev.callerId || ev.callerName || '').toLowerCase() + '|' + String(ev.text || '').toLowerCase().replace(/\s+/g, ' ').trim());
  }
  function pruneHelpDone(state, now) {
    const d = state.helpDone || (state.helpDone = {});
    let keys = Object.keys(d);
    for (const k of keys) if (now - d[k] > HELP_DONE_TTL) delete d[k];
    keys = Object.keys(d);
    if (keys.length > HELP_DONE_MAX) keys.sort((a, b) => d[a] - d[b]).slice(0, keys.length - HELP_DONE_MAX).forEach((k) => delete d[k]);
  }
  /** End a help PERMANENTLY: removed from state.helps, its id / chat message / requester+target tombstoned. */
  function endHelp(state, h, reason, now, byName) {
    h.status = 'cleared'; h.resolvedReason = reason; h.closedAt = now; if (byName) h.clearedBy = byName;
    state.helps = (state.helps || []).filter((x) => x !== h);
    const d = state.helpDone || (state.helpDone = {});
    d['id:' + h.id] = now;
    if (h.msgKey) d[h.msgKey] = now;
    d[helpPairKey(h.requesterId || h.requesterName, h.targetId)] = now;
    pruneHelpDone(state, now);
    return h;
  }
  /** Drop every help that is expired (now >= expiresAt) or whose target is in Hospital right now. Returns the removed helps. */
  function pruneHelps(state, roster, now, settings) {
    ensureState(state);
    const out = [];
    for (const h of activeHelps(state)) {
      const r = roster ? rosterEntry(roster, h.targetId) : null;
      if (r && String(r.state || '') === 'Hospital') {
        const by = (typeof TWFTorn !== 'undefined' && TWFTorn.parseHospitalizedBy) ? TWFTorn.parseHospitalizedBy(r) : null;
        out.push(endHelp(state, h, 'hospitalized', now, by || ''));
      } else if (now >= h.expiresAt) out.push(endHelp(state, h, 'expired', now, ''));
    }
    return out;
  }
  function trimHelps(state) { if (state.helps.length > MAX_HELPS) state.helps.length = MAX_HELPS; }

  /**
   * Cry for Help. req = { targetId?, targetName?, requesterId, requesterName, text?, source: 'chat'|'button', callId?, ts? }
   * No targetId -> the requester's call (by callId, else their active call, else their latest call within cancelWindowMinutes).
   * Releases the requester's own active call on that target ('help_requested') so helpers see no STOP banner,
   * no yellow X and log no hit steal. One active help card per target (refreshed, never duplicated).
   * Returns { ok, result: 'created'|'refreshed'|'no_target'|'invalid', help, released }
   */
  function requestHelp(state, req, roster, now, settings) {
    ensureState(state);
    const c = cfg(settings);
    const q = req || {};
    const who = { id: q.requesterId ? String(q.requesterId) : '', name: String(q.requesterName || '').trim() };
    if (!who.id && !who.name) return { ok: false, result: 'invalid' };
    const lc = (x) => String(x || '').toLowerCase();
    const isMine = (x) => (who.id && String(x.callerId || '') === who.id) || (who.name && lc(x.callerName) === lc(who.name) && (!who.id || !x.callerId));
    let targetId = q.targetId ? String(q.targetId) : '';
    let targetName = String(q.targetName || '');
    let call = null;
    if (q.callId) call = state.calls.find((x) => x.id === q.callId) || state.log.find((x) => x.id === q.callId) || null;
    if (!targetId) {
      if (!call) call = activeCalls(state).filter(isMine).sort((a, b) => (b.messageTs || 0) - (a.messageTs || 0))[0] || null;
      if (!call) call = state.log.find((x) => isMine(x) && now - (x.closedAt || 0) <= c.cancelWindowMinutes * 60000) || null;
      if (!call) return { ok: false, result: 'no_target' };
      targetId = String(call.targetId); targetName = targetName || call.targetName || '';
    }
    const re = rosterEntry(roster, targetId);
    if (!targetName) targetName = (re && re.name) || (call && call.targetName) || targetId;
    const source = q.source === 'button' ? 'button' : 'chat';
    const text = String(q.text || '').slice(0, 300);
    // release MY active call(s) on this target
    const released = activeCalls(state).filter((x) => isMine(x) && String(x.targetId) === targetId)
      .map((x) => closeCall(state, x, 'help_requested', 'help_requested', now, { clearedBy: who.name, helpText: text }));
    trimLog(state, c);
    pruneHelps(state, roster, now, settings);
    const ttl = c.helpTimeoutMinutes * 60000;
    // Nobody needs help on a target that is already in Hospital.
    if (re && String(re.state || '') === 'Hospital') return { ok: false, result: 'target_in_hospital', released };
    // Chat re-reads (page reloads, other watchers, re-rendered history) never resurrect an ended help.
    const done = state.helpDone || {};
    const msgKey = q.msgKey ? q.msgKey + '>' + targetId : '';
    if (source === 'chat') {
      if (msgKey && done[msgKey]) return { ok: false, result: 'already_ended', released };
      const pk = done[helpPairKey(who.id || who.name, targetId)];
      if (pk && now - pk < c.helpRepeatBlockMinutes * 60000) return { ok: false, result: 'already_ended', released };
    }
    const existing = activeHelps(state, now).find((h) => String(h.targetId) === targetId);
    if (existing) {
      // strict lifetime: a repeat never extends expiresAt
      Object.assign(existing, { requesterId: who.id || existing.requesterId, requesterName: who.name || existing.requesterName, text: text || existing.text, refreshedAt: now });
      if (source === 'button') existing.source = 'button';
      const tbs0 = statInfoFrom(q.targetBattleStats);
      if (tbs0) existing.targetBattleStats = tbs0;
      return { ok: true, result: 'refreshed', help: existing, released };
    }
    state.seq += 1;
    const help = {
      id: 'h' + now.toString(36) + '-' + state.seq.toString(36), targetId, targetName,
      requesterId: who.id, requesterName: who.name, text, source,
      callId: call ? call.id : (released[0] ? released[0].id : ''),
      createdAt: now, expiresAt: now + ttl, status: 'active', resolvedReason: '',
      initialState: re ? String(re.state || 'Unknown') : 'Unknown', msgKey
    };
    const tbs = statInfoFrom(q.targetBattleStats) || statInfoFrom(re && re.battleStats);
    if (tbs) help.targetBattleStats = tbs;
    state.helps.unshift(help);
    trimHelps(state);
    tally(state, who, 'helps');
    // v1.3.0: every Cry for Help (chat trigger words or the button) is also a normal Call Log entry (notifying)
    logCallEvent(state, 'help', { callerId: who.id, callerName: who.name, targetId, targetName }, now);
    return { ok: true, result: 'created', help, released };
  }

  /** Known battle-stat total for a target ({ total, source, at }); never invented: only spy / estimate / explicit test values. */
  function statInfoFrom(x) {
    if (x == null) return null;
    const o = typeof x === 'object' ? x : { total: x };
    const total = Number(o.total);
    if (!Number.isFinite(total) || total <= 0) return null;
    return { total: Math.round(total), source: String(o.source || 'Spy').slice(0, 24), at: Number(o.at) || 0 };
  }

  /** Clear a Cry for Help by help id or target id. */
  function clearHelp(state, idOrTarget, now, reason, byName) {
    ensureState(state);
    const k = String(idOrTarget || '');
    const h = activeHelps(state).find((x) => x.id === k) || activeHelps(state).find((x) => String(x.targetId) === k);
    if (!h) return { ok: false, error: 'not_found' };
    return { ok: true, help: endHelp(state, h, reason || 'manual_clear', now, byName || '') };
  }

  /**
   * Hit steal: someone pressed "Start fight" on a target another member had called.
   * ev = { callId?, targetId, targetName?, originalCallerId?, originalCallerName?, thiefId, thiefName, ts? }
   * Returns { result: 'recorded'|'duplicate'|'self'|'no_call'|'invalid', steal, call }
   */
  const STEAL_LOOKBACK_MS = 15 * 60000;
  const MAX_STEALS = 500;
  function recordSteal(state, ev, now) {
    ensureState(state);
    const e = ev || {};
    const thiefId = e.thiefId ? String(e.thiefId) : '';
    const thiefName = String(e.thiefName || '').trim();
    if (!(thiefId || thiefName) || !(e.callId || e.targetId)) return { result: 'invalid' };
    const same = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
    let call = null;
    if (e.callId) call = state.calls.find((c) => c.id === e.callId) || state.log.find((c) => c.id === e.callId && now - (c.closedAt || 0) < STEAL_LOOKBACK_MS) || null;
    if (!call && e.targetId) call = findActiveForTarget(state, e.targetId) || state.log.find((c) => String(c.targetId) === String(e.targetId) && now - (c.closedAt || 0) < 60000) || null;
    const callerId = call ? String(call.callerId || '') : (e.originalCallerId ? String(e.originalCallerId) : '');
    const callerName = call ? call.callerName : String(e.originalCallerName || '');
    if (!call && !(callerId || callerName)) return { result: 'no_call' };
    if ((thiefId && callerId && thiefId === callerId) || same(thiefName, callerName)) return { result: 'self', call };
    const callId = call ? call.id : String(e.callId || '');
    const who = thiefId || thiefName.toLowerCase();
    const dup = state.steals.find((x) => x.callId === callId && (x.thiefId || String(x.thiefName).toLowerCase()) === who && (callId || String(x.targetId) === String(e.targetId)));
    if (dup) {
      // the same steal seen again (e.g. Start fight from the script, then the server's attack feed): merge the result
      if (e.result && !dup.result) {
        const add = { result: String(e.result).slice(0, 24), hosp: /hospitali[sz]ed/i.test(String(e.result)) };
        if (e.attackId) add.attackId = String(e.attackId).slice(0, 24);
        Object.assign(dup, add);
        if (call && call.steals) for (const x of call.steals) if (x.id === dup.id) Object.assign(x, add);
      }
      return { result: 'duplicate', steal: dup, call };
    }
    state.seq += 1;
    const steal = {
      id: 's' + now.toString(36) + '-' + state.seq.toString(36), callId,
      targetId: String(call ? call.targetId : e.targetId), targetName: (call && call.targetName) || e.targetName || '',
      callerId, callerName, thiefId, thiefName, at: Math.min(Number(e.ts) || now, now)
    };
    if (e.source) steal.source = String(e.source).slice(0, 16); // 'start_fight' (script) | 'attack_feed' (server, Torn API)
    if (e.attackId) steal.attackId = String(e.attackId).slice(0, 24);
    if (e.result) { steal.result = String(e.result).slice(0, 24); steal.hosp = /hospitali[sz]ed/i.test(steal.result); }
    if (call) { call.steals = (call.steals || []).concat([steal]); }
    state.steals.unshift(steal);
    if (state.steals.length > MAX_STEALS) state.steals.length = MAX_STEALS;
    const t = tally(state, { id: thiefId, name: thiefName }, 'steals'); t.lastAt = now;
    tally(state, { id: callerId, name: callerName }, 'stolenFrom');
    return { result: 'recorded', steal, call };
  }

  /**
   * Watcher presence. w = { watcherId, name, id, chatLive, watcher }. watcher === false (Watcher Mode turned off)
   * removes that device at once; older clients without the flag count when chatLive. Returns the live count.
   */
  function heartbeat(state, w, now, settings) {
    if (!w || !w.watcherId) return 0;
    const key = String(w.watcherId);
    if (w.watcher === false) { delete state.watchers[key]; return watcherCount(state, now, settings); }
    noteWatcherData(state, now);
    state.watchers[key] = { name: w.name || '', id: w.id ? String(w.id) : '', chatLive: !!w.chatLive, watcher: w.watcher === true ? true : !!w.chatLive, at: now };
    return watcherCount(state, now, settings);
  }

  /** Explicit release (page hide / unload / Watcher Mode off): the device stops counting immediately. */
  function releaseWatcher(state, watcherId, now, settings) {
    if (watcherId) delete state.watchers[String(watcherId)];
    return watcherCount(state, now, settings);
  }

  /** Online watchers (flag on, heartbeat within watcherTtlSec), one entry per member, sorted by name. */
  function watcherList(state, now, settings) {
    const c = cfg(settings);
    const byMember = new Map();
    for (const k of Object.keys(state.watchers)) {
      const w = state.watchers[k];
      if (now - w.at > c.watcherTtlSec * 1000) { if (now - w.at > 3600000) delete state.watchers[k]; continue; }
      if (!(w.watcher === undefined ? w.chatLive : w.watcher)) continue;
      const mk = w.id ? 'id:' + w.id : (w.name ? 'n:' + String(w.name).toLowerCase() : 'w:' + k);
      const prev = byMember.get(mk);
      if (!prev || w.at > prev.at) byMember.set(mk, { name: w.name || (w.id ? '#' + w.id : 'Unknown'), id: w.id || '', chatLive: !!w.chatLive || !!(prev && prev.chatLive), at: w.at });
    }
    return Array.from(byMember.values()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  function watcherCount(state, now, settings) { return watcherList(state, now, settings).length; }

  /** Sidebar / overlay reason text for Manual Mode (shared by server + client). */
  function manualReason(n, staleSec) {
    if (staleSec) return 'no watcher data ' + staleSec + 's+';
    return n === 0 ? 'zero watchers online' : (n === 1 ? 'only 1 watcher online' : n + ' watchers online');
  }

  /** Any watcher-originated data (heartbeat with Watcher Mode on, chat-ingest post) refreshes the freshness clock. */
  function noteWatcherData(state, now) { state.lastWatcherDataAt = now; }

  /**
   * Automatic Manual Mode (v1.2.3). Manual when live watchers <= MANUAL_MODE.MAX_WATCHERS, or watchers are online but
   * no watcher data for MANUAL_MODE.STALE_SEC. Going manual is immediate (fail safe); going back to 'auto' needs more
   * watchers than that AND fresh data held for MANUAL_MODE.HYSTERESIS_SEC.
   * State kept in state.modeState so every client agrees.
   */
  function callMode(state, now, settings) {
    if (settings && settings.autoManualMode === false) return { mode: 'auto', reason: '', watchers: watcherCount(state, now, settings), lastWatcherDataAt: Number(state.lastWatcherDataAt) || 0, since: 0, disabled: true };
    const c = cfg(settings);
    const n = watcherCount(state, now, settings);
    const last = Number(state.lastWatcherDataAt) || 0;
    const stale = !last || now - last >= c.manualStaleSec * 1000;
    const few = n <= c.manualMaxWatchers;
    const ms = state.modeState && typeof state.modeState === 'object' ? state.modeState : (state.modeState = { mode: 'manual', since: now, okSince: 0 });
    let reason = few ? manualReason(n, 0) : (stale ? manualReason(n, c.manualStaleSec) : '');
    if (few || stale) {
      if (ms.mode !== 'manual') { ms.mode = 'manual'; ms.since = now; }
      ms.okSince = 0;
    } else if (ms.mode === 'manual') {
      if (!ms.okSince) ms.okSince = now;
      if (now - ms.okSince >= c.manualHysteresisSec * 1000) { ms.mode = 'auto'; ms.since = now; ms.okSince = 0; }
      else reason = 'recovering (' + n + ' watchers)';
    }
    return { mode: ms.mode, reason: ms.mode === 'manual' ? reason : '', watchers: n, lastWatcherDataAt: last, since: ms.since };
  }

  /** Leader view: per-member tallies sorted by expired (ignored) desc. */
  function leaderSummary(state) {
    return Object.keys(state.tallies).map((k) => Object.assign({ key: k }, state.tallies[k]))
      .map((t) => Object.assign(t, { followThrough: t.calls ? Math.round(100 * (t.completed || 0) / t.calls) : 0 }))
      .sort((a, b) => (b.expired || 0) - (a.expired || 0) || (b.conflicts || 0) - (a.conflicts || 0) || (b.calls || 0) - (a.calls || 0));
  }

  function stolenSuffix(call) {
    const names = Array.from(new Set((call.steals || []).map((x) => x.thiefName || x.thiefId))).filter(Boolean);
    return names.length ? ' \u00b7 STOLEN by ' + names.join(', ') : '';
  }
  function outcomeLabel(call) { return baseOutcome(call) + stolenSuffix(call); }
  function baseOutcome(call) {
    if (call.status === 'completed' && call.clearReason === 'hospitalized') return call.hospitalizedBy ? 'Hospitalized by ' + call.hospitalizedBy : 'Hospitalized';
    if (call.status === 'completed') return 'Done';
    if (call.status === 'expired') return 'Expired (timer)';
    if (call.status === 'cleared') return 'Cleared';
    if (call.status === 'released') return 'Released (caller bailed)';
    if (call.status === 'help_requested') return 'Help Requested';
    return 'Active';
  }

  /** One tick: roster transitions then timer expiry. */
  function tick(state, roster, now, settings) {
    const a = roster ? applyRoster(state, roster, now, settings) : [];
    const b = expireCalls(state, now, settings);
    callMode(state, now, settings);
    return a.concat(b);
  }

  /** Public snapshot for clients. */
  function snapshot(state, now, settings) {
    const cm = callMode(state, now, settings);
    return {
      mode: cm.mode, modeReason: cm.reason, lastWatcherDataAt: cm.lastWatcherDataAt, callMode: cm,
      callLog: callLogPage(state, { limit: 50 }), // newest 50 live; older pages via GET /api/calllog?before=<id>
      now,
      calls: activeCalls(state).map((x) => Object.assign({}, x, { remainingSec: Math.max(0, Math.round((x.expiresAt - now) / 1000)) })),
      log: state.log.slice(0, 100).map((x) => Object.assign({}, x, { outcome: outcomeLabel(x) })),
      summary: leaderSummary(state),
      steals: (state.steals || []).slice(0, 50),
      helps: activeHelps(state, now).map((h) => Object.assign({}, h, { remainingSec: Math.max(0, Math.round((h.expiresAt - now) / 1000)) })),
      watchers: watcherCount(state, now, settings),
      watcherNames: watcherList(state, now, settings).map((w) => ({ name: w.name, id: w.id, chatLive: w.chatLive }))
    };
  }

  return { DEFAULT_SETTINGS, newState, ensureState, fingerprint, claim, processChatEvent, recordSteal, stolenSuffix, requestHelp, clearHelp, activeHelps, pruneHelps, helpMsgKey, statInfoFrom, applyRoster, expireCalls, actOnCall, isCaller, roleAllowed, DEFAULT_DELETE_ROLES, heartbeat, releaseWatcher, watcherList, watcherCount, noteWatcherData, callMode, MANUAL_MODE, manualReason, HOSPITAL_CAP_MIN, CALL_OUT_TOO_EARLY, hospitalTooLong, HIT_CALL_COOLDOWN_DEFAULT_SEC, COOLDOWN_EDIT_ROLES, STAT_RATIO_DEFAULT, OPPONENT_TOO_STRONG, statRangeCheck, SILENT_LOG_TYPES, HIT_EVENT_TYPES, isDuplicateCalloff, logCallEvent, callLogPage, resetCallLog, callLogText, CALL_LOG_TYPES, leaderSummary, outcomeLabel, tick, snapshot, activeCalls, findActiveForTarget, conflictInfo };
})();
// @@TWF_CALL_CORE_END

/* ------------------------------ server-only persistence ------------------------------ */
if (typeof module !== 'undefined' && module.exports) {
  const fs = require('fs');
  const path = require('path');
  // TWFTorn is referenced by applyRoster for "Hospitalized by" parsing.
  global.TWFTorn = global.TWFTorn || require('./tornShared.js');

  class CallStore {
    constructor(file, opts) {
      this.file = file;
      this.opts = opts || {};
      this.state = TWFCallCore.newState();
      this._timer = null;
      this.load();
    }
    load() {
      try {
        if (this.file && fs.existsSync(this.file)) this.state = TWFCallCore.ensureState(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      } catch (e) {
        try { fs.renameSync(this.file, this.file + '.corrupt-' + Date.now()); } catch (_) { /* ignore */ }
        this.state = TWFCallCore.newState();
      }
      return this.state;
    }
    saveNow() {
      if (!this.file) return;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.file);
    }
    save() {
      if (this.opts.sync) return this.saveNow();
      if (this._timer) return;
      this._timer = setTimeout(() => { this._timer = null; try { this.saveNow(); } catch (e) { console.error('[store] save failed', e.message); } }, 250);
    }
    flush() { if (this._timer) { clearTimeout(this._timer); this._timer = null; } this.saveNow(); }
  }

  module.exports = Object.assign({}, TWFCallCore, { TWFCallCore, CallStore });
}
