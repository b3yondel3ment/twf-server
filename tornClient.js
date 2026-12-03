'use strict';
/**
 * Torn API v2 client — PUBLIC selections only (Public or Limited key; no faction API access needed).
 * Endpoints used:
 *   GET /v2/key/info                          (verify key, auto-detect faction_id)
 *   GET /v2/faction/wars                      (active ranked / raid / territory war vs us)
 *   GET /v2/faction/rankedwars?limit=20&sort=DESC (upcoming ranked + last finished)
 *   GET /v2/faction/{id}/members?striptags=true   (enemy roster + live hospital status)
 *   v1  /faction/?selections=rankedwars       (fallback for last-war lookup)
 *   GET /v2/faction/chain                     (our live chain; v1 selections=chain fallback)
 */
const TWFTorn = require('./tornShared.js');

class TornClient {
  constructor(opts) {
    const o = opts || {};
    this.key = o.apiKey || '';
    this.base = (o.baseUrl || 'https://api.torn.com').replace(/\/+$/, '');
    this.fetch = o.fetch || ((...a) => fetch(...a));
    this.timeoutMs = o.timeoutMs || 10000;
    this.factionId = o.factionId ? String(o.factionId) : '';
    this.calls = 0;
    this.comment = o.comment || 'TWFWarCallouts';
  }

