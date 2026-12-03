'use strict';
/**
 * Shared Torn API v2 response helpers (war detection, last-war opponent, roster normalization).
 * The @@TWF_TORN_CORE block is embedded byte-for-byte in twf-war-callouts.user.js.
 */
// @@TWF_TORN_CORE_START
const TWFTorn = (function () {
  function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

  function stripTags(s) { return String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim(); }

  function parseHospitalizedBy(status) {
    if (!status) return null;
    const texts = [status.details, status.description].map(stripTags).filter(Boolean);
    for (const t of texts) {
      const m = t.match(/hospitali[sz]ed by\s+(.+?)(?:\s*\[\d+\])?\s*$/i);
      if (m) return m[1].trim();
    }
    return null;
  }

  /** One faction member (API v2 object, v1 keyed entry, or DOM-parsed row) -> roster entry. */
  function normalizeMember(m, idHint) {
    if (!m) return null;
    const st = m.status || {};
    const state = String(st.state || m.state || 'Unknown');
    return {
      id: String(m.id != null ? m.id : (m.player_id != null ? m.player_id : idHint)),
      name: String(m.name || ''),
      level: num(m.level),
      state: state,
      until: num(st.until != null ? st.until : m.until),
      description: stripTags(st.description || m.description || ''),
      details: stripTags(st.details || m.details || ''),
      lastAction: (m.last_action && m.last_action.status) || m.lastAction || '',
      position: String(m.position || '')
    };
  }

  /** /v2/faction/{id}/members  ({members:[...]}) or v1 ({members:{id:{...}}}) -> roster array */
  function normalizeRoster(resp) {
    if (!resp) return [];
    const mem = resp.members || resp;
    let list = [];
    if (Array.isArray(mem)) list = mem.map((m) => normalizeMember(m));
    else if (mem && typeof mem === 'object') list = Object.keys(mem).map((k) => normalizeMember(mem[k], k));
    return list.filter((p) => p && p.name && p.id && p.id !== 'undefined');
  }

  /** factions as v2 array [{id,name}] or v1/id-keyed object {id:{name}} -> [{id,name}]. */
  function listFactions(factions) {
    if (!factions) return [];
    if (Array.isArray(factions)) {
      return factions.map(function (f) {
        return { id: String((f && (f.id != null ? f.id : f.faction_id)) || ''), name: (f && f.name) || '' };
      }).filter(function (f) { return f.id && f.id !== 'undefined'; });
    }
    if (typeof factions === 'object') {
      return Object.keys(factions).map(function (k) {
        const f = factions[k] || {};
        const id = f.id != null ? f.id : (f.faction_id != null ? f.faction_id : k);
        return { id: String(id), name: f.name || '' };
      }).filter(function (f) { return f.id && f.id !== 'undefined'; });
    }
    return [];
  }

  /** The opposing faction. Returns null when our own faction id is unknown (never guess). */
  function enemyFromFactions(factions, ownFactionId) {
    const own = String(ownFactionId || '');
    if (!own) return null;
    const list = listFactions(factions);
    for (let i = 0; i < list.length; i++) { if (list[i].id !== own) return list[i]; }
    return null;
  }

  /** start/end at the top level (v2) or under .war (v1). */
  function warTimes(w) {
    const inner = (w && w.war) || {};
    const start = (w && w.start != null && w.start !== '') ? w.start : inner.start;
    const end = (w && w.end != null && w.end !== '') ? w.end : inner.end;
    return { start: num(start), end: num(end) };
  }

  /** /v2/faction/wars -> active (or upcoming) war vs us: {type, warId, enemyId, enemyName, start, end} | null */
  function pickActiveWar(resp, ownFactionId, nowSec) {
    const own = String(ownFactionId || '');
    const now = nowSec || Math.floor(Date.now() / 1000);
    const wars = (resp && resp.wars) || {};
    const pools = [];
    const ranked = wars.ranked;
    if (Array.isArray(ranked)) { for (let i = 0; i < ranked.length; i++) pools.push(['ranked', ranked[i]]); }
    else if (ranked) pools.push(['ranked', ranked]);
    for (const r of wars.raids || []) pools.push(['raid', r]);
    for (const t of wars.territory || []) pools.push(['territory', t]);
    if (!own) return null;
    for (let i = 0; i < pools.length; i++) {
      const type = pools[i][0], w = pools[i][1];
      if (!w) continue;
      const t = warTimes(w);
      if (t.end && t.end > 0 && t.end <= now) continue;
      const enemy = enemyFromFactions(w.factions, own);
      if (!enemy) continue;
      return { type: type, warId: w.war_id || w.id || 0, enemyId: String(enemy.id), enemyName: enemy.name || '', start: t.start, end: t.end };
    }
    return null;
  }

  /**
   * Most recent war opponent for Test Mode.
   * Accepts v2 /faction/rankedwars ({rankedwars:[...]}), v2 /faction/wars ({wars:{...}}),
   * or v1 faction?selections=rankedwars ({rankedwars:{warId:{factions:{fid:{name}}, war:{start,end}}}}).
   */
  function pickLastOpponent(resp, ownFactionId) {
    const own = String(ownFactionId || '');
    if (!resp) return null;
    const cands = [];
    const rw = resp.rankedwars;
    if (Array.isArray(rw)) {
      for (const w of rw) {
        const enemy = (w.factions || []).find((f) => String(f.id) !== own);
        if (enemy) cands.push({ type: 'ranked', warId: w.id || w.war_id, enemyId: String(enemy.id), enemyName: enemy.name || '', start: num(w.start), end: num(w.end) });
      }
    } else if (rw && typeof rw === 'object') {
      for (const warId of Object.keys(rw)) {
        const w = rw[warId] || {};
        const facs = w.factions || {};
        const fid = Object.keys(facs).find((k) => String(k) !== own);
        if (fid) cands.push({ type: 'ranked', warId: num(warId), enemyId: String(fid), enemyName: (facs[fid] && facs[fid].name) || '', start: num(w.war && w.war.start), end: num(w.war && w.war.end) });
      }
    }
    if (resp.wars) {
      const wars = resp.wars;
      const pools = [];
      if (wars.ranked) pools.push(['ranked', wars.ranked]);
      for (const r of wars.raids || []) pools.push(['raid', r]);
      for (const t of wars.territory || []) pools.push(['territory', t]);
      for (const [type, w] of pools) {
        const enemy = (w && w.factions || []).find((f) => String(f.id) !== own);
        if (enemy) cands.push({ type, warId: w.war_id || w.id, enemyId: String(enemy.id), enemyName: enemy.name || '', start: num(w.start), end: num(w.end) });
      }
    }
    if (!cands.length) return null;
    cands.sort((a, b) => b.start - a.start);
    return cands[0];
  }

  /** Ranked-war history only (v2 array or v1 map). Does not include /faction/wars raids. */
  function collectRankedCands(resp, ownFactionId) {
    const cands = [];
    if (!resp) return cands;
    const rw = resp.rankedwars;
    function pushWar(w, warIdHint) {
      if (!w) return;
      const enemy = enemyFromFactions(w.factions, ownFactionId);
      if (!enemy) return;
      const t = warTimes(w);
      cands.push({ type: 'ranked', warId: w.id || w.war_id || warIdHint || 0, enemyId: String(enemy.id), enemyName: enemy.name || '', start: t.start, end: t.end });
    }
    if (Array.isArray(rw)) {
      for (let i = 0; i < rw.length; i++) pushWar(rw[i]);
    } else if (rw && typeof rw === 'object') {
      const keys = Object.keys(rw);
      for (let i = 0; i < keys.length; i++) pushWar(rw[keys[i]], keys[i]);
    }
    return cands;
  }

  /** Visible resolve log, e.g. "Test Mode: tried /faction/wars → none; rankedwars → Foe; members → 403 invalid key". */
  function formatRosterTrace(steps, opts) {
    const o = opts || {};
    const list = steps || [];
    const prefix = o.testMode ? 'Test Mode: tried ' : 'Tried ';
    return prefix + list.join('; ');
  }

  function formatTestSourceLine(meta) {
    const m = meta || {};
    const name = m.factionName || m.enemyName || '';
    const id = m.factionId || m.enemyId || '';
    const src = m.source || '';
    if (src === 'sample' || (!name && !id)) return 'Test Mode source: (no enemy yet — add your API key in the API Keys tab)';
    const kind = (src === 'last_war') ? 'Last war' : 'Upcoming';
    return 'Test Mode source: ' + kind + ': ' + (name || 'faction') + (id ? ', faction id ' + id : '');
  }

  /** Scheduled ranked war in history whose start is still in the future. */
  function pickUpcomingRanked(resp, ownFactionId, nowSec) {
    const now = nowSec || Math.floor(Date.now() / 1000);
    const cands = collectRankedCands(resp, ownFactionId).filter((w) => w.start > now && !(w.end > 0 && w.end <= now));
    cands.sort((a, b) => a.start - b.start);
    return cands[0] || null;
  }

  /** Most recently finished ranked war (end <= now). A scheduled future war is ignored. */
  function pickLastFinished(resp, ownFactionId, nowSec) {
    const now = nowSec || Math.floor(Date.now() / 1000);
    const cands = collectRankedCands(resp, ownFactionId).filter((w) => w.end > 0 && w.end <= now);
    cands.sort((a, b) => (b.end - a.end) || (b.start - a.start));
    return cands[0] || null;
  }

  function formatWarStartTct(sec) {
    const d = new Date(num(sec) * 1000);
    const p = (n) => String(n).padStart(2, '0');
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return days[d.getUTCDay()] + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' TCT';
  }

  /** Status-chip text: Upcoming / Last war / sample (with names) / empty. */
  function formatRosterLabel(meta, opts) {
    const o = opts || {};
    const m = meta || {};
    const n = m.memberCount != null ? Number(m.memberCount) : 0;
    const name = m.factionName || m.enemyName || 'Enemy';
    const src = m.source || '';
    if (src === 'sample' || o.sample) {
      const names = (m.names || o.sampleNames || []).filter(Boolean);
      return 'Sample test roster (' + n + ' members)' + (names.length ? ': ' + names.join(', ') : '');
    }
    if (src === 'upcoming' || src === 'paired' || src === 'upcoming_ranked' || src === 'war') {
      const start = num(m.start);
      const now = o.nowSec || Math.floor(Date.now() / 1000);
      let s = 'Upcoming: ' + name + ' (' + n + ' members)';
      if (start > now) s += ', starts ' + formatWarStartTct(start);
      return s;
    }
    if (src === 'last_war') return 'Last war: ' + name + ' (' + n + ' members)';
    if (n) return name + ' (' + n + ' members)';
    return 'No enemy roster yet';
  }

  /** Torn API error payload -> message or null */
  function apiError(resp) {
    if (resp && resp.error) return 'Torn API error ' + (resp.error.code != null ? resp.error.code : '') + ': ' + (resp.error.error || resp.error.message || 'unknown');
    return null;
  }

  /** Standard Torn chain bonus milestones. */
  const CHAIN_MILESTONES = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
  const OUTSIDE_HIT_MODES = ['milestone', 'always', 'off'];
  const DEFAULT_INSIDE_HIT_TEXT = 'Inside Hit Needed';
  const DEFAULT_OUTSIDE_HIT = { outsideHitMode: 'milestone', milestoneLeadHits: 2, milestoneMin: 10, insideHitText: DEFAULT_INSIDE_HIT_TEXT }; // v1.3.1: within 2 hits

  /** /v2/faction/chain ({chain:{current,max,timeout,cooldown,...}}) or v1 selections=chain -> {current,max,timeout,cooldown,updatedAt} | null */
  function normalizeChain(resp, nowMs) {
    if (!resp) return null;
    const c = resp.chain && typeof resp.chain === 'object' ? resp.chain : (resp.current != null ? resp : null);
    if (!c) return null;
    return { current: num(c.current), max: num(c.max), timeout: num(c.timeout), cooldown: num(c.cooldown), updatedAt: nowMs || Date.now() };
  }

  /** Clamp/normalize the user's outside-hit settings. */
  function outsideHitSettings(st) {
    const s = st || {};
    const mode = OUTSIDE_HIT_MODES.indexOf(s.outsideHitMode) >= 0 ? s.outsideHitMode : DEFAULT_OUTSIDE_HIT.outsideHitMode;
    let lead = Math.floor(Number(s.milestoneLeadHits));
    if (!Number.isFinite(lead) || lead < 1) lead = DEFAULT_OUTSIDE_HIT.milestoneLeadHits;
    let min = Math.floor(Number(s.milestoneMin));
    if (!Number.isFinite(min) || min < 1) min = DEFAULT_OUTSIDE_HIT.milestoneMin;
    const text = String(s.insideHitText || '').trim() || DEFAULT_INSIDE_HIT_TEXT;
    return { outsideHitMode: mode, milestoneLeadHits: lead, milestoneMin: min, insideHitText: text };
  }

  /**
   * Outside-hit guard. 'off' -> inactive; 'always' -> active; 'milestone' -> active only while an
   * active chain is 1..milestoneLeadHits hits short of the next standard milestone >= milestoneMin.
   * nowMs (optional) ages chain.timeout by the time since chain.updatedAt.
   */
  function checkChainMilestoneGuard(chain, settings, nowMs) {
    const st = outsideHitSettings(settings);
    const label = st.insideHitText;
    if (st.outsideHitMode === 'off') return { active: false, reason: 'off' };
    if (st.outsideHitMode === 'always') return { active: true, reason: 'always', label };
    if (!chain || !(num(chain.current) > 0)) return { active: false, reason: 'no_chain' };
    if (num(chain.cooldown) > 0) return { active: false, reason: 'cooldown' };
    if (chain.timeout != null) {
      let left = num(chain.timeout);
      if (nowMs && chain.updatedAt) left -= Math.max(0, (nowMs - chain.updatedAt) / 1000);
      if (!(left > 0)) return { active: false, reason: 'expired' };
    }
    const current = num(chain.current);
    const m = CHAIN_MILESTONES.find((x) => x >= st.milestoneMin && x > current);
    if (!m) return { active: false, reason: 'no_milestone', current };
    const remaining = m - current;
    if (remaining >= 1 && remaining <= st.milestoneLeadHits) return { active: true, reason: 'milestone', current, nextMilestone: m, remaining, label };
    return { active: false, reason: 'out_of_range', current, nextMilestone: m, remaining };
  }

  /**
   * v1.3.1 automatic War Mode. war = pickActiveWar() result (start / end in unix seconds) or an override.
   * Active exactly from START (inclusive) until END; before the start (matchmaking / countdown) it is OFF.
   * Test Mode overrides: always active against the test opponent.
   * Hit call-outs open CALLS_OPEN_LEAD_MIN (15) minutes BEFORE the start and stay open until the end
   * (callsOpen / callsOpenAt); the purple Inside-hit-needed overlays follow `active` (actual start -> end) only.
   * With no war known, calls are not restricted (callsOpen true, callsOpenAt 0).
   * -> { active, reason: 'test'|'active'|'pre_war'|'ended'|'no_war', callsOpen, callsOpenAt (ms), enemyId, enemyName, start, end }
   */
  const CALLS_OPEN_LEAD_MIN = 15;
  function warModeStatus(war, nowMs, opts) {
    const o = opts || {};
    const now = Number(nowMs) || Date.now();
    if (o.testMode) return { active: true, reason: 'test', callsOpen: true, callsOpenAt: 0, enemyId: String(o.testId || ''), enemyName: o.testName || 'Test opponent', start: 0, end: 0 };
    if (!war || !war.enemyId) return { active: false, reason: 'no_war', callsOpen: true, callsOpenAt: 0, enemyId: '', enemyName: '', start: 0, end: 0 };
    const start = num(war.start), end = num(war.end);
    const callsOpenAt = start > 0 ? start * 1000 - CALLS_OPEN_LEAD_MIN * 60000 : 0;
    const base = { enemyId: String(war.enemyId), enemyName: war.enemyName || '', start, end, callsOpenAt };
    if (end > 0 && end * 1000 <= now) return Object.assign({ active: false, reason: 'ended', callsOpen: false }, base);
    if (start > 0 && start * 1000 > now) return Object.assign({ active: false, reason: 'pre_war', callsOpen: now >= callsOpenAt }, base);
    return Object.assign({ active: true, reason: 'active', callsOpen: true }, base); // started (or an override with no start)
  }
  /** "Call-outs open at 14:45 TCT" (Torn City Time = UTC). */
  function callsOpenMessage(ms) {
    const d = new Date(Number(ms) || 0);
    const p = (n) => String(n).padStart(2, '0');
    return 'Call-outs open at ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' TCT';
  }

  return { warModeStatus, CALLS_OPEN_LEAD_MIN, callsOpenMessage, normalizeMember, normalizeRoster, listFactions, enemyFromFactions, warTimes, pickActiveWar, pickLastOpponent, collectRankedCands, pickUpcomingRanked, pickLastFinished, formatWarStartTct, formatRosterLabel, formatRosterTrace, formatTestSourceLine, parseHospitalizedBy, apiError, stripTags,
    CHAIN_MILESTONES, OUTSIDE_HIT_MODES, DEFAULT_OUTSIDE_HIT, DEFAULT_INSIDE_HIT_TEXT, normalizeChain, outsideHitSettings, checkChainMilestoneGuard };
})();
// @@TWF_TORN_CORE_END

if (typeof module !== 'undefined' && module.exports) module.exports = TWFTorn;
