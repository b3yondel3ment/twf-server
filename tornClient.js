'use strict';
/**
 * Torn API v2 client — PUBLIC selections only (Public or Limited key; no faction API access needed).
 * Endpoints used:
 *   GET /v2/key/info                          (verify key, auto-detect faction_id)
 *   GET /v2/faction/wars                      (active ranked / raid / territory war vs us)
 *   GET /v2/faction/rankedwars?limit=1&sort=DESC  (Test Mode: last war opponent)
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
      try { json = JSON.parse(text); } catch (e) { throw new Error('Torn API returned non-JSON (HTTP ' + res.status + ')'); }
      const err = TWFTorn.apiError(json);
      if (err) { const e = new Error(err); e.torn = json.error; throw e; }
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
    if (!this.factionId && info.user && info.user.faction_id) this.factionId = String(info.user.faction_id);
    return { accessLevel: info.access && info.access.level, accessType: info.access && info.access.type, userId: info.user && info.user.id, factionId: this.factionId };
  }

  async activeWar() {
    const j = await this.get('/v2/faction/wars');
    return TWFTorn.pickActiveWar(j, this.factionId, Math.floor(Date.now() / 1000));
  }

  /** Test Mode: most recent opponent (rankedwars DESC -> faction/wars -> v1 rankedwars). */
  async lastWarOpponent() {
    const errors = [];
    const tries = [
      () => this.get('/v2/faction/rankedwars?limit=1&sort=DESC'),
      () => this.get('/v2/faction/wars'),
      () => this.getV1('/faction/?selections=rankedwars')
    ];
    for (const t of tries) {
      try {
        const j = await t();
        const pick = TWFTorn.pickLastOpponent(j, this.factionId);
        if (pick) return pick;
      } catch (e) { errors.push(e.message); }
    }
    const e = new Error('No previous war opponent found' + (errors.length ? ' (' + errors.join('; ') + ')' : ''));
    throw e;
  }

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