  async get(pathAndQuery) {
    if (!this.key) throw new Error('TORN_API_KEY not set');
    const sep = pathAndQuery.indexOf('?') === -1 ? '?' : '&';
    const url = this.base + pathAndQuery + sep + 'comment=' + encodeURIComponent(this.comment);
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctl ? setTimeout(() => ctl.abort(), this.timeoutMs) : null;
    this.calls++;
    try {
      const res = await this.fetch(url, { headers: { Authorization: 'ApiKey ' + this.key, Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch (e) { throw new Error('HTTP ' + res.status + ' non-JSON'); }
      const err = TWFTorn.apiError(json);
      if (err) { const e = new Error((res.status && res.status !== 200 ? 'HTTP ' + res.status + ' ' : '') + err); e.torn = json.error; e.status = res.status; throw e; }
      if (res.status && res.status >= 400) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
      return json;
    } finally { if (t) clearTimeout(t); }
  }

  async getV1(pathAndQuery) {
    const sep = pathAndQuery.indexOf('?') === -1 ? '?' : '&';
    return this.get(pathAndQuery + sep + 'key=' + encodeURIComponent(this.key));
  }

  /** Verify key; fills factionId from user.faction_id when not configured. */
  async keyInfo() {
    const j = await this.get('/v2/key/info');
    const info = j.info || {};
    const u = info.user || {};
    const fid = u.faction_id || (u.faction && (u.faction.id || u.faction.faction_id));
    if (!this.factionId && fid) this.factionId = String(fid);
    return { accessLevel: info.access && info.access.level, accessType: info.access && info.access.type, userId: u.id, factionId: this.factionId };
  }

  /**
   * Own faction id for this API key: /v2/faction/basic, then key/info, then /v2/user/faction.
   * Required before picking an enemy (an empty id would treat our own faction as the opponent).
   */
  async ensureFactionId() {
    if (this.factionId) return this.factionId;
    const errs = [];
    try {
      const j = await this.get('/v2/faction/basic');
      const b = j.basic || j;
      const id = (b && (b.id || b.faction_id)) || j.id;
      if (id) { this.factionId = String(id); return this.factionId; }
      errs.push('/faction/basic → no id');
    } catch (e) { errs.push('/faction/basic → ' + e.message); }
    try {
      await this.keyInfo();
      if (this.factionId) return this.factionId;
      errs.push('/key/info → no faction id');
    } catch (e) { errs.push('/key/info → ' + e.message); }
    try {
      const j = await this.get('/v2/user/faction');
      const f = j.faction || {};
      const id = f.id || f.faction_id;
      if (id) { this.factionId = String(id); return this.factionId; }
      errs.push('/user/faction → no id');
    } catch (e) { errs.push('/user/faction → ' + e.message); }
    const e = new Error('Could not resolve own faction id from this API key (' + errs.join('; ') + ')');
    e.trace = errs;
    throw e;
  }

  async activeWar() {
    const j = await this.get('/v2/faction/wars');
    return TWFTorn.pickActiveWar(j, this.factionId, Math.floor(Date.now() / 1000));
  }

  /**
   * v1.7.0 enemy resolution:
   *   1) /v2/faction/wars upcoming or active (including pre_war)
   *   2) rankedwars with a future start
   *   3) last finished rankedwars (end <= now) — a newly scheduled war does not hide this
   *   4) v1 faction?selections=rankedwars last finished
   */
  async resolveEnemy(nowSec) {
    const now = nowSec || Math.floor(Date.now() / 1000);
    const steps = [];
    this.lastTrace = steps;
    await this.ensureFactionId();
    try {
      const war = TWFTorn.pickActiveWar(await this.get('/v2/faction/wars'), this.factionId, now);
      if (war) {
        const src = war.start > now ? 'upcoming' : 'paired';
        steps.push('/faction/wars → ' + (war.enemyName || war.enemyId));
        return Object.assign({ source: src, trace: steps.slice() }, war);
      }
      steps.push('/faction/wars → none');
    } catch (e) { steps.push('/faction/wars → ' + e.message); }
    try {
      const j = await this.get('/v2/faction/rankedwars?limit=20&sort=DESC');
      const up = TWFTorn.pickUpcomingRanked(j, this.factionId, now);
      if (up) { steps.push('rankedwars → ' + (up.enemyName || up.enemyId)); return Object.assign({ source: 'upcoming', trace: steps.slice() }, up); }
      const last = TWFTorn.pickLastFinished(j, this.factionId, now);
      if (last) { steps.push('rankedwars → ' + (last.enemyName || last.enemyId)); return Object.assign({ source: 'last_war', trace: steps.slice() }, last); }
      steps.push('rankedwars → none');
    } catch (e) { steps.push('rankedwars → ' + e.message); }
    try {
      const j = await this.getV1('/faction/?selections=rankedwars');
      const last = TWFTorn.pickLastFinished(j, this.factionId, now);
      if (last) { steps.push('v1 rankedwars → ' + (last.enemyName || last.enemyId)); return Object.assign({ source: 'last_war', trace: steps.slice() }, last); }
      const any = TWFTorn.pickLastOpponent(j, this.factionId);
      if (any && !(any.start > now) && !(any.end > now)) { steps.push('v1 rankedwars → ' + (any.enemyName || any.enemyId)); return Object.assign({ source: 'last_war', trace: steps.slice() }, any); }
      steps.push('v1 rankedwars → none');
    } catch (e) { steps.push('v1 rankedwars → ' + e.message); }
    const e = new Error('No previous war opponent found (' + steps.join('; ') + ')');
    e.trace = steps;
    throw e;
  }

  /** Same as resolveEnemy (kept for older call sites). */
  async lastWarOpponent(nowSec) { return this.resolveEnemy(nowSec); }

  async factionMembers(factionId) {
    const j = await this.get('/v2/faction/' + encodeURIComponent(factionId) + '/members?striptags=true');
    return TWFTorn.normalizeRoster(j);
  }

  /** Our OWN faction's members with their Torn position (Leader, Co-leader, ...). */
  async ownMembers() {
    const j = await this.get('/v2/faction/members?striptags=true');
    return TWFTorn.normalizeRoster(j);
  }

  /** Our faction's live chain: /v2/faction/chain, fallback v1 faction?selections=chain. */
  /** v1.3.0 hospital cap: one player's live status { state, until (unix s), description } straight from the Torn API. */
  async userStatus(userId) {
    const j = await this.get('/v2/user/' + encodeURIComponent(userId) + '/basic?striptags=true');
    const st = (j && j.profile && j.profile.status) || (j && j.status) || (j && j.basic && j.basic.status) || null;
    if (!st || !st.state) throw new Error('no status in Torn response');
    return { state: String(st.state), until: Number(st.until) || 0, description: st.description || '' };
  }

  /**
   * v1.3.1 steal detection: TWF's recent OUTGOING attacks (/v2/faction/attacks, needs a faction-API-access key).
   * Returns [{ id, started (unix s), attackerId, attackerName, attackerFactionId, defenderId, defenderName, result }].
   */
  async factionAttacks(fromSec) {
    const q = '/v2/faction/attacks?filters=outgoing&limit=100&sort=DESC' + (fromSec ? '&from=' + Math.floor(fromSec) : '');
    const j = await this.get(q);
    const list = Array.isArray(j && j.attacks) ? j.attacks : (j && j.attacks && typeof j.attacks === 'object' ? Object.values(j.attacks) : []);
    return list.map((a) => ({
      id: String(a.id || a.code || ''), started: Number(a.started || a.timestamp_started) || 0,
      attackerId: String((a.attacker && a.attacker.id) || a.attacker_id || ''), attackerName: String((a.attacker && a.attacker.name) || a.attacker_name || ''),
      attackerFactionId: String((a.attacker && a.attacker.faction && a.attacker.faction.id) || a.attacker_faction || ''),
      defenderId: String((a.defender && a.defender.id) || a.defender_id || ''), defenderName: String((a.defender && a.defender.name) || a.defender_name || ''),
      result: String(a.result || '')
    })).filter((a) => a.id && a.attackerId && a.defenderId);
  }

  async chain() {
    let err;
    for (const t of [() => this.get('/v2/faction/chain'), () => this.getV1('/faction/?selections=chain')]) {
      try { const c = TWFTorn.normalizeChain(await t(), Date.now()); if (c) return c; } catch (e) { err = e; }
    }
    throw err || new Error('No chain data');
  }

  async factionBasic(factionId) {
    try { const j = await this.get('/v2/faction/' + encodeURIComponent(factionId) + '/basic'); return (j.basic && j.basic.name) || ''; } catch (e) { return ''; }
  }
}

module.exports = { TornClient };
