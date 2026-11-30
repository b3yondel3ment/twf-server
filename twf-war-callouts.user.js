// ==UserScript==
// @name         TWF War Callouts (Torn PDA)
// @namespace    https://www.torn.com/twf-war-callouts
// @version      1.3.1
// @description  TWF (Torn Wrestling Federation) war callout tracker for Torn PDA: reads faction Chat 3.0 for hit calls ("I'm on X", "I got X", "X is mine"), fuzzy-matches the enemy roster, shows CALLED ALREADY / YOUR CALL badges on the war, profile and attack pages, blocks double-calls, auto-clears when the target is hospitalized or after 6 minutes, and gives leaders an ignored/expired call summary. Two modes: Server (shared, default) and Local Chat (standalone). Never attacks, clicks or sends anything for you.
// @author       TWF
// @match        https://www.torn.com/*
// @run-at       document-end
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @connect      *
// @downloadURL  
// @updateURL    
// ==/UserScript==

/*
 * READ-ONLY + USER-INITIATED ONLY:
 *  - Never attacks and never clicks Torn buttons. It sends a faction chat message ONLY when YOU tap a TWF
 *    phone button (profile ☎️ or the chat ☎️ above Send) and the call is confirmed: one tap = one message.
 *  - Only reads the page you already have open and Torn's PUBLIC API (optional key).
 *  - The only thing it can stop is YOUR OWN chat message from sending when it would double-call
 *    a target someone else already called (you get a red popup instead).
 */
(function () {
  'use strict';

  /* =====================================================================================
   * ONE-TIME CONFIG: set once (or install from your server's /twf-war-callouts.user.js link,
   * which bakes serverUrl + factionPasscode in automatically).
   * ===================================================================================== */
  const DEFAULT_CONFIG = {
    serverUrl: '', // @@INJECT_SERVER_URL
    factionPasscode: '', // @@INJECT_PASSCODE
    adminPasscode: '',
    mode: 'server',            // 'server' (shared, default) | 'local' (standalone / testing)
    autoFailover: true,        // server down -> Local Backup automatically, back to server when it returns
    watcherMode: true,         // read faction chat and report calls (everyone on by default)
    pollIntervalSec: 10,
    healthProbeSec: 30,
    failoverAfterFailures: 2,
    heartbeatSec: 5,           // v1.2.3: watcher presence heartbeat (server counts a watcher for ~15 s)
    fallbackMinutes: 6,
    helpTimeoutMinutes: 3,     // Cry for Help disappears permanently after this (or when the target is in Hospital)
    cancelWindowMinutes: 5,
    fuzzyThreshold: 0.62,
    ambiguityMargin: 0.04,
    localApiKey: '',           // optional Public/Limited key for Local Mode (never needed in Server Mode)
    testMode: false,
    blockDuplicateSend: true,
    autocomplete: true,
    myName: '',                // optional override if auto-detect fails
    myId: '',
    chatBoxMatch: 'faction',   // regex matched against chat box header to find the faction tab
    triggerPhrases: null,      // null = defaults from the shared matcher
    suffixTriggers: null,
    clearPhrases: null,
    bailoutPhrases: null,
    helpPhrases: null,         // Cry for Help phrases (null = shared defaults)
    myBattleStats: '',         // "250m", "1.4b": your total; auto-filled from a Limited/Full localApiKey when possible
    tornStatsKey: '',          // optional TornStats key -> faction spy totals ("Spy")
    ffScouterKey: '',          // optional FF Scouter key -> estimates ("FF Scouter est.")
    helpStatFilter: true,      // only show cries for help on targets with LOWER battle stats than mine
    outsideHitMode: 'milestone', // "Inside Hit Needed": 'milestone' (auto near a chain bonus) | 'always' | 'off'
    milestoneLeadHits: 2,      // block outside hits when the next chain bonus is 1..N hits away
    milestoneMin: 10,          // smallest chain milestone to guard (10, 25, 50, 100, 250, ...)
    insideHitText: 'Inside Hit Needed',
    sidebarSide: 'right',      // per-phone: fixed sidebar docked on the 'right' (default) or 'left' edge (never synced)
    deleteRoles: null,         // War Mode ranks allowed to delete anyone's call (null = Leader, Co-leader, Megastars, Matchmaker)
    overlayText: 'CALLED ALREADY \u2014 DO NOT HIT',
    yourCallText: 'YOUR CALL',
    stopBannerPrefix: 'STOP: HIT CALLED BY',
    alreadyCalledText: 'HIT ALREADY CALLED',
    onPopText: 'ON POP',
    sampleTestRoster: ['b3yondel3ment', 'TheGanjFather', 'Johnny', 'JohnnyBravo', 'Dr_Doom', 'xX_Sn1per_Xx']
  };

  const NS = 'twf_war_callouts_v1_';
  const VERSION = '1.3.1';
  const W = typeof window !== 'undefined' ? window : globalThis;

  /* ===================== SHARED CORES (synced from server/*.js by tools/sync-cores.js; do not edit here) ===================== */
  // @@TWF_MATCHER_CORE_START
  const TWFMatcher = (function () {
    const DEFAULT_TRIGGERS = ["i'm on", 'im on', 'i am on', "i'll get", 'ill get', 'i will get', "i'll grab", 'ill grab', 'i will grab',
      "i'll hit", 'ill hit', 'i will hit', "i'll take", 'ill take', 'i will take', 'i got', 'got', 'i have', "i've got", 'ive got',
      'sitting on', 'sit on', 'hitting', 'grabbing', 'taking', 'calling', 'call', 'dibs on', 'dibs', 'on', 'camping', 'claiming', 'claim'];
    const DEFAULT_SUFFIX_TRIGGERS = ['is mine', "'s mine", 'mine', 'is my hit', 'is my target', "'s my hit", "'s my target"];
    const DEFAULT_CLEARS = ['done', 'off', 'cancel', 'drop', 'dropped', 'cleared', 'clear'];
    // Pure bail-outs: cancel my own call, no Cry for Help.
    const DEFAULT_BAILOUTS = ['nevermind', 'never mind', 'nvm', "can't hit", 'cant hit', 'calling off', 'call off', 'cancel', 'dropping', 'drop it',
      'off him', 'off her', 'skip', 'skipping', 'not hitting', 'backing off', 'back off', 'abort', 'aborting', 'someone else take', 'anyone can take',
      'i lost', 'got hosped', 'free', 'all yours'];
    // Cry for Help: releases my call AND asks the faction to jump in (help card + attack link for everyone).
    const DEFAULT_HELPS = ['i need help', 'need help', 'help me', 'send help', 'need an assist', 'need assist', 'need a hand', 'need backup', 'send backup',
      'too strong', "i'm too weak", 'im too weak', 'too weak', "can't beat", 'cant beat', "couldn't beat", 'couldnt beat', 'losing', 'save me',
      'jump in', 'help on', 'help with', 'assist on', 'assist with', 'sos'];
    const DEFAULT_THRESHOLD = 0.62;
    const DEFAULT_MARGIN = 0.04;

    // Words that commonly follow a trigger in casual chat and are never a target name.
    const STOPWORDS = new Set(('a an the it its this that these those them him her he she they me my mine you your yours us our we ' +
      'i im way to too for and or but so now here there now then next one some any all him? who what when where why how ' +
      'gym xan xanax xanny ecstasy ecs edvd edvds refill refills energy nerve life fhc beer drugs drug booze cans can ' +
      'travel trip plane flight mex mexico japan uk cayman canada hawaii swiss argentina uae china sa africa ' +
      'break brb bed sleep work school phone pc lunch dinner food chain bonus hit hits ff war target targets list ' +
      'yes no ok okay yep nope lol lmao haha ty thanks thx np gg wp sure maybe soon later again back first last top ' +
      'pop popping hosp hospital med meds revive revives online offline').split(/\s+/).filter(Boolean));

    const LEET = { '3': 'e', '0': 'o', '4': 'a', '5': 's', '7': 't', '8': 'b', '$': 's', '@': 'a', '9': 'g', '2': 'z', '6': 'g' };

    function cleanChatText(text) {
      return String(text == null ? '' : text)
        .replace(/[\u2018\u2019\u201A\u201B\u2032\u0060\u00B4]/g, "'")
        .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
        .replace(/[\u2013\u2014\u2212]/g, '-')
        .replace(/\u00A0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }

    // Plain normalization: lowercase, drop brackets/punctuation/possessives/leading @, keep digits.
    function basicNorm(s) {
      let t = cleanChatText(s).toLowerCase();
      t = t.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ');
      t = t.replace(/(^|\s)@+/g, '$1');
      t = t.replace(/'s\b/g, '').replace(/s'(\s|$)/g, 's$1');
      t = t.replace(/[^a-z0-9$@]+/g, '');
      return t;
    }

    // Leetspeak variants. '1' is ambiguous (i or l) so it yields both variants.
    function leetVariants(s) {
      const base = basicNorm(s);
      if (!base) return [];
      const mapped = base.replace(/[30457$@8926]/g, (c) => LEET[c] || c);
      const out = new Set([base, mapped.replace(/[^a-z0-9]/g, '')]);
      if (mapped.indexOf('1') !== -1) {
        out.add(mapped.replace(/1/g, 'i').replace(/[^a-z0-9]/g, ''));
        out.add(mapped.replace(/1/g, 'l').replace(/[^a-z0-9]/g, ''));
      }
      out.delete('');
      return Array.from(out);
    }

    // Letters-only form ("Kayla1" -> "kayla"): scored at a discount so "kayla" can't exactly match two twins.
    function looseForm(s) {
      return basicNorm(s).replace(/[30457$@8926]/g, (c) => LEET[c] || c).replace(/1/g, 'i').replace(/[^a-z]/g, '');
    }

    // Split a Torn name into word tokens: camelCase, separators, digit runs.
    function nameTokens(name) {
      const raw = String(name || '');
      const parts = raw.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9$@]+/);
      const toks = new Set();
      for (const p of parts) {
        if (!p) continue;
        for (const v of leetVariants(p)) if (v.length >= 2) toks.add(v);
      }
      // Common Torn prefixes: "The", "Mr", "xX" — also expose the remainder as a token.
      for (const v of leetVariants(raw)) {
        const m = v.match(/^(the|mr|mrs|ms|dr|xx|lil|big|its)(.{3,})$/);
        if (m) toks.add(m[2]);
      }
      return Array.from(toks);
    }

    function damerauLevenshtein(a, b) {
      const n = a.length, m = b.length;
      if (!n) return m;
      if (!m) return n;
      const d = [];
      for (let i = 0; i <= n; i++) { d[i] = [i]; }
      for (let j = 0; j <= m; j++) d[0][j] = j;
      for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1;
          let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
          if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2][j - 2] + 1);
          d[i][j] = v;
        }
      }
      return d[n][m];
    }

    function editSimilarity(a, b) {
      if (!a.length && !b.length) return 1;
      return 1 - damerauLevenshtein(a, b) / Math.max(a.length, b.length);
    }

    // Score one normalized query against one normalized name (both strings, no symbols).
    function scorePair(q, n, tokens) {
      if (!q || !n) return 0;
      if (q === n) return 1;
      let best = 0;
      const ql = q.length;
      if (ql >= 3 && n.startsWith(q)) best = Math.max(best, 0.8 + 0.2 * (ql / n.length));
      if (tokens) {
        for (const t of tokens) {
          if (t === q && ql >= 3) best = Math.max(best, 0.93);
          else if (ql >= 3 && t.startsWith(q)) best = Math.max(best, 0.78 + 0.14 * (ql / t.length));
          else if (ql >= 4 && t.length >= 4) best = Math.max(best, editSimilarity(q, t) * 0.92);
        }
      }
      if (ql >= 4 && n.indexOf(q) > 0) best = Math.max(best, 0.7 + 0.2 * (ql / n.length));
      if (ql >= 3) {
        best = Math.max(best, editSimilarity(q, n));
        if (n.length > ql) best = Math.max(best, editSimilarity(q, n.slice(0, ql)) * 0.88);
      }
      return Math.min(1, best);
    }

    function prepareRoster(roster) {
      return (roster || []).filter((p) => p && p.name).map((p) => ({
        player: p,
        id: String(p.id),
        variants: leetVariants(p.name),
        loose: looseForm(p.name),
        tokens: nameTokens(p.name)
      }));
    }

    /** Score a free-text candidate against every roster member. Returns sorted [{player, score}] */
    function rankCandidates(candidate, roster, opts) {
      const o = opts || {};
      const prepared = Array.isArray(roster) && roster.length && roster[0] && roster[0].variants ? roster : prepareRoster(roster);
      const raw = cleanChatText(candidate);
      const idMatch = raw.match(/^(?:#|xid[:=]?)?(\d{3,9})$/i);
      const qv = leetVariants(raw);
      const out = [];
      if (!qv.length) return out;
      for (const e of prepared) {
        let s = 0;
        if (idMatch && e.id === idMatch[1]) s = 1;
        else if (!idMatch) {
          const plainLen = basicNorm(raw).length;
          if (plainLen < 3) {
            s = qv.some((q) => e.variants.indexOf(q) !== -1) ? 1 : 0;
          } else {
            for (const q of qv) for (const n of e.variants) s = Math.max(s, scorePair(q, n, e.tokens));
            if (e.loose && e.variants.indexOf(e.loose) === -1) for (const q of qv) s = Math.max(s, 0.9 * scorePair(q, e.loose, null));
          }
        }
        if (s > 0) out.push({ player: e.player, score: Math.round(s * 1000) / 1000 });
      }
      out.sort((a, b) => b.score - a.score || String(a.player.name).length - String(b.player.name).length);
      return o.limit ? out.slice(0, o.limit) : out;
    }

    /**
     * Best match with threshold + ambiguity margin.
     * Returns { ok, player, score, ambiguous, suggestions }
     */
    function matchTarget(candidate, roster, opts) {
      const o = opts || {};
      const threshold = typeof o.threshold === 'number' ? o.threshold : DEFAULT_THRESHOLD;
      const margin = typeof o.margin === 'number' ? o.margin : DEFAULT_MARGIN;
      const ranked = rankCandidates(candidate, roster);
      const top = ranked[0];
      const res = { ok: false, player: null, score: top ? top.score : 0, ambiguous: false, suggestions: ranked.slice(0, 5) };
      if (!top || top.score < threshold) return res;
      const second = ranked[1];
      if (second && top.score < 0.97 && top.score - second.score < margin) { res.ambiguous = true; return res; }
      res.ok = true; res.player = top.player;
      return res;
    }

    function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

    // Apostrophe-agnostic, lowercase "trigger form": "I’m on" -> "im on".
    function triggerForm(s) {
      return cleanChatText(s).toLowerCase().replace(/['"]/g, '').trim();
    }

    function phraseList(list, fallback) {
      const src = Array.isArray(list) && list.length ? list : fallback;
      const seen = new Set();
      return src.map(triggerForm).filter((p) => p && !seen.has(p) && seen.add(p)).sort((a, b) => b.length - a.length);
    }

    // Tiny conversational openers allowed before an anchored trigger ("ok im on x", "yo got x").
    const OPENERS = new Set(['ok', 'okay', 'k', 'kk', 'yo', 'hey', 'next', 'now', 'alright', 'aight', 'ight', 'going', 'so', 'and', 'then', 'gonna', 'brb']);
    // Non-player "targets" that make a message casual talk, never a callout.
    const PRONOUNS = new Set(['him', 'her', 'them', 'me', 'us', 'you', 'it', 'someone', 'somebody', 'anyone', 'anybody', 'everyone', 'everybody', 'nobody', 'noone', 'guy', 'dude', 'one', 'this', 'that', 'he', 'she', 'they', 'we', 'i', 'u', 'ya', 'yall', 'who', 'what', 'mine', 'his', 'hers', 'theirs', 'yours', 'ours']);
    // Past-tense / reporting words anywhere in the clause -> not a live call.
    const PAST_WORDS = new Set(['earlier', 'already', 'before', 'yesterday', 'ago', 'was', 'were', 'had', 'did', 'last', 'lastnight', 'tonight', 'tomorrow', 'when', 'if', 'should', 'could', 'would', 'wouldve', 'mad', 'said', 'says', 'told']);
    const HELP_CONNECTORS = new Set(['on', 'with', 'against', 'vs', 'versus', 'for', 'at', 'w', 'to', 'beat', 'hit', 'take', 'the']);
    const QUESTION_OPENERS = /^(who|whos|whose|what|whats|anyone|any1|anybody|someone|somebody|can|could|would|will|does|do|did|is|are|should|where|why|how|which|has|have you)\b/;

    /** Strip leading openers. Returns { text, offset } in trigger-form. */
    function stripOpeners(tf) {
      let t = tf, off = 0;
      for (let guard = 0; guard < 4; guard++) {
        const m = t.match(/^([a-z]+)[\s,!.:-]+/);
        if (!m || !OPENERS.has(m[1])) break;
        off += m[0].length; t = t.slice(m[0].length);
      }
      return { text: t, offset: off };
    }

    /** Anchored prefix trigger at start of message (after openers). Returns { phrase, rest } or null */
    function matchPrefixTrigger(tf, triggers) {
      const o = stripOpeners(tf);
      for (const p of triggers) {
        if (o.text === p) return { phrase: p, rest: '', end: o.offset + p.length };
        if (o.text.startsWith(p) && /[\s,:\-@>]/.test(o.text.charAt(p.length))) return { phrase: p, rest: o.text.slice(p.length), end: o.offset + p.length };
      }
      return null;
    }

    function clauseWords(rest) {
      const clause = rest.split(/[,;.!?]|\s-\s/)[0];
      return clause.split(/\s+/).map((w) => w.replace(/^[@#"]+|["]+$/g, '')).filter(Boolean);
    }

    function windowsFromWords(words) {
      const out = [];
      const ws = words.slice(0, 3);
      for (let k = 1; k <= ws.length; k++) {
        const seg = ws.slice(0, k);
        out.push({ text: seg.join(' '), words: seg });
        if (k > 1) out.push({ text: seg.join(''), words: seg });
      }
      return out;
    }

    /**
     * Torn copy-paste formats: "Name [1234567]", "[1234567]", "...profiles.php?XID=1234567".
     * IDs that are on the active roster become a sentinel word "xid1234567" (deterministic 1.0 match);
     * IDs NOT on the roster are dropped so the plain name text is matched instead.
     */
    const ID_REF_RE = /(?:https?:\/\/\S*?[?&])?\bXID=(\d{4,9})\S*|\[\s*(\d{4,9})\s*\]/gi;
    function substituteIds(text, prepared) {
      const ids = new Set((prepared || []).map((e) => e.id));
      let hit = null;
      const out = String(text).replace(ID_REF_RE, (m, a, b) => {
        const id = a || b;
        if (ids.has(id)) { hit = hit || id; return ' xid' + id + ' '; }
        return ' ';
      }).replace(/\s+/g, ' ').replace(/\s+([,.!?;:])/g, '$1').trim();
      return { text: out, id: hit };
    }

    function sentinelPlayer(words, prepared) {
      for (const w of words) {
        const m = /^xid(\d{4,9})$/i.exec(String(w));
        if (!m) continue;
        const e = prepared.find((x) => x.id === m[1]);
        if (e) return { candidate: w, match: { ok: true, player: e.player, score: 1, ambiguous: false, suggestions: [{ player: e.player, score: 1 }] } };
      }
      return null;
    }

    function isStop(word) {
      return STOPWORDS.has(basicNorm(word));
    }

    function bestFromWindows(windows, roster, opts) {
      const allWords = [];
      for (const w of windows) for (const x of w.words) if (allWords.indexOf(x) === -1) allWords.push(x);
      const exact = sentinelPlayer(allWords, roster);
      if (exact) return exact;
      let best = null;
      for (const w of windows) {
        if (w.words.length === 1 && isStop(w.words[0])) continue;
        if (w.words.every(isStop)) continue;
        const m = matchTarget(w.text, roster, opts);
        const cand = { candidate: w.text, match: m };
        if (!best) { best = cand; continue; }
        const bs = best.match.ok ? best.match.score : -1;
        const cs = m.ok ? m.score : -1;
        if (cs > bs + 0.0001 || (!best.match.ok && !m.ok && m.score > best.match.score)) best = cand;
      }
      return best;
    }

    /** Why a message is casual talk (or null if it may be a callout). */
    function casualReason(tf, words) {
      if (/\?/.test(tf)) return 'question';
      if (QUESTION_OPENERS.test(tf)) return 'question';
      if (words.length > 7) return 'narrative';
      for (const w of words) if (PAST_WORDS.has(w)) return 'past_tense';
      return null;
    }

    function targetWordsFromRest(rest) {
      const words = clauseWords(rest);
      if (!words.length) return { words, reason: 'no_target' };
      if (PRONOUNS.has(basicNorm(words[0]))) return { words, reason: 'pronoun' };
      return { words, reason: null };
    }

    /** Suffix form: "<name> is mine", "<name>'s mine", "<name> mine", "<name> is my hit/target". */
    function matchSuffixTrigger(tf, suffixes) {
      const o = stripOpeners(tf.replace(/[\s!.]+$/, ''));
      for (const sfx of suffixes) {
        if (!o.text.endsWith(' ' + sfx) && !(sfx.startsWith('s ') && o.text.endsWith(sfx))) continue;
        let head = o.text.slice(0, o.text.length - sfx.length).trim();
        if (!head) continue;
        const words = head.split(/\s+/);
        if (words.length > 3) continue;
        return { phrase: sfx, words };
      }
      return null;
    }

    const DEFAULT_SUFFIXES = DEFAULT_SUFFIX_TRIGGERS;

    /**
     * Parse one chat message.
     * settings: { triggerPhrases, suffixTriggers, bailoutPhrases, helpPhrases, clearPhrases, fuzzyThreshold, ambiguityMargin }
     * Returns { type: 'call'|'help'|'bailout'|'clear'|'ambiguous'|'none', target, score, candidate, phrase, reason, suggestions, text }
     */
    function parseMessage(text, roster, settings) {
      const s = settings || {};
      const clean = cleanChatText(text);
      const opts = { threshold: typeof s.fuzzyThreshold === 'number' ? s.fuzzyThreshold : DEFAULT_THRESHOLD, margin: typeof s.ambiguityMargin === 'number' ? s.ambiguityMargin : DEFAULT_MARGIN };
      const prepared = prepareRoster(roster);
      const tf = triggerForm(substituteIds(clean, prepared).text);
      const result = { type: 'none', target: null, score: 0, candidate: null, phrase: null, reason: null, suggestions: [], text: clean };
      if (!tf) return result;
      const triggers = phraseList(s.triggerPhrases, DEFAULT_TRIGGERS);
      const suffixes = phraseList(s.suffixTriggers, DEFAULT_SUFFIXES);
      const clears = phraseList(s.clearPhrases, DEFAULT_CLEARS);
      const allWords = tf.replace(/[^a-z0-9$@\s]/g, ' ').split(/\s+/).filter(Boolean);
      const casual = casualReason(tf, allWords);
      let ambiguousHit = null;

      // 1) Anchored prefix callout: "[opener] <trigger> <name>"
      const pre = matchPrefixTrigger(tf, triggers);
      if (pre && prepared.length) {
        const tw = targetWordsFromRest(pre.rest);
        if (casual) result.reason = casual;
        else if (tw.reason) result.reason = tw.reason;
        else {
          const best = bestFromWindows(windowsFromWords(tw.words), prepared, opts);
          if (best && best.match.ok) {
            return Object.assign(result, { type: 'call', target: best.match.player, score: best.match.score, candidate: best.candidate, phrase: pre.phrase, suggestions: best.match.suggestions });
          }
          if (best && best.match.ambiguous) ambiguousHit = { phrase: pre.phrase, best };
        }
      }

      // 2) Suffix callout: "<name> is mine"
      if (!casual && prepared.length && !result.reason) {
        const suf = matchSuffixTrigger(tf, suffixes);
        if (suf && !PRONOUNS.has(basicNorm(suf.words[0]))) {
          const wins = windowsFromWords(suf.words);
          const last = suf.words[suf.words.length - 1];
          if (/s$/.test(last) && last.length > 3) wins.push({ text: suf.words.slice(0, -1).concat(last.slice(0, -1)).join(''), words: suf.words });
          const best = bestFromWindows(wins, prepared, opts);
          if (best && best.match.ok) {
            return Object.assign(result, { type: 'call', target: best.match.player, score: best.match.score, candidate: best.candidate, phrase: suf.phrase, suggestions: best.match.suggestions });
          }
          if (best && best.match.ambiguous && !ambiguousHit) ambiguousHit = { phrase: suf.phrase, best };
        }
      }

      // 3) Cry for Help ("I need help", "I'm too weak", "need help on Johnny", "too strong - Bob [123]").
      //    Not for questions ("do you need help?") or other people ("he needs help", "you need help").
      if (!/\?/.test(tf) && !QUESTION_OPENERS.test(tf) && allWords.length <= 12) {
        const helps = phraseList(s.helpPhrases, DEFAULT_HELPS);
        for (const h of helps) {
          const re = new RegExp('(^|[^a-z0-9])' + escapeRe(h) + '(?=$|[^a-z0-9])');
          const m = re.exec(tf);
          if (!m) continue;
          const before = tf.slice(0, m.index).trim().split(/\s+/).filter(Boolean);
          const prev = basicNorm(before[before.length - 1] || '');
          if (['he', 'she', 'they', 'you', 'u', 'ya', 'someone', 'somebody', 'anyone', 'anybody', 'who', 'yall', 'we', 'if', 'dont', 'not'].includes(prev)) continue;
          if (before.some((w) => PAST_WORDS.has(w) && w !== 'when')) continue;
          let target = null, score = 0, candidate = null;
          if (prepared.length) {
            const afterTxt = tf.slice(m.index + m[0].length).replace(/^[\s\-:\u2013\u2014>]+/, '');
            let after = clauseWords(afterTxt);
            while (after.length && HELP_CONNECTORS.has(after[0])) after = after.slice(1);
            const beforeW = before.slice(-3);
            const picks = [after, beforeW].filter((w) => w.length && !PRONOUNS.has(basicNorm(w[0])))
              .map((w) => bestFromWindows(windowsFromWords(w), prepared, opts)).filter((x) => x && x.match.ok)
              .sort((x, y) => y.match.score - x.match.score);
            if (picks[0]) { target = picks[0].match.player; score = picks[0].match.score; candidate = picks[0].candidate; }
          }
          return Object.assign(result, { type: 'help', target, score, candidate, phrase: h, reason: null });
        }
      }

      // 3) Caller bail-out ("nevermind", "I'm too weak", "nvm beyond"). Only ever releases the SAME
      //    caller's own recent call(s) — enforced in TWFCallCore.processChatEvent.
      if (!/\?/.test(tf)) {
        const bails = phraseList(s.bailoutPhrases || s.cancelPhrases, DEFAULT_BAILOUTS);
        for (const b of bails) {
          const re = new RegExp('(^|[^a-z0-9])' + escapeRe(b) + '(?=$|[^a-z0-9])');
          const m = re.exec(tf);
          if (!m) continue;
          let target = null, score = 0, candidate = null;
          if (prepared.length) {
            const after = clauseWords(tf.slice(m.index + m[0].length));
            const before = tf.slice(0, m.index).trim().split(/\s+/).filter(Boolean).slice(-3);
            const picks = [after, before].filter((w) => w.length && !PRONOUNS.has(basicNorm(w[0])))
              .map((w) => bestFromWindows(windowsFromWords(w), prepared, opts)).filter((x) => x && x.match.ok)
              .sort((x, y) => y.match.score - x.match.score);
            if (picks[0]) { target = picks[0].match.player; score = picks[0].match.score; candidate = picks[0].candidate; }
          }
          return Object.assign(result, { type: 'bailout', target, score, candidate, phrase: b, reason: null });
        }
      }

      // 4) Clear phrases: "done", "off johnny", "drop", "johnny done"
      if (!/\?/.test(tf)) {
        const o = stripOpeners(tf);
        const firstClear = clears.find((c) => o.text === c || (o.text.startsWith(c) && /[\s,!.]/.test(o.text.charAt(c.length))));
        const endClear = !firstClear && allWords.length <= 3 ? clears.find((c) => tf.replace(/[\s!.]+$/, '').endsWith(' ' + c)) : null;
        if (firstClear || endClear) {
          const c = firstClear || endClear;
          let target = null, score = 0, candidate = null;
          if (prepared.length) {
            const words = firstClear ? clauseWords(o.text.slice(c.length)) : tf.replace(/[\s!.]+$/, '').slice(0, -c.length).trim().split(/\s+/);
            if (words.length && !PRONOUNS.has(basicNorm(words[0]))) {
              const best = bestFromWindows(windowsFromWords(words), prepared, opts);
              if (best && best.match.ok) { target = best.match.player; score = best.match.score; candidate = best.candidate; }
            }
          }
          if (target || allWords.length <= 4) return Object.assign(result, { type: 'clear', target, score, candidate, phrase: c, reason: null });
        }
      }

      if (ambiguousHit) {
        return Object.assign(result, { type: 'ambiguous', candidate: ambiguousHit.best.candidate, phrase: ambiguousHit.phrase, score: ambiguousHit.best.match.score, suggestions: ambiguousHit.best.match.suggestions });
      }
      return result;
    }

    /**
     * Live autocomplete for a chat draft ("ill get bey"): null unless the draft starts with a prefix
     * trigger followed by a space; else { phrase, partial, start, end, suggestions:[{player, score}] }.
     * start/end index into the ORIGINAL draft so the UI can replace the partial name.
     */
    function suggestForDraft(draft, roster, settings) {
      const s = settings || {};
      const original = String(draft == null ? '' : draft);
      const tfChars = [];
      const map = [];
      for (let i = 0; i < original.length; i++) {
        const ch = original[i].replace(/[\u2018\u2019\u201B\u2032`]/, "'");
        if (ch === "'") continue;
        tfChars.push(ch.toLowerCase()); map.push(i);
      }
      const tf = tfChars.join('');
      if (/\?/.test(tf)) return null;
      const pre = matchPrefixTrigger(tf.replace(/^\s+/, ''), phraseList(s.triggerPhrases, DEFAULT_TRIGGERS));
      if (!pre) return null;
      const lead = tf.length - tf.replace(/^\s+/, '').length;
      let k = lead + pre.end;
      if (k >= tf.length || !/\s/.test(tf[k])) return null;
      while (k < tf.length && /\s/.test(tf[k])) k++;
      const start = k < map.length ? map[k] : original.length;
      const partial = original.slice(start).replace(/\s+$/, '');
      const preparedRoster = prepareRoster(roster);
      const idSub = substituteIds(partial, preparedRoster);
      if (idSub.id) {
        const e = preparedRoster.find((x) => x.id === idSub.id);
        return { phrase: pre.phrase, partial, start, end: original.length, suggestions: [{ player: e.player, score: 1 }], exactId: idSub.id };
      }
      const words = partial.split(/\s+/).filter(Boolean);
      if (!words.length || basicNorm(partial).length < 2) return null;
      if (PRONOUNS.has(basicNorm(words[0])) || (words.length === 1 && isStop(words[0]))) return null;
      const floor = Math.min(0.5, typeof s.fuzzyThreshold === 'number' ? s.fuzzyThreshold : DEFAULT_THRESHOLD);
      const ranked = rankCandidates(words.slice(0, 3).join(' '), roster, { limit: s.limit || 5 }).filter((r) => r.score >= floor);
      if (!ranked.length) return null;
      return { phrase: pre.phrase, partial, start, end: original.length, suggestions: ranked };
    }

    return {
      DEFAULT_TRIGGERS, DEFAULT_SUFFIX_TRIGGERS, DEFAULT_BAILOUTS, DEFAULT_HELPS, DEFAULT_CLEARS, DEFAULT_THRESHOLD, DEFAULT_MARGIN, STOPWORDS,
      cleanChatText, basicNorm, leetVariants, nameTokens, damerauLevenshtein, editSimilarity,
      rankCandidates, matchTarget, parseMessage, suggestForDraft, prepareRoster, triggerForm, substituteIds
    };
  })();
  // @@TWF_MATCHER_CORE_END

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

    /** /v2/faction/wars -> active (or upcoming) war vs us: {type, warId, enemyId, enemyName, start, end} | null */
    function pickActiveWar(resp, ownFactionId, nowSec) {
      const own = String(ownFactionId || '');
      const now = nowSec || Math.floor(Date.now() / 1000);
      const wars = (resp && resp.wars) || {};
      const pools = [];
      if (wars.ranked) pools.push(['ranked', wars.ranked]);
      for (const r of wars.raids || []) pools.push(['raid', r]);
      for (const t of wars.territory || []) pools.push(['territory', t]);
      for (const [type, w] of pools) {
        if (!w || !Array.isArray(w.factions)) continue;
        const ended = w.end && w.end > 0 && w.end <= now;
        if (ended) continue;
        const enemy = w.factions.find((f) => String(f.id) !== own) || null;
        if (!enemy) continue;
        return { type, warId: w.war_id || w.id || 0, enemyId: String(enemy.id), enemyName: enemy.name || '', start: num(w.start), end: num(w.end) };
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

    return { warModeStatus, CALLS_OPEN_LEAD_MIN, callsOpenMessage, normalizeMember, normalizeRoster, pickActiveWar, pickLastOpponent, parseHospitalizedBy, apiError, stripTags,
      CHAIN_MILESTONES, OUTSIDE_HIT_MODES, DEFAULT_OUTSIDE_HIT, DEFAULT_INSIDE_HIT_TEXT, normalizeChain, outsideHitSettings, checkChainMilestoneGuard };
  })();
  // @@TWF_TORN_CORE_END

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
  /* ======================================================================================================================== */

  /* ------------------------------ HTTP bridge (Torn PDA first) ------------------------------ */
  function normalizeHttpResult(r) {
    if (r == null) return { status: 0, text: '' };
    if (typeof r === 'string') return { status: 200, text: r };
    const status = Number(r.status != null ? r.status : (r.statusCode != null ? r.statusCode : 200)) || 0;
    let text = r.responseText != null ? r.responseText : (r.body != null ? r.body : (r.data != null ? r.data : ''));
    if (typeof text !== 'string') { try { text = JSON.stringify(text); } catch (e) { text = String(text); } }
    return { status, text };
  }

  function withTimeout(p, ms) {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
  }

  const Http = {
    timeoutMs: 12000,
    transport() {
      if (typeof W.PDA_httpGet === 'function') return 'pda';
      if (typeof GM_xmlhttpRequest === 'function' || (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function')) return 'gm';
      return 'fetch';
    },
    async request(method, url, headers, body) {
      const h = Object.assign({}, headers || {});
      const payload = body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
      if (payload !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
      const pdaFn = { GET: W.PDA_httpGet, POST: W.PDA_httpPost, PUT: W.PDA_httpPut, DELETE: W.PDA_httpDelete }[method];
      if (typeof pdaFn === 'function') {
        const r = method === 'GET' || method === 'DELETE' ? pdaFn(url, h) : pdaFn(url, h, payload || '');
        return normalizeHttpResult(await withTimeout(Promise.resolve(r), this.timeoutMs));
      }
      if (method === 'PUT' && typeof W.PDA_httpPost === 'function') {
        // Older PDA builds without PUT: tunnel through POST (server honours X-HTTP-Method-Override).
        h['X-HTTP-Method-Override'] = 'PUT';
        return normalizeHttpResult(await withTimeout(Promise.resolve(W.PDA_httpPost(url, h, payload || '')), this.timeoutMs));
      }
      const gmx = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function' ? GM.xmlHttpRequest.bind(GM) : null);
      if (gmx) {
        return withTimeout(new Promise((resolve, reject) => {
          gmx({ method, url, headers: h, data: payload, timeout: this.timeoutMs, onload: (r) => resolve(normalizeHttpResult(r)), onerror: () => reject(new Error('network')), ontimeout: () => reject(new Error('timeout')) });
        }), this.timeoutMs + 1000);
      }
      const res = await withTimeout(fetch(url, { method, headers: h, body: payload }), this.timeoutMs);
      return { status: res.status, text: await res.text() };
    },
    async json(method, url, headers, body) {
      const r = await this.request(method, url, headers, body);
      let data = null;
      try { data = r.text ? JSON.parse(r.text) : null; } catch (e) { data = null; }
      return { status: r.status, data };
    }
  };

  /* ------------------------------ Storage (PDA_storage -> localStorage) ------------------------------ */
  const Store = {
    cache: {},
    backend: 'memory',
    pda() {
      const s = W.PDA_storage;
      if (!s) return null;
      const get = s.getItem || s.get || s.read;
      const set = s.setItem || s.set || s.write;
      if (typeof get !== 'function' || typeof set !== 'function') return null;
      const del = s.removeItem || s.remove || s.delete;
      return { get: (k) => get.call(s, k), set: (k, v) => set.call(s, k, v), del: (k) => (typeof del === 'function' ? del.call(s, k) : set.call(s, k, '')) };
    },
    ls() { try { const l = W.localStorage; if (l) l.getItem('__twf_probe'); return l || null; } catch (e) { return null; } },
    async init(keys) {
      const p = this.pda();
      const ls = this.ls();
      this.backend = p ? 'pda_storage' : (ls ? 'localStorage' : 'memory');
      for (const k of keys) {
        let raw = null;
        if (p) { try { raw = await Promise.resolve(p.get(NS + k)); } catch (e) { raw = null; } }
        if ((raw == null || raw === '') && ls) { try { raw = ls.getItem(NS + k); } catch (e) { raw = null; } }
        if (raw != null && raw !== '') { try { this.cache[k] = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { /* skip bad value */ } }
      }
    },
    get(k, d) { return Object.prototype.hasOwnProperty.call(this.cache, k) ? this.cache[k] : d; },
    set(k, v) {
      this.cache[k] = v;
      const s = JSON.stringify(v);
      const p = this.pda();
      if (p) { try { Promise.resolve(p.set(NS + k, s)).catch(() => {}); } catch (e) { /* ignore */ } }
      const ls = this.ls();
      if (ls) { try { ls.setItem(NS + k, s); } catch (e) { /* quota */ } }
    },
    del(k) {
      delete this.cache[k];
      const p = this.pda(); if (p) { try { Promise.resolve(p.del(NS + k)).catch(() => {}); } catch (e) { /* ignore */ } }
      const ls = this.ls(); if (ls) { try { ls.removeItem(NS + k); } catch (e) { /* ignore */ } }
    }
  };

  /* ------------------------------ Config ------------------------------ */
  const PHRASE_KEYS = ['triggerPhrases', 'suffixTriggers', 'clearPhrases', 'bailoutPhrases', 'helpPhrases'];
  const SHARED_KEYS = PHRASE_KEYS.concat(['overlayText', 'yourCallText', 'stopBannerPrefix', 'alreadyCalledText', 'onPopText', 'fallbackMinutes', 'helpTimeoutMinutes', 'cancelWindowMinutes', 'fuzzyThreshold', 'ambiguityMargin', 'pollIntervalSec', 'sampleTestRoster', 'deleteRoles', 'outsideHitMode', 'milestoneLeadHits', 'milestoneMin', 'insideHitText']);
  const Config = {
    user: {},
    server: {},
    load() { this.user = Store.get('config', {}) || {}; this.server = Store.get('server_settings', {}) || {}; },
    save() { Store.set('config', this.user); },
    get(k) {
      if (Object.prototype.hasOwnProperty.call(this.user, k) && this.user[k] !== '' && this.user[k] != null) return this.user[k];
      return DEFAULT_CONFIG[k];
    },
    /** Effective matcher/overlay settings: server-synced values win while connected in Server Mode. */
    effective(useServer) {
      const e = {};
      for (const k of SHARED_KEYS) {
        const sv = this.server[k];
        e[k] = useServer && sv != null ? sv : this.get(k);
      }
      e.testMode = useServer && this.server.testMode != null ? !!this.server.testMode : !!this.get('testMode');
      for (const k of PHRASE_KEYS) if (!Array.isArray(e[k]) || !e[k].length) e[k] = null;
      e.triggerPhrases = e.triggerPhrases || TWFMatcher.DEFAULT_TRIGGERS;
      e.suffixTriggers = e.suffixTriggers || TWFMatcher.DEFAULT_SUFFIX_TRIGGERS;
      e.clearPhrases = e.clearPhrases || TWFMatcher.DEFAULT_CLEARS;
      e.bailoutPhrases = e.bailoutPhrases || TWFMatcher.DEFAULT_BAILOUTS;
      e.helpPhrases = e.helpPhrases || TWFMatcher.DEFAULT_HELPS;
      e.deleteRoles = Array.isArray(e.deleteRoles) && e.deleteRoles.length ? e.deleteRoles : TWFCallCore.DEFAULT_DELETE_ROLES;
      for (const k of ['fallbackMinutes', 'helpTimeoutMinutes', 'cancelWindowMinutes', 'fuzzyThreshold', 'ambiguityMargin', 'pollIntervalSec']) e[k] = Number(e[k]);
      if (!(e.helpTimeoutMinutes > 0)) e.helpTimeoutMinutes = 3;
      Object.assign(e, TWFTorn.outsideHitSettings(e));
      // v1.3.0 server-owned settings (pushed through /api/state): hit call cooldown = call-off debounce; hospital cap
      const hc = useServer && this.server.hitCallCooldownSec != null ? this.server.hitCallCooldownSec : this.user.hitCallCooldownSec;
      e.hitCallCooldownSec = Number.isFinite(Number(hc)) && hc !== '' && hc != null ? Number(hc) : TWFCallCore.HIT_CALL_COOLDOWN_DEFAULT_SEC;
      const cap = useServer && this.server.hospitalCapMinutes != null ? Number(this.server.hospitalCapMinutes) : TWFCallCore.HOSPITAL_CAP_MIN;
      e.hospitalCapMinutes = cap > 0 ? cap : TWFCallCore.HOSPITAL_CAP_MIN;
      const sr = useServer && this.server.statRatioMax != null ? this.server.statRatioMax : this.user.statRatioMax;
      e.statRatioMax = Number(sr) >= 1 ? Number(sr) : TWFCallCore.STAT_RATIO_DEFAULT;
      return e;
    }
  };

  function uid() {
    let id = Store.get('watcher_id', '');
    if (!id) { id = 'w' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); Store.set('watcher_id', id); }
    return id;
  }

  /* ------------------------------ Who am I ------------------------------ */
  const Me = {
    id: '', name: '', position: '',
    detect(doc) {
      const d = doc || (typeof document !== 'undefined' ? document : null);
      if (Config.get('myId')) this.id = String(Config.get('myId'));
      if (Config.get('myName')) this.name = String(Config.get('myName'));
      if (d && (!this.id || !this.name)) {
        try {
          const el = d.getElementById('torn-user');
          if (el && el.value) { const j = JSON.parse(el.value); this.id = this.id || String(j.id || ''); this.name = this.name || String(j.playername || j.name || ''); }
        } catch (e) { /* ignore */ }
        try {
          const a = d.querySelector('#sidebarroot a[href*="profiles.php?XID="], #sidebar a[href*="profiles.php?XID="]');
          if (a) { const m = a.getAttribute('href').match(/XID=(\d+)/); if (m) this.id = this.id || m[1]; this.name = this.name || (a.textContent || '').trim(); }
        } catch (e) { /* ignore */ }
      }
      const saved = Store.get('me', null);
      if (saved) { this.id = this.id || saved.id || ''; this.name = this.name || saved.name || ''; }
      if (this.id || this.name) Store.set('me', { id: this.id, name: this.name });
      return this;
    },
    is(id, name) {
      if (this.id && id) return String(id) === this.id;
      return !!name && !!this.name && String(name).toLowerCase() === this.name.toLowerCase();
    }
  };

  /* ------------------------------ Local Torn API (Local Mode / Test Mode only) ------------------------------ */
  /* ------------------------------ Battle stats (Cry for Help filter) ------------------------------ */
  /** "250m" | "1.4b" | "850k" | "500,000,000" | 1.2e9 -> number (0 when unreadable). */
  function parseStatNumber(v) {
    if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    const t = String(v == null ? '' : v).trim().toLowerCase().replace(/[,_\s]/g, '').replace(/^bs[:=]?/, '');
    const m = t.match(/^(\d+(?:\.\d+)?|\.\d+)(k|m|b|t|q)?$/);
    if (!m) return 0;
    const mult = { k: 1e3, m: 1e6, b: 1e9, t: 1e12, q: 1e15 }[m[2]] || 1;
    const n = Math.round(parseFloat(m[1]) * mult);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  /** 1400000000 -> "1.4B", 250000000 -> "250M", 850000 -> "850K". */
  function formatStatNumber(n) {
    n = Number(n) || 0;
    if (n <= 0) return '?';
    const units = [[1e15, 'Q'], [1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [d, u] of units) if (n >= d) { const x = n / d; return (x >= 100 ? Math.round(x) : Math.round(x * 10) / 10).toString().replace(/\.0$/, '') + u; }
    return String(Math.round(n));
  }
  /**
   * Matt's rule: a Cry for Help only shows when the target is WEAKER than me.
   * Returns { visible, reason: 'ok'|'filter_off'|'higher_stats'|'no_my_stats'|'unknown_enemy_stats', label }
   */
  function shouldShowHelp(help, myStats, enemyStatInfo, filterEnabled) {
    const me = Number(myStats) || 0;
    const en = enemyStatInfo && Number(enemyStatInfo.total) > 0 ? Number(enemyStatInfo.total) : 0;
    const src = enemyStatInfo && enemyStatInfo.source ? (/^spy$/i.test(enemyStatInfo.source) ? 'Spy' : (/ff/i.test(enemyStatInfo.source) ? 'Est.' : enemyStatInfo.source)) : '';
    const cmp = en && me ? (src ? src + ' ' : '') + formatStatNumber(en) + ' vs your ' + formatStatNumber(me) : '';
    if (!filterEnabled) return { visible: true, reason: 'filter_off', label: cmp || 'Stat filter off' };
    if (me <= 0) return { visible: false, reason: 'no_my_stats', label: 'Set your battle stats in Settings' };
    if (en <= 0) return { visible: false, reason: 'unknown_enemy_stats', label: 'Enemy stats unknown (add a TornStats / FF Scouter key)' };
    if (en >= me) return { visible: false, reason: 'higher_stats', label: cmp };
    return { visible: true, reason: 'ok', label: cmp };
  }

  /** Per-target battle stat cache (1h TTL); sources: help card spy/test value, TornStats, FF Scouter, values on the page. */
  const STAT_TTL = 3600000;
  const StatCache = {
    get(id) { const all = Store.get('stat_cache', {}) || {}; const x = all[String(id)]; return x && Date.now() - (x.at || 0) < STAT_TTL && x.total > 0 ? x : null; },
    put(id, total, source) {
      const n = parseStatNumber(total); if (!n) return null;
      const all = Store.get('stat_cache', {}) || {};
      const cut = Date.now() - STAT_TTL;
      for (const k of Object.keys(all)) if ((all[k].at || 0) < cut) delete all[k];
      all[String(id)] = { total: n, source: source || 'Page', at: Date.now() };
      Store.set('stat_cache', all); return all[String(id)];
    }
  };
  /** Read battle-stat estimates other scripts (FF Scouter / TornTools / PDA) already rendered next to an enemy link. Never invents values. */
  function scrapePageStats(doc) {
    const out = [];
    for (const a of (doc || document).querySelectorAll('a[href*="profiles.php?XID="]')) {
      if (a.closest('.twf-ui, #chatRoot')) continue;
      const id = xidFromHref(a.getAttribute('href'));
      const row = a.closest('li, tr, [class*="table-row"], [class*="member-row"]');
      if (!id || !row) continue;
      const n = row.querySelector('[data-bs-estimate], [data-ffscouter-bs], [class*="ff-scouter"], [class*="ffscouter"], [class*="bs-estimate"], [class*="battle-stat"]');
      if (!n) continue;
      const raw = n.getAttribute('data-bs-estimate') || n.getAttribute('data-ffscouter-bs') || (String(n.textContent || '').match(/(\d[\d.,]*\s*[kmbtq]?)\s*$/i) || [])[1];
      const v = parseStatNumber(raw);
      if (v) out.push({ id, total: v });
    }
    return out;
  }

  const LocalTorn = {
    async get(path) {
      const key = Config.get('localApiKey');
      if (!key) throw new Error('no local API key');
      const url = 'https://api.torn.com' + path + (path.indexOf('?') === -1 ? '?' : '&') + 'key=' + encodeURIComponent(key) + '&comment=TWFWarCallouts';
      const r = await Http.json('GET', url, {});
      if (!r.data) throw new Error('Torn API HTTP ' + r.status);
      const err = TWFTorn.apiError(r.data);
      if (err) throw new Error(err);
      return r.data;
    },
    /** My Torn faction position ("Leader", "Co-leader", ...) from my own key; '' if unknown. */
    async myPosition() {
      try { const j = await this.get('/v2/user/faction'); const f = j.faction || {}; if (f.position) return String(f.position); } catch (e) { /* fall through */ }
      try { const j = await this.get('/user/?selections=profile'); return String((j.faction && j.faction.position) || ''); } catch (e) { return ''; }
    },
    /** TWF's live chain (/v2/faction/chain, fallback v1 faction?selections=chain) -> {current,max,timeout,cooldown,updatedAt}. */
    async chain() {
      let err = null;
      for (const p of ['/v2/faction/chain', '/faction/?selections=chain']) {
        try { const c = TWFTorn.normalizeChain(await this.get(p), Date.now()); if (c) return c; } catch (e) { err = e; }
      }
      throw err || new Error('no chain data');
    },
    /** My total battle stats (needs a Limited/Full key; silently 0 otherwise). */
    async myBattleStats() {
      try {
        const j = await this.get('/v2/user/battlestats');
        const b = j.battlestats || j;
        const val = (x) => (x && typeof x === 'object' ? Number(x.value) || 0 : Number(x) || 0);
        const total = Number(b.total) || ['strength', 'defense', 'speed', 'dexterity'].reduce((a, k) => a + val(b[k]), 0);
        if (total > 0) return total;
      } catch (e) { /* public key / no permission: ignore */ }
      try {
        const j = await this.get('/user/?selections=battlestats');
        const total = ['strength', 'defense', 'speed', 'dexterity'].reduce((a, k) => a + (Number(j[k]) || 0), 0);
        return total > 0 ? total : 0;
      } catch (e) { return 0; }
    },
    async ownFactionId() {
      const cached = Store.get('own_faction_id', '');
      if (cached) return cached;
      const j = await this.get('/v2/key/info');
      const u = (j.info && j.info.user) || {};
      if (u.id && !Me.id) Me.id = String(u.id);
      const fid = u.faction_id ? String(u.faction_id) : '';
      if (fid) Store.set('own_faction_id', fid);
      return fid;
    },
    async activeWar() { const fid = await this.ownFactionId(); return TWFTorn.pickActiveWar(await this.get('/v2/faction/wars'), fid, Math.floor(Date.now() / 1000)); },
    /** Test Mode: last war opponent (rankedwars DESC -> faction/wars -> v1 rankedwars). */
    async lastWarOpponent() {
      const fid = await this.ownFactionId();
      const tries = ['/v2/faction/rankedwars?limit=1&sort=DESC', '/v2/faction/wars', '/faction/?selections=rankedwars'];
      const errs = [];
      for (const t of tries) {
        try { const pick = TWFTorn.pickLastOpponent(await this.get(t), fid); if (pick) return pick; } catch (e) { errs.push(e.message); }
      }
      throw new Error('No previous war opponent found ' + errs.join('; '));
    },
    async members(fid) { return TWFTorn.normalizeRoster(await this.get('/v2/faction/' + encodeURIComponent(fid) + '/members?striptags=true')); }
  };

  /* ------------------------------ DOM roster (war page) ------------------------------ */
  function parseStatusText(t, nowSec) {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    let state = 'Unknown';
    if (/hosp/i.test(s)) state = 'Hospital';
    else if (/okay/i.test(s)) state = 'Okay';
    else if (/travel/i.test(s)) state = 'Traveling';
    else if (/abroad/i.test(s)) state = 'Abroad';
    else if (/federal/i.test(s)) state = 'Federal';
    else if (/jail/i.test(s)) state = 'Jail';
    let until = 0;
    const m = s.match(/(?:(\d{1,2}):)?(\d{1,2}):(\d{2})/);
    if (state === 'Hospital' && m) until = (nowSec || Math.floor(Date.now() / 1000)) + (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    return { state, until };
  }

  const UI_EXCLUDE = '#chatRoot, .twf-ui, #sidebarroot, #sidebar, header, #header-root, .twf-ac';

  /** Enemy rows on Torn's ranked/raid/territory war list -> roster entries [{id,name,state,until}]. */
  function parseWarDomRoster(doc) {
    const d = doc || document;
    const out = new Map();
    const nowSec = Math.floor(Date.now() / 1000);
    for (const a of d.querySelectorAll('a[href*="profiles.php?XID="]')) {
      if (a.closest(UI_EXCLUDE)) continue;
      const row = a.closest('li, tr');
      if (!row) continue;
      const enemyCtx = /enemy/i.test(String(row.className || '')) || !!row.closest('[class*="enemy"]');
      if (!enemyCtx) continue;
      const m = (a.getAttribute('href') || '').match(/XID=(\d+)/);
      if (!m) continue;
      const name = (a.textContent || a.getAttribute('title') || '').replace(/\s*\[\d+\]\s*$/, '').trim();
      if (!name || out.has(m[1])) continue;
      const stEl = row.querySelector('[class*="status"]');
      const st = parseStatusText(stEl ? stEl.textContent : row.textContent, nowSec);
      out.set(m[1], { id: m[1], name, state: st.state, until: st.until, description: stEl ? String(stEl.textContent || '').trim() : '', source: 'dom' });
    }
    return Array.from(out.values());
  }

  /* ------------------------------ Chat 3.0 extraction ------------------------------ */
  /**
   * Torn chat DOM, Chat 3.1 (2026) first, Chat 2.0 kept for backward compatibility.
   *  3.1: #chatRoot [id^="faction-"] > header___ + list___ > box___ { a.sender___ , p.message___ } + textarea.textarea___
   *  2.0: chat-box-header / chat-box-body / chat-box-message__box / chat-box-message__message
   */
  const CHAT_TEXT_SEL = '[class*="chat-box-message__message"], [class*="message__message"], [class*="message__text"], [class*="message___"]';
  const CHAT_SENDER_SEL = '[class*="sender___"], [class*="message__sender"], [class*="chat-box-message__sender"], [class*="sender"]';
  const CHAT_BOX_SEL = '[class*="chat-box-message__box"], [class*="message__box"]';
  const CHAT_HEADER_SEL = '[class*="header___"], [class*="chat-box-header"], [class*="header"]';
  /** Own-bubble class check on the readable part of each class (hashed suffix after ___ ignored). */
  function isSelfClass(classes) {
    return String(classes || '').split(/\s+/).filter(Boolean).some((tok) => {
      const p = tok.replace(/_{3}.*$/, '');
      return /(^|[-_])(self|own|mine|me|right|outgoing)([-_]|$)/i.test(p) || /(Self|Own|Mine|Outgoing)$/.test(p) || /^(is|my)?(self|own|mine|outgoing)/i.test(p);
    });
  }
  const ChatDom = {
    root(doc) { const d = doc || document; return d.getElementById('chatRoot') || d.querySelector('[id^="chatRoot"], [class*="chat-app__"], [class*="chatRoot"]'); },
    matchRe() { try { return new RegExp(Config.get('chatBoxMatch') || 'faction', 'i'); } catch (e) { return /faction/i; } },
    labelOf(box) {
      const header = Array.from(box.querySelectorAll('[class*="chat-box-header__name"], ' + CHAT_HEADER_SEL)).find((h) => !h.querySelector('textarea, [contenteditable="true"]'));
      const data = Array.from(box.attributes || []).filter((x) => /^data-/.test(x.name)).map((x) => x.value).join(' ');
      return [(header && header.textContent) || '', box.id || '', String(box.className || ''), data, box.getAttribute('title') || ''].join(' ');
    },
    factionBoxes(root) {
      if (!root) return [];
      const re = ChatDom.matchRe();
      const boxes = new Set();
      // Chat 3.1: the faction window carries id="faction-<id>" (or id="faction")
      for (const n of root.querySelectorAll('[id^="faction-"], [id="faction"], [id^="Faction-"]')) {
        if (!/^faction(-\d+)?$/i.test(n.id) || !re.test(n.id + ' ' + ChatDom.labelOf(n))) continue;
        if (n.querySelector('textarea, [contenteditable="true"], ' + CHAT_TEXT_SEL) || n.children.length) boxes.add(n);
      }
      // Any chat panel with a text input whose header / id / data-* matches chatBoxMatch
      for (const inp of root.querySelectorAll('textarea, [contenteditable="true"]')) {
        let box = inp.parentElement;
        while (box && box !== root) {
          const hdr = Array.from(box.querySelectorAll(CHAT_HEADER_SEL)).some((h) => !h.contains(inp));
          if (hdr || /^faction/i.test(box.id || '')) break;
          box = box.parentElement;
        }
        if (box && box !== root && re.test(ChatDom.labelOf(box))) boxes.add(box);
      }
      // Chat 2.0
      for (const b of root.querySelectorAll('[class*="chat-box-body"], [class*="chatBoxBody"], [class*="chat-box__body"]')) {
        let box = b.parentElement;
        for (let i = 0; i < 4 && box && box !== root && !box.querySelector('[class*="chat-box-header"], [class*="header"]'); i++) box = box.parentElement;
        box = box && box !== root ? box : b.parentElement;
        if (box && box !== root && re.test(ChatDom.labelOf(box))) boxes.add(box);
      }
      const list = Array.from(boxes);
      return list.filter((bx) => !list.some((o) => o !== bx && o.contains(bx))); // outermost only, no double scans
    },
    /** Walk up from a message text node to its single-message wrapper. */
    containerOf(textEl, box, all) {
      const legacy = textEl.closest(CHAT_BOX_SEL);
      if (legacy && box.contains(legacy) && legacy !== box) return legacy;
      let best = textEl.parentElement || textEl;
      let node = textEl.parentElement;
      for (let i = 0; i < 3 && node && node !== box; i++) {
        if (all.filter((t) => node.contains(t)).length > 1 || node.querySelector('textarea, [contenteditable="true"]')) break;
        best = node;
        if (node.querySelector('a[href*="XID="], ' + CHAT_SENDER_SEL)) break;
        node = node.parentElement;
      }
      return best;
    },
    /** Messages in one chat box: [{el, key, messageId, callerId, callerName, text, self}] */
    messages(box) {
      const out = [];
      let texts = Array.from(box.querySelectorAll(CHAT_TEXT_SEL)).filter((t) => !t.closest('.twf-ui') && !/sender/i.test(String(t.className || '')));
      texts = texts.filter((t) => !texts.some((o) => o !== t && t.contains(o)));
      let pairs = texts.map((t) => ({ el: ChatDom.containerOf(t, box, texts), textEl: t }));
      if (!pairs.length) {
        let els = Array.from(box.querySelectorAll(CHAT_BOX_SEL));
        if (!els.length) els = Array.from(box.querySelectorAll('[class*="chat-box-body"] > div, [class*="chat-box-body"] > * > div'));
        els = els.filter((el) => !els.some((o) => o !== el && el.contains(o)));
        pairs = els.map((el) => ({ el, textEl: null }));
      }
      const seen = new Set();
      let last = null;
      for (const { el, textEl } of pairs) {
        if (seen.has(el)) continue; seen.add(el);
        const link = el.querySelector('a[href*="XID="]');
        const senderEl = Array.from(el.querySelectorAll(CHAT_SENDER_SEL)).find((x) => x !== textEl && !(textEl && x.contains(textEl))) || link;
        let callerId = '', callerName = '';
        if (link) { const m = (link.getAttribute('href') || '').match(/XID=(\d+)/i); if (m) callerId = m[1]; }
        if (senderEl) callerName = String(senderEl.textContent || '').replace(/[:\s]+$/, '').trim();
        const cls = [el, el.parentElement, textEl].filter(Boolean).map((x) => String(x.className || '')).join(' ');
        let self = isSelfClass(cls) || /^you$/i.test(callerName) || (!!Me.id && callerId === String(Me.id));
        if (!callerId && !callerName && !self && last && !last.self) { callerId = last.callerId; callerName = last.callerName; }
        if (self && (/^you$/i.test(callerName) || (!callerId && !callerName))) {
          callerId = Me.id ? String(Me.id) : callerId;
          callerName = Me.name || Config.get('myName') || 'You';
        }
        let text = String((textEl ? textEl.textContent : el.textContent) || '');
        if (!textEl) { const nm = senderEl ? String(senderEl.textContent || '').trim() : ''; if (nm && text.trim().indexOf(nm) === 0) text = text.trim().slice(nm.length); }
        text = text.replace(/^\s*:\s*/, '').trim();
        if (!text) continue;
        const messageId = el.getAttribute('data-id') || el.getAttribute('data-message-id') || el.id || '';
        const rec = { el, messageId, callerId, callerName, text, self, key: messageId || ((callerId || callerName) + '|' + text) };
        out.push(rec); last = rec;
      }
      return out;
    },
    input(box) { return box ? box.querySelector('textarea, [contenteditable="true"]') : null; }
  };

  /** v1.2.3: GET /api/watchers poll + open watcher-names list refresh (heartbeat ~5 s, server TTL 15 s). */
  const WATCHERS_POLL_MS = 5000;
  /** v1.3.0: chat + Call Log scan range = last 30 messages OR last 5 minutes, whichever catches more. */
  const SCAN_LAST_MSGS = 30, SCAN_LAST_MIN = 5;

  /* ------------------------------ Engine: exactly 2 modes + auto-failover ------------------------------ */
  function createEngine(deps) {
    const d = Object.assign({ http: Http, now: () => Date.now(), onChange: () => {} }, deps || {});
    const E = {
      mode: Config.get('mode') === 'local' ? 'local' : 'server',
      backup: false,                 // Server Mode only: true = "Server Offline · Local Backup"
      failCount: 0,
      lastProbe: 0,
      lastPoll: 0,
      serverOffset: 0,
      serverCache: Store.get('server_cache', null),                    // partition: server_cache
      localState: TWFCallCore.ensureState(Store.get('local_state', null)), // partition: local_state (Local Mode only)
      backupState: TWFCallCore.newState(),                              // partition: backup_state (failover only)
      backupQueue: [],
      pending: [],
      apiRoster: [], apiRosterAt: 0, apiWar: null,
      localChain: null, chainAt: 0,
      domRoster: [],
      testRosterMeta: null,
      chatLive: false,
      watcherId: uid(),
      watchersInfo: null,           // { count, names:[{name,id,chatLive}], at } from the server (live only)
      modeInfo: null, modeAt: 0,    // server's call mode ('auto'|'manual') + when we last heard it (local clock)
      lastError: ''
    };

    E.hasServer = () => !!Config.get('serverUrl');
    E.isServer = () => E.mode === 'server' && !E.backup && E.hasServer();
    E.settings = () => Config.effective(E.mode === 'server' && E.hasServer());
    E.serverNow = () => d.now() + E.serverOffset;
    E.headers = () => ({ 'X-TWF-Passcode': Config.get('factionPasscode') || '' });
    E.adminHeaders = () => Object.assign(E.headers(), { 'X-TWF-Admin': Config.get('adminPasscode') || '' });
    E.url = (p) => String(Config.get('serverUrl') || '').replace(/\/+$/, '') + p;
    // Local Mode (or Server Mode with no URL configured yet) -> local_state; failover -> backup_state.
    E.localStore = () => (E.mode === 'local' || !E.hasServer() ? E.localState : E.backupState);

    function sampleRoster() {
      return (E.settings().sampleTestRoster || []).map((n, i) => ({ id: String(9000001 + i), name: String(n), state: 'Okay', until: 0, source: 'sample' }));
    }

    /** Roster for matching: server roster (Server Mode) + local API roster + war-page DOM [+ sample in Test Mode w/o key]. */
    E.roster = function () {
      const map = new Map();
      if (E.mode === 'server' && E.serverCache && Array.isArray(E.serverCache.roster)) for (const p of E.serverCache.roster) map.set(String(p.id), p);
      for (const p of E.apiRoster) map.set(String(p.id), p);
      for (const p of E.domRoster) {
        const ex = map.get(String(p.id));
        map.set(String(p.id), ex ? Object.assign({}, ex, { state: p.state !== 'Unknown' ? p.state : ex.state, until: p.state === 'Hospital' ? (p.until || ex.until) : (p.state === 'Unknown' ? ex.until : 0) }) : p);
      }
      if (!map.size && E.settings().testMode && !Config.get('localApiKey')) for (const p of sampleRoster()) map.set(p.id, p);
      return Array.from(map.values());
    };

    E.rosterLabel = function () {
      const st = E.settings();
      if (E.mode === 'server' && E.serverCache && !E.backup) {
        const t = E.serverCache.testRoster, rm = E.serverCache.rosterMeta || {};
        if (E.serverCache.testMode && t) return 'Test Mode: ' + (t.factionName || 'Sample test roster') + ' (' + (rm.memberCount || t.memberCount || 0) + ' members)';
        if (rm.memberCount) return (rm.factionName || 'Enemy') + ' (' + rm.memberCount + ' members)';
      }
      if (st.testMode) {
        if (E.testRosterMeta) return 'Test Mode: ' + E.testRosterMeta.factionName + ' (' + E.testRosterMeta.memberCount + ' members)';
        if (!Config.get('localApiKey')) return 'Test Mode: Sample test roster (' + sampleRoster().length + ' members)';
        return 'Test Mode: loading last war opponent\u2026';
      }
      const n = E.roster().length;
      return n ? 'Enemy roster (' + n + ' members' + (E.domRoster.length ? ', from war page' : '') + ')' : 'No enemy roster yet (open the war page)';
    };

    E.meta = function () {
      return {
        mode: E.mode, backup: E.backup, server: E.isServer(), chatLive: E.chatLive,
        label: E.mode === 'local' ? 'Local' : (!E.hasServer() ? 'Local (no server URL set)' : (E.backup ? 'Server Offline \u00b7 Local Backup' : 'Server')),
        rosterLabel: E.rosterLabel(), lastError: E.lastError, settings: E.settings(), me: { id: Me.id, name: Me.name }
      };
    };

    /** Single source of truth for renderers, whatever the mode. */
    E.view = function () {
      if (E.isServer() && E.serverCache) {
        const now = E.serverNow(), sc = E.serverCache;
        const calls = (sc.calls || []).filter((c) => c.expiresAt > now - 15000).map((c) => Object.assign({}, c, { remainingSec: Math.max(0, Math.round((c.expiresAt - now) / 1000)) }));
        const helps = (sc.helps || []).filter((h) => h.expiresAt > now).map((h) => Object.assign({}, h, { remainingSec: Math.max(0, Math.round((h.expiresAt - now) / 1000)) }));
        return { calls, log: sc.log || [], summary: sc.summary || [], steals: sc.steals || [], helps, watchers: E.watcherCount(), watcherNames: E.watcherNames(), callMode: E.callMode(), meta: E.meta() };
      }
      const s = TWFCallCore.snapshot(E.localStore(), d.now(), E.settings());
      return { calls: s.calls, log: s.log, summary: s.summary, steals: s.steals || [], helps: s.helps || [], watchers: E.chatLive ? 1 : 0, watcherNames: [], callMode: E.callMode(), meta: E.meta() };
    };

    E.activeCallFor = function (targetId) { return E.view().calls.find((c) => String(c.targetId) === String(targetId)) || null; };

    function persistLocal() {
      if (E.mode === 'local' || !E.hasServer()) Store.set('local_state', E.localState);
      else if (E.backup) Store.set('backup_state', { state: E.backupState, queue: E.backupQueue });
    }

    /* ---- Server Mode polling + failover ---- */
    /* ---- Call Log (v1.2.3): server keeps the whole war's log; we merge pages newest-first ---- */
    E.logMap = new Map(); E.logWar = null; E.logHasMore = false; E.logLoading = false;
    E.mergeCallLog = function (page) {
      if (!page || !Array.isArray(page.entries)) return;
      if (E.logWar !== null && (page.warKey || '') !== E.logWar) { E.logMap = new Map(); E.logHasMore = false; }
      if (E.logWar === null || !E.logMap.size) E.logHasMore = !!page.hasMore;
      E.logWar = page.warKey || '';
      if (!page.entries.length && !page.total) E.logMap = new Map();
      for (const e of page.entries) if (e && e.id != null) E.logMap.set(Number(e.id), { id: Number(e.id), at: e.at, type: e.type, callerId: e.callerId || '', callerName: e.callerName || '', targetId: e.targetId || '', targetName: e.targetName || '' });
    };
    /** Full Call Log, newest first (events only: caller, target, target ID, type, time). */
    E.callLog = function () {
      if (E.mode === 'local' || !E.hasServer()) return TWFCallCore.callLogPage(E.localStore(), { limit: 500 }).entries.concat(E.localOlder || []);
      return Array.from(E.logMap.values()).filter((e) => TWFCallCore.HIT_EVENT_TYPES.indexOf(e.type) < 0).sort((a, b) => b.id - a.id); // v1.3.1: no hit entries
    };
    E.callLogHasMore = function () {
      if (E.mode === 'local' || !E.hasServer()) { const all = E.localStore().callLog || []; return all.length > 500 + (E.localOlder || []).length; }
      return E.logHasMore;
    };
    E.callLogLatestId = function () { const l = E.callLog(); return l.length ? l[0].id : 0; };
    /** Older page: GET /api/calllog?before=<oldest id> (server) or the next slice of local state. */
    E.loadOlderLog = async function () {
      const list = E.callLog();
      const oldest = list.length ? list[list.length - 1].id : 0;
      if (E.mode === 'local' || !E.hasServer()) {
        const pg = TWFCallCore.callLogPage(E.localStore(), { before: oldest, limit: 200 });
        E.localOlder = (E.localOlder || []).concat(pg.entries); d.onChange(); return pg;
      }
      if (!E.isServer() || E.logLoading || !E.logHasMore) return null;
      E.logLoading = true;
      try {
        const r = await d.http.json('GET', E.url('/api/calllog?before=' + encodeURIComponent(oldest) + '&limit=200'), E.headers());
        if (r.status === 200 && r.data && r.data.ok) { E.mergeCallLog(Object.assign({}, r.data, { entries: r.data.entries })); E.logHasMore = !!r.data.hasMore; d.onChange(); return r.data; }
      } catch (e) { /* next try */ } finally { E.logLoading = false; }
      return null;
    };

    E.applyServerState = function (data) {
      E.serverCache = data;
      E.applyWatchers(data);
      if (data.callLog) E.mergeCallLog(data.callLog);
      if (data.serverTime) E.serverOffset = data.serverTime - d.now();
      if (data.settings) { Config.server = data.settings; Store.set('server_settings', data.settings); }
      Store.set('server_cache', data);
    };

    function noteFailure(msg) {
      E.failCount++; E.lastError = msg;
      if (Config.get('autoFailover') && E.failCount >= Number(Config.get('failoverAfterFailures') || 2)) E.enterBackup();
    }

    E.poll = async function () {
      if (E.mode !== 'server' || !E.hasServer()) return false;
      if (E.backup) return E.probe();
      E.lastPoll = d.now();
      try {
        const r = await d.http.json('GET', E.url('/api/state'), E.headers());
        if (r.status === 200 && r.data && r.data.ok) {
          E.failCount = 0; E.lastError = ''; E.applyServerState(r.data);
          if (E.pending.length) { const q = E.pending.splice(0); d.http.json('POST', E.url('/api/chat-event'), E.headers(), { events: q }).catch(() => {}); }
          if (E.stealQueue && E.stealQueue.length) { const q = E.stealQueue.splice(0); for (const ev of q) d.http.json('POST', E.url('/api/steal'), E.headers(), ev).catch(() => {}); }
          d.onChange(); return true;
        }
        if (r.status === 401) { E.lastError = 'Wrong faction passcode'; E.failCount = 0; d.onChange(); return false; }
        if (r.status === 0 || r.status >= 500) throw new Error('HTTP ' + r.status);
        E.lastError = 'Server HTTP ' + r.status; d.onChange(); return false;
      } catch (e) {
        E.modeAt = 0; // fail safe: Manual Mode until the server answers again
        noteFailure('Server unreachable (' + e.message + ')');
        d.onChange(); return false;
      }
    };

    E.enterBackup = function () {
      if (E.backup || E.mode !== 'server') return;
      E.backup = true; E.lastProbe = d.now();
      // Seed with the last known server calls so overlays never blink off; same ids, so no duplicates.
      E.backupState = TWFCallCore.newState();
      if (E.serverCache && Array.isArray(E.serverCache.calls)) {
        E.backupState.calls = E.serverCache.calls.map((c) => Object.assign({}, c, { fromServer: true, expiresAt: c.expiresAt - E.serverOffset, createdAt: c.createdAt - E.serverOffset, messageTs: c.messageTs - E.serverOffset }));
      }
      E.backupQueue = E.pending.splice(0);
      persistLocal();
      d.onChange();
    };

    E.probe = async function () {
      E.lastProbe = d.now();
      try {
        const r = await d.http.json('GET', E.url('/health'), {});
        if (r.status === 200 && r.data && r.data.ok) { await E.exitBackup(); return true; }
      } catch (e) { /* still down */ }
      d.onChange();
      return false;
    };

    E.exitBackup = async function () {
      const windowMs = E.settings().fallbackMinutes * 60000;
      const queue = E.backupQueue.filter((ev) => d.now() - ev.ts < windowMs);
      E.backup = false; E.failCount = 0; E.lastError = '';
      if (queue.length) {
        // Replay chat seen while the server was down; the server dedupes (fingerprint + first-come-first-served).
        try { await d.http.json('POST', E.url('/api/chat-event'), E.headers(), { events: queue }); } catch (e) { /* best effort */ }
      }
      for (const c of E.backupClaims || []) { try { await d.http.json('POST', E.url('/api/claim'), E.headers(), c); } catch (e) { /* best effort */ } }
      for (const ev of E.stealQueue || []) { try { await d.http.json('POST', E.url('/api/steal'), E.headers(), ev); } catch (e) { /* best effort */ } }
      E.stealQueue = [];
      for (const b of E.backupHelps || []) { try { await d.http.json('POST', E.url('/api/help'), E.headers(), b); } catch (e) { /* best effort */ } }
      E.backupHelps = [];
      E.backupState = TWFCallCore.newState(); E.backupQueue = []; E.backupClaims = [];
      Store.del('backup_state');
      await E.poll();
    };

    /* ---- chat events ---- */
    E.clientMatch = function (text) {
      const p = TWFMatcher.parseMessage(text, E.roster(), E.settings());
      return { parsed: p, clientMatch: p.target ? { type: p.type, targetId: p.target.id, targetName: p.target.name, score: p.score } : null };
    };

    E.onChatMessage = async function (msg) {
      const ev = { text: msg.text, callerId: msg.callerId || '', callerName: msg.callerName || '', ts: msg.ts || E.serverNow(), messageId: msg.messageId || '', watcherId: E.watcherId };
      const cm = E.clientMatch(ev.text);
      // Server re-parses with its own roster; locally-unmatched chatter is never sent (keeps traffic tiny).
      if (cm.parsed.type === 'none' && !msg.force) return { result: 'ignored', parsed: cm.parsed };
      // Manual Mode (TWFCallCore.MANUAL_MODE: <= 1 watcher / no watcher data 60 s+ / server unreachable): chat calls never register.
      if (cm.parsed.type === 'call' && E.isManual()) return { result: 'blocked_manual', parsed: cm.parsed };
      if (cm.parsed.type === 'call' && E.warMode().callsOpen === false) return { result: 'calls_not_open', parsed: cm.parsed }; // pre-window / war over
      if (E.isServer()) {
        const body = Object.assign({}, ev, { clientMatch: cm.clientMatch });
        try {
          const r = await d.http.json('POST', E.url('/api/chat-event'), E.headers(), body);
          if (r.status === 0 || r.status >= 500) throw new Error('HTTP ' + r.status);
          E.failCount = 0;
          E.poll();
          return Object.assign({ parsed: cm.parsed }, r.data || { result: 'error' });
        } catch (e) {
          noteFailure('Server unreachable (' + e.message + ')');
          if (!E.backup) { E.pending.push(body); if (E.pending.length > 50) E.pending.shift(); return { result: 'queued', parsed: cm.parsed }; }
        }
      }
      ev.ts = msg.ts || d.now();
      const res = TWFCallCore.processChatEvent(E.localStore(), Object.assign({}, ev, { parsed: cm.parsed }), E.roster(), d.now(), E.settings());
      if (E.backup) { E.backupQueue.push(Object.assign({}, ev, { ts: ev.ts + E.serverOffset, clientMatch: cm.clientMatch })); if (E.backupQueue.length > 200) E.backupQueue.shift(); }
      persistLocal(); d.onChange();
      return Object.assign({ parsed: cm.parsed }, res);
    };

    /** Watcher presence heartbeat (every ~5 s while Watcher Mode is on). watcher:false drops this device at once. */
    E.heartbeat = async function () {
      if (!E.isServer()) return;
      const on = !!Config.get('watcherMode');
      try {
        const r = await d.http.json('POST', E.url('/api/watcher-heartbeat'), E.headers(), { watcherId: E.watcherId, name: Me.name, id: Me.id, chatLive: E.chatLive, watcher: on });
        if (r && r.status === 200 && r.data) E.applyWatchers(r.data);
      } catch (e) { /* poll handles failover */ }
    };

    /** Store a live watcher count / names / call mode from any server response that carries them. */
    E.applyWatchers = function (data) {
      if (!data || typeof data.watchers !== 'number') return;
      E.watchersInfo = { count: data.watchers, names: Array.isArray(data.watcherNames) ? data.watcherNames : (E.watchersInfo ? E.watchersInfo.names : []), at: d.now() };
      if (data.mode === 'manual' || data.mode === 'auto') { E.modeInfo = { mode: data.mode, reason: data.modeReason || '', lastWatcherDataAt: data.lastWatcherDataAt || 0 }; E.modeAt = d.now(); }
      d.onChange();
    };

    /** GET /api/watchers: live count + Torn names + call mode (polled every WATCHERS_POLL_MS = 5 s; the client fail-safe trips after 60 s without an answer). */
    E.refreshWatchers = async function () {
      if (!E.isServer()) return null;
      E.lastWatchersPoll = d.now();
      try {
        const r = await d.http.json('GET', E.url('/api/watchers'), E.headers());
        if (r.status === 200 && r.data && r.data.ok) { E.applyWatchers(r.data); return r.data; }
        throw new Error('HTTP ' + r.status);
      } catch (e) { E.modeAt = 0; d.onChange(); return null; }
    };

    /** Explicit release: Watcher Mode turned off on this device -> the server drops us from the count immediately. */
    E.watcherOff = async function () {
      if (!E.isServer()) return null;
      try {
        const r = await d.http.json('POST', E.url('/api/watcher/off'), E.headers(), { watcherId: E.watcherId });
        if (r && r.status === 200 && r.data) E.applyWatchers(r.data);
        return r && r.data;
      } catch (e) { return null; }
    };

    /** pagehide / beforeunload: navigator.sendBeacon (headers aren't possible, so the passcode rides in the body). */
    E.beaconOff = function (nav) {
      if (E.mode !== 'server' || !E.hasServer() || !Config.get('watcherMode')) return false;
      const body = JSON.stringify({ watcherId: E.watcherId, passcode: Config.get('factionPasscode') || '' });
      const n = nav || (typeof navigator !== 'undefined' ? navigator : null);
      try {
        if (n && typeof n.sendBeacon === 'function') return n.sendBeacon(E.url('/api/watcher/off'), new Blob([body], { type: 'text/plain;charset=UTF-8' }));
      } catch (e) { /* fall through */ }
      try { d.http.json('POST', E.url('/api/watcher/off'), E.headers(), { watcherId: E.watcherId }).catch(() => {}); } catch (e) { /* */ }
      return false;
    };

    /** v1.2.4: 'live' (Server Mode, reachable) | 'none' (Local Mode / no server URL) | 'offline' (Server Offline · Local Backup). */
    E.watcherStatus = function () {
      if (E.mode !== 'server' || !E.hasServer()) return 'none';
      return E.backup ? 'offline' : 'live';
    };
    E.watcherCount = function () {
      if (E.isServer()) return E.watchersInfo ? E.watchersInfo.count : ((E.serverCache && E.serverCache.watchers) || 0);
      return E.chatLive ? 1 : 0;
    };
    E.watcherNames = function () { return E.watchersInfo ? E.watchersInfo.names : ((E.serverCache && E.serverCache.watcherNames) || []); };

    /**
     * Automatic Manual Mode (v1.2.3). The server decides ('manual' when 0 or 1 watcher is online, or no watcher data for 60 s+;
     * back to 'auto' after >= 2 fresh watchers hold for 3 s). Client fail-safe: no live server answer for 60 s+, or the
     * server is unreachable (Local Backup) -> Manual. Same 60 s threshold as the server. Local Mode (no server) never shows Manual Mode.
     */
    E.MANUAL_STALE_MS = TWFCallCore.MANUAL_MODE.STALE_SEC * 1000; // shared constant (server uses the same)
    E.callMode = function () {
      if (E.mode !== 'server' || !E.hasServer()) return { mode: 'auto', reason: '', local: true };
      if (Config.server && Config.server.autoManualMode === false) return { mode: 'auto', reason: '', disabled: true };
      if (E.backup) return { mode: 'manual', reason: 'server unreachable', failSafe: true };
      if (!E.modeInfo || !E.modeAt || d.now() - E.modeAt >= E.MANUAL_STALE_MS) return { mode: 'manual', reason: 'no server data ' + TWFCallCore.MANUAL_MODE.STALE_SEC + 's+', failSafe: true };
      return { mode: E.modeInfo.mode, reason: E.modeInfo.mode === 'manual' ? (E.modeInfo.reason || 'few watchers') : '' };
    };
    E.isManual = () => E.callMode().mode === 'manual';

    /** War Mode officer (Leader / Co-leader / Megastars / Matchmaker, verified by Torn) or admin passcode holder. */
    /** "Hit call cooldown time" editors: Matchmaker, Leader, Co-leader, Megastar, TWF Champion (case-insensitive). Server re-checks. */
    E.canEditCooldown = function () {
      if (E.isServer() && E.serverCache) {
        if (Config.get('adminPasscode')) return true;
        if (Me.id && (E.serverCache.cooldownEditorIds || []).map(String).indexOf(String(Me.id)) !== -1) return true;
      }
      return TWFCallCore.roleAllowed(Me.position || Store.get('my_position', ''), TWFCallCore.COOLDOWN_EDIT_ROLES);
    };
    E.saveHitCallCooldown = async function (seconds) {
      const sec = Number(seconds);
      if (!Number.isFinite(sec) || sec < 0 || sec > 10) return { ok: false, error: 'bad_value' };
      if (!E.canEditCooldown()) return { ok: false, error: 'not_allowed' };
      if (!E.isServer()) { Config.user.hitCallCooldownSec = sec; Config.save(); return { ok: true, hitCallCooldownSec: sec }; }
      const r = await Http.json('PUT', E.url('/api/settings/hit-call-cooldown'), E.adminHeaders(), { actorId: Me.id || '', actorName: Me.name || '', seconds: sec }).catch((e) => ({ status: 0, data: { error: e.message } }));
      if (r.status === 200 && r.data && r.data.ok) { await E.poll(); return { ok: true, hitCallCooldownSec: r.data.hitCallCooldownSec }; }
      return { ok: false, error: (r.data && r.data.error) || ('http_' + r.status) };
    };
    E.saveStatRatio = async function (ratio) {
      const v = Number(ratio);
      if (!Number.isFinite(v) || v < 1 || v > 50) return { ok: false, error: 'bad_value' };
      if (!E.canEditCooldown()) return { ok: false, error: 'not_allowed' };
      if (!E.isServer()) { Config.user.statRatioMax = v; Config.save(); return { ok: true, statRatioMax: v }; }
      const r = await Http.json('PUT', E.url('/api/settings/stat-ratio'), E.adminHeaders(), { actorId: Me.id || '', actorName: Me.name || '', ratio: v }).catch((e) => ({ status: 0, data: { error: e.message } }));
      if (r.status === 200 && r.data && r.data.ok) { await E.poll(); return { ok: true, statRatioMax: r.data.statRatioMax }; }
      return { ok: false, error: (r.data && r.data.error) || ('http_' + r.status) };
    };
    E.isOfficer = function () {
      if (E.isServer() && E.serverCache) {
        if (Config.get('adminPasscode')) return true;
        return !!Me.id && (E.serverCache.authorizedDeleterIds || []).map(String).indexOf(String(Me.id)) !== -1;
      }
      return TWFCallCore.roleAllowed(Me.position || Store.get('my_position', ''), E.settings().deleteRoles);
    };
    /** Can I delete/clear this call? mine | Test Mode | officer */
    E.canDelete = function (call) { return Me.is(call.callerId, call.callerName) || !!E.settings().testMode || E.isOfficer(); };

    E.action = async function (callId, action) {
      if (E.isServer()) {
        let denied = false;
        try {
          const r = await d.http.json('POST', E.url('/api/calls/' + encodeURIComponent(callId) + '/action'), Config.get('adminPasscode') ? E.adminHeaders() : E.headers(), { action, actorId: Me.id, actorName: Me.name || Config.get('myName') });
          if (r.status === 403) { denied = true; if (UI_REF) UI_REF.toast('Only ' + ((r.data && r.data.callerName) || 'the caller') + ' can clear this call'); }
        } catch (e) { E.lastError = e.message; }
        const ok = await E.poll();
        return denied ? false : ok;
      }
      const r = TWFCallCore.actOnCall(E.localStore(), callId, action, { id: Me.id, name: Me.name || Config.get('myName') }, d.now(), { testMode: !!E.settings().testMode, officer: E.isOfficer(), settings: E.settings() });
      if (!r.ok && r.error === 'not_caller' && UI_REF) UI_REF.toast('Only ' + r.callerName + ' can clear this call');
      persistLocal(); d.onChange();
      return r.ok;
    };

    /**
     * One claim path for the Dibs buttons (profile / war row), the panel's Call Target box and the Test tab.
     * Server Mode: POST /api/claim (409 = someone won the race -> conflict for the red popup).
     * Local Mode / Offline Backup: TWFCallCore.claim on the local store. Same list everyone sees.
     * Returns { ok, call } | { ok: false, conflict } | { ok: false, error }
     */
    E.claim = async function (target, text, source, stats) {
      const bs = stats || {};
      const wmc = E.warMode();
      if (wmc && wmc.callsOpen === false && !(target && E.activeCallFor(target.id))) return { ok: false, notOpen: true, error: 'calls_not_open', message: wmc.reason === 'ended' ? 'War is over: call-outs are closed' : 'Call-outs open at ' + fmtClock(wmc.callsOpenAt), callsOpenAt: wmc.callsOpenAt };
      if (!target || target.id == null) return { ok: false, error: 'no_target' };
      if (!Me.id && !Me.name) return { ok: false, error: 'unknown_me' };
      const existing = E.activeCallFor(target.id);
      if (existing && !Me.is(existing.callerId, existing.callerName)) return { ok: false, conflict: Object.assign({}, existing, { remainingSec: Math.max(0, Math.round((existing.expiresAt - E.serverNow()) / 1000)) }) };
      if (existing) return { ok: true, call: existing, already: true };
      if (E.isServer()) {
        try {
          const r = await d.http.json('POST', E.url('/api/claim'), E.headers(), { targetId: String(target.id), targetName: target.name, callerId: Me.id, callerName: Me.name, text: text || '', source: source || 'button', callerStats: bs.callerStats || 0, targetStats: bs.targetStats || 0 });
          if (r.status === 0 || r.status >= 500) throw new Error('HTTP ' + r.status);
          if (r.status === 409) { E.poll(); return { ok: false, conflict: r.data && r.data.conflict }; }
          if (r.status === 422 && r.data && r.data.error === 'calls_not_open') return { ok: false, notOpen: true, error: 'calls_not_open', message: r.data.callsOpenAt ? 'Call-outs open at ' + fmtClock(r.data.callsOpenAt) : (r.data.message || 'Call-outs are closed'), callsOpenAt: r.data.callsOpenAt };
          if (r.status === 422 && r.data && r.data.error === 'opponent_too_strong') return { ok: false, tooStrong: true, error: 'opponent_too_strong', message: r.data.message || TWFCallCore.OPPONENT_TOO_STRONG, ratio: r.data.ratio, maxRatio: r.data.maxRatio };
          if (r.status === 422 && r.data && r.data.error === 'call_out_too_early') return { ok: false, tooEarly: true, error: 'call_out_too_early', message: r.data.message || TWFCallCore.CALL_OUT_TOO_EARLY, remainingSec: r.data.remainingSec };
          if (r.status === 200 && r.data && r.data.call) {
            // optimistic: show YOUR CALL right away, the next poll confirms
            if (E.serverCache) { E.serverCache.calls = (E.serverCache.calls || []).filter((c) => c.id !== r.data.call.id).concat([r.data.call]); }
            d.onChange(); E.poll();
            return { ok: true, call: r.data.call };
          }
          return { ok: false, error: 'HTTP ' + r.status };
        } catch (e) {
          noteFailure('Server unreachable (' + e.message + ')');
          if (!E.backup) return { ok: false, error: 'server_unreachable' };
        }
      }
      const r = TWFCallCore.claim(E.localStore(), { targetId: String(target.id), targetName: target.name, callerId: Me.id, callerName: Me.name, ts: d.now(), text: text || '', source: source || 'button', callerStats: bs.callerStats || 0, targetStats: bs.targetStats || 0 }, E.roster(), d.now(), E.settings());
      if (r.result === 'opponent_too_strong') return { ok: false, tooStrong: true, error: 'opponent_too_strong', message: r.message, ratio: r.ratio, maxRatio: r.maxRatio };
      if (r.result === 'call_out_too_early') return { ok: false, tooEarly: true, error: 'call_out_too_early', message: r.message, remainingSec: r.remainingSec };
      if (E.backup && r.result === 'created') E.backupClaims = (E.backupClaims || []).concat([{ targetId: String(target.id), targetName: target.name, callerId: Me.id, callerName: Me.name, text: text || '' }]);
      persistLocal(); d.onChange();
      if (r.result === 'call_out_too_early') return { ok: false, tooEarly: true, error: 'call_out_too_early', message: r.message, remainingSec: r.remainingSec };
      if (r.result === 'opponent_too_strong') return { ok: false, tooStrong: true, error: 'opponent_too_strong', message: r.message, ratio: r.ratio, maxRatio: r.maxRatio };
      return r.result === 'conflict' ? { ok: false, conflict: r.conflict } : { ok: true, call: r.call };
    };

    /**
     * Hit steal: I pressed "Start fight" on a target someone else called. Server Mode -> POST /api/steal;
     * Local Mode -> local store; Offline Backup -> local store + queued for resend when the server returns.
     * Deduped per (callId, me) on this device too, so double taps never double-count.
     */
    E.stealSent = {};
    E.stealQueue = [];
    E.recordSteal = async function (call) {
      if (!call) return { result: 'invalid' };
      const ev = { callId: call.id || call.callId || '', targetId: String(call.targetId), targetName: call.targetName || '', originalCallerId: call.callerId || '', originalCallerName: call.callerName || '', thiefId: Me.id ? String(Me.id) : '', thiefName: Me.name || Config.get('myName') || 'You', ts: d.now() };
      if (Me.is(ev.originalCallerId, ev.originalCallerName)) return { result: 'self' };
      const key = (ev.callId || ev.targetId) + '|' + (ev.thiefId || ev.thiefName.toLowerCase());
      if (E.stealSent[key]) return { result: 'duplicate' };
      E.stealSent[key] = d.now();
      if (E.isServer()) {
        try {
          const r = await d.http.json('POST', E.url('/api/steal'), E.headers(), ev);
          if (r.status === 0 || r.status >= 500) throw new Error('HTTP ' + r.status);
          E.poll();
          return (r.data && { result: r.data.result, steal: r.data.steal }) || { result: 'error' };
        } catch (e) {
          noteFailure('Server unreachable (' + e.message + ')');
          E.stealQueue.push(ev);
          if (!E.backup) return { result: 'queued' };
        }
      } else if (E.backup) E.stealQueue.push(ev);
      const r = TWFCallCore.recordSteal(E.localStore(), ev, d.now());
      persistLocal(); d.onChange();
      return { result: r.result, steal: r.steal };
    };

    /* ---- Cry for Help ---- */
    E.backupHelps = [];
    /** req = { targetId?, targetName?, callId?, text?, source: 'button'|'chat', targetBattleStats? } -> { ok, result, help } */
    E.requestHelp = async function (req) {
      const q = Object.assign({ source: 'button' }, req || {});
      if (!Me.id && !Me.name && !Config.get('myName')) return { ok: false, result: 'unknown_me' };
      const body = { targetId: q.targetId ? String(q.targetId) : '', targetName: q.targetName || '', callId: q.callId || '', requesterId: Me.id ? String(Me.id) : '', requesterName: Me.name || Config.get('myName'), text: q.text || '', source: q.source === 'chat' ? 'chat' : 'button' };
      if (E.settings().testMode && q.targetBattleStats) body.targetBattleStats = { total: parseStatNumber(q.targetBattleStats), source: 'Test' };
      if (E.isServer()) {
        try {
          const r = await d.http.json('POST', E.url('/api/help'), E.headers(), body);
          if (r.status === 0 || r.status >= 500) throw new Error('HTTP ' + r.status);
          const data = r.data || {};
          if (data.help && E.serverCache) {
            E.serverCache.helps = (E.serverCache.helps || []).filter((h) => h.id !== data.help.id).concat([data.help]);
            if (data.released && data.released.length) E.serverCache.calls = (E.serverCache.calls || []).filter((c) => data.released.indexOf(c.id) === -1);
          }
          d.onChange(); E.poll();
          return { ok: !!data.ok, result: data.result || ('HTTP ' + r.status), help: data.help };
        } catch (e) {
          noteFailure('Server unreachable (' + e.message + ')');
          if (!E.backup) return { ok: false, result: 'server_unreachable' };
        }
      }
      const r = TWFCallCore.requestHelp(E.localStore(), Object.assign({}, body, { ts: d.now(), targetBattleStats: body.targetBattleStats }), E.roster(), d.now(), E.settings());
      if (E.backup && r.ok) E.backupHelps.push(body);
      persistLocal(); d.onChange();
      return { ok: !!r.ok, result: r.result, help: r.help };
    };
    /** Drop expired (and, locally, hospitalized-target) helps right now. True when something vanished. */
    E.pruneHelps = function () {
      if (E.isServer()) {
        const sc = E.serverCache, now = E.serverNow();
        if (sc && (sc.helps || []).some((h) => !(h.expiresAt > now))) { sc.helps = sc.helps.filter((h) => h.expiresAt > now); return true; }
        return false;
      }
      const removed = TWFCallCore.pruneHelps(E.localStore(), E.roster(), d.now(), E.settings());
      if (removed.length) persistLocal();
      return removed.length > 0;
    };
    E.clearHelp = async function (helpId) {
      if (E.isServer()) {
        if (E.serverCache) E.serverCache.helps = (E.serverCache.helps || []).filter((h) => h.id !== helpId);
        d.onChange();
        try { await d.http.json('POST', E.url('/api/help/' + encodeURIComponent(helpId) + '/clear'), E.headers(), { byName: Me.name }); } catch (e) { E.lastError = e.message; }
        return E.poll();
      }
      const r = TWFCallCore.clearHelp(E.localStore(), helpId, d.now(), 'manual_clear', Me.name);
      persistLocal(); d.onChange();
      return r.ok;
    };

    /* ---- battle stats for the Cry for Help filter ---- */
    E.myStats = function () { return parseStatNumber(Config.get('myBattleStats')) || Number(Store.get('my_bs_auto', 0)) || 0; };
    E.statInfo = function (help) {
      const own = help && help.targetBattleStats && Number(help.targetBattleStats.total) > 0 ? help.targetBattleStats : null;
      if (own) return own;
      const tid = help ? help.targetId : null;
      const c = tid != null ? StatCache.get(tid) : null;
      if (c) return c;
      const r = E.roster().find((p) => String(p.id) === String(tid));
      return r && r.battleStats ? { total: parseStatNumber(r.battleStats), source: 'Test' } : null;
    };
    E.isOwnHelp = (h) => Me.is(h.requesterId, h.requesterName);
    /** Every active help with its filter verdict. */
    E.helpView = function () {
      const my = E.myStats();
      const on = Config.get('helpStatFilter') !== false;
      return (E.view().helps || []).map((h) => ({ help: h, own: E.isOwnHelp(h), stats: E.statInfo(h), vis: shouldShowHelp(h, my, E.statInfo(h), on) }));
    };
    /** Helps that may pop up / count on the pill: visible by the stat rule; own ones only in Test Mode. */
    E.alertHelps = function () { const t = !!E.settings().testMode; return E.helpView().filter((x) => x.vis.visible && (!x.own || t)); };
    /**
     * v1.3.0 battle stat range check: pluggable TARGET stat sources, tried in order (first > 0 wins, cached 1 h).
     * The official Torn API never returns other players' stats, so these are third-party: TornStats faction spies
     * (needs the member's TornStats key) and FF Scouter estimates (needs the member's FF Scouter key). The caller's
     * own total comes from Settings "My Total Battle Stats" or is auto-read from their own Limited/Full Torn key.
     */
    E.statSources = [
      { name: 'Spy', enabled: () => !!Config.get('tornStatsKey'), async fetch(id) {
        const r = await d.http.json('GET', 'https://www.tornstats.com/api/v2/' + encodeURIComponent(Config.get('tornStatsKey')) + '/spy/user/' + encodeURIComponent(id), {});
        const spy = r.data && r.data.spy;
        return spy && spy.status !== false ? (Number(spy.total) || ['strength', 'defense', 'speed', 'dexterity'].reduce((a, k) => a + (Number(spy[k]) || 0), 0)) : 0;
      } },
      { name: 'FF Scouter est.', enabled: () => !!Config.get('ffScouterKey'), async fetch(id) {
        const r = await d.http.json('GET', 'https://ffscouter.com/api/v1/get-stats?key=' + encodeURIComponent(Config.get('ffScouterKey')) + '&targets=' + encodeURIComponent(id), {});
        const row = Array.isArray(r.data) ? r.data.find((x) => String(x.player_id) === String(id)) : null;
        return row && Number(row.bs_estimate) > 0 ? Number(row.bs_estimate) : 0;
      } }
    ];
    /** Known target total right now (cache / page estimate / Test roster), no network. */
    E.knownTargetStats = function (id) { const x = E.statInfo({ targetId: String(id) }); return x && x.total > 0 ? x : null; };
    E.fetchTargetStats = async function (id) {
      const known = E.knownTargetStats(id);
      if (known) return known;
      for (const src of E.statSources) {
        if (!src.enabled()) continue;
        try { const t = await src.fetch(id); if (t > 0) return StatCache.put(id, t, src.name); } catch (e) { /* optional source */ }
      }
      return null;
    };
    /** -> { callerStats, targetStats, source, result: 'ok'|'too_strong'|'unknown', ratio, maxRatio } */
    E.statCheck = async function (id, opts) {
      const o = opts || {};
      let t = E.knownTargetStats(id);
      if (!t && !o.cacheOnly) {
        t = await Promise.race([E.fetchTargetStats(id), new Promise((res) => setTimeout(() => res(null), o.timeoutMs || 2500))]).catch(() => null);
      }
      const me = E.myStats();
      const c = TWFCallCore.statRangeCheck(me, t ? t.total : 0, E.settings().statRatioMax);
      return Object.assign({ callerStats: me, targetStats: t ? t.total : 0, source: t ? t.source : '' }, c);
    };
    E.statFetchAt = {};
    E.refreshStats = async function () {
      const now = d.now();
      if (Config.get('localApiKey') && now - (Number(Store.get('my_bs_auto_at', 0)) || 0) > 1800000) {
        Store.set('my_bs_auto_at', now);
        const t = await LocalTorn.myBattleStats().catch(() => 0);
        if (t > 0) Store.set('my_bs_auto', t);
        const pos = await LocalTorn.myPosition().catch(() => '');
        Store.set('my_position', pos); Me.position = pos;
      }
      for (const x of scrapePageStats(document)) if (!StatCache.get(x.id)) StatCache.put(x.id, x.total, 'Page est.');
      const ts = Config.get('tornStatsKey'), ff = Config.get('ffScouterKey');
      if (!ts && !ff) return;
      for (const h of (E.view().helps || [])) {
        if (E.statInfo(h) || now - (E.statFetchAt[h.targetId] || 0) < 600000) continue;
        E.statFetchAt[h.targetId] = now;
        await E.fetchTargetStats(h.targetId); // same pluggable sources as the call stat check
      }
      d.onChange();
    };

    /** Release your own call (Call Off button). */
    E.callOff = async function (callId) {
      if (E.isServer() && E.serverCache) {
        E.serverCache.calls = (E.serverCache.calls || []).filter((c) => c.id !== callId);
        d.onChange();
      }
      return E.action(callId, 'clear');
    };

    /** Type-to-call matching for the panel: exact [ID] first, then the shared fuzzy/leet matcher. */
    E.quickMatches = function (query, limit) {
      const roster = E.roster();
      const q = String(query || '').trim();
      if (!q || !roster.length) return [];
      const prepared = TWFMatcher.prepareRoster(roster);
      const sub = TWFMatcher.substituteIds(q, prepared);
      if (sub.id) { const e = prepared.find((x) => x.id === sub.id); return [{ player: e.player, score: 1 }]; }
      const bare = q.replace(/^[#\s]+/, '');
      if (/^\d{4,9}$/.test(bare)) { const e = prepared.find((x) => x.id === bare); if (e) return [{ player: e.player, score: 1 }]; }
      return TWFMatcher.rankCandidates(sub.text || q, prepared, { limit: limit || 6 }).filter((x) => x.score >= 0.45);
    };

    /* ---- Chain milestone guard ("Inside Hit Needed") ---- */
    /** Live chain: Test Mode simulation > server /api/state chain > local key chain. */
    E.chain = function () {
      const tc = Number(Store.get('test_chain', 0)) || 0;
      if (E.settings().testMode && tc > 0) return { current: tc, max: 0, timeout: null, cooldown: 0, updatedAt: 0, test: true };
      if (E.mode === 'server' && E.hasServer() && E.serverCache && E.serverCache.chain) return E.serverCache.chain;
      return E.localChain;
    };
    E.setTestChain = function (n) { const v = Math.max(0, Math.floor(Number(n) || 0)); if (v) Store.set('test_chain', v); else Store.del('test_chain'); d.onChange(); return v; };
    /** v1.3.1 automatic War Mode (server /api/state.warMode; no server -> local key's war; Test Mode -> always on). */
    E.warMode = function () {
      if (E.isServer() && E.serverCache && E.serverCache.warMode) return E.serverCache.warMode;
      const tm = E.testRosterMeta || {};
      return TWFTorn.warModeStatus(E.apiWar || null, E.serverNow(), { testMode: !!E.settings().testMode, testName: tm.factionName || '', testId: tm.factionId || '' });
    };
    E.warModeLine = function () {
      const w = E.warMode();
      const vs = w.enemyName || (w.enemyId ? 'faction ' + w.enemyId : 'the opponent');
      if (w.reason === 'test') return 'War Mode: Active (Test Mode vs ' + vs + ')';
      if (w.active) return 'War Mode: Active vs ' + vs + (w.start ? ' since ' + fmtClock(w.start * 1000) : '') + ' \u00b7 call-outs open';
      if (w.reason === 'pre_war') return 'War Mode: Inactive (next war vs ' + vs + ' starts ' + fmtClock(w.start * 1000) + ') \u00b7 call-outs ' + (w.callsOpen ? 'OPEN since ' : 'open at ') + fmtClock(w.callsOpenAt);
      if (w.reason === 'ended') return 'War Mode: Inactive (war vs ' + vs + ' ended)';
      return 'War Mode: Inactive (no war scheduled)';
    };
    E.outsideGuard = function () {
      const c = E.chain();
      const fromServer = !!(c && !c.test && E.mode === 'server' && E.hasServer() && E.serverCache && E.serverCache.chain === c);
      const now = c && c.test ? 0 : (fromServer ? E.serverNow() : d.now());
      return Object.assign(TWFTorn.checkChainMilestoneGuard(c, E.settings(), now), { chain: c || null });
    };
    /** Local key chain poll (Local Mode, Server backup, or a server that has no chain data). */
    E.refreshChain = async function () {
      if (!Config.get('localApiKey')) return E.localChain;
      if (E.isServer() && E.serverCache && E.serverCache.chain) return E.localChain;
      E.chainAt = d.now();
      try { const c = await LocalTorn.chain(); if (c) { c.updatedAt = d.now(); E.localChain = c; } } catch (e) { /* keep the last value */ }
      return E.localChain;
    };

    E.isEnemy = function (id) { return E.roster().some((p) => String(p.id) === String(id)); };

    /** Would sending this chat draft double-call someone else's target? -> conflict info (for the red popup) or null. */
    E.duplicateCheck = function (draft) {
      const p = TWFMatcher.parseMessage(draft, E.roster(), E.settings());
      if (p.type !== 'call' || !p.target) return null;
      const c = E.activeCallFor(p.target.id);
      if (!c || Me.is(c.callerId, c.callerName)) return null;
      return { targetId: c.targetId, targetName: c.targetName, callerId: c.callerId, callerName: c.callerName, remainingSec: c.remainingSec, callId: c.id, expiresAt: c.expiresAt };
    };

    /* ---- Local / Backup: roster + ticks ---- */
    E.localTick = function () {
      if (E.isServer()) return [];
      const before = TWFCallCore.activeHelps(E.localStore()).length;
      const closed = TWFCallCore.tick(E.localStore(), E.roster(), d.now(), E.settings());
      if (closed.length || TWFCallCore.activeHelps(E.localStore()).length !== before) { persistLocal(); d.onChange(); }
      return closed;
    };

    E.refreshApiRoster = async function () {
      if (E.isServer() || !Config.get('localApiKey')) return;
      E.apiRosterAt = d.now();
      try {
        if (E.settings().testMode) {
          const opp = E.testRosterMeta ? { enemyId: E.testRosterMeta.factionId, enemyName: E.testRosterMeta.factionName } : await LocalTorn.lastWarOpponent();
          const list = await LocalTorn.members(opp.enemyId);
          E.apiRoster = list;
          E.testRosterMeta = { factionId: String(opp.enemyId), factionName: opp.enemyName || ('Faction ' + opp.enemyId), memberCount: list.length, source: 'last_war' };
        } else {
          const war = await LocalTorn.activeWar();
          E.apiWar = war;
          const wl = TWFTorn.warModeStatus(war, d.now(), {});
          E.apiRoster = war && wl.callsOpen ? await LocalTorn.members(war.enemyId) : []; // tracked enemy from call-open time
        }
        E.lastError = '';
      } catch (e) { E.lastError = 'Torn API: ' + e.message; }
      d.onChange();
    };

    /** Clean teardown/re-init between the 2 modes: partitions never mix. */
    E.setMode = function (mode) {
      const m = mode === 'local' ? 'local' : 'server';
      if (m === E.mode) return;
      E.mode = m; E.backup = false; E.failCount = 0; E.backupQueue = []; E.pending = []; E.backupState = TWFCallCore.newState();
      Store.del('backup_state');
      E.apiRoster = []; E.apiRosterAt = 0; E.testRosterMeta = null; E.lastError = '';
      if (m === 'local') E.localState = TWFCallCore.ensureState(Store.get('local_state', null));
      Config.user.mode = m; Config.save();
      d.onChange();
    };

    E.resetTestRoster = function () { E.testRosterMeta = null; E.apiRoster = []; E.apiRosterAt = 0; };

    // Resume an in-progress backup across page loads.
    const savedBackup = Store.get('backup_state', null);
    if (E.mode === 'server' && savedBackup && savedBackup.state) { E.backup = true; E.backupState = TWFCallCore.ensureState(savedBackup.state); E.backupQueue = savedBackup.queue || []; }
    return E;
  }

  /* ===================================== UI ===================================== */
  const CSS = [
    '.twf-ui, .twf-ui * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; }',
    '.twf-pill { position: fixed; z-index: 2147483000; top: 38%; transform: translateY(-50%); background: #111827f2; color: #f9fafb; border: 1px solid #374151; padding: 8px 5px; min-width: 30px; box-sizing: border-box; font-size: 11px; font-weight: 800; display: flex; flex-direction: column; gap: 5px; align-items: center; touch-action: manipulation; box-shadow: 0 2px 10px #0008; user-select: none; -webkit-user-select: none; cursor: pointer; }',
    '.twf-pill.side-right { right: 0; left: auto; border-radius: 10px 0 0 10px; border-right: none; }',
    '.twf-pill.side-left { left: 0; right: auto; border-radius: 0 10px 10px 0; border-left: none; }',
    '.twf-pill.hidden { display: none; }',
    '.twf-pill .twf-chev { font-size: 18px; line-height: 1; color: #fca5a5; } .twf-pill .twf-hname { letter-spacing: .5px; }',
    '.twf-pill .twf-hlabel { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }',
    '.twf-pill .twf-purple { width: 9px; height: 9px; border-radius: 50%; background: #a855f7; box-shadow: 0 0 0 2px #e9d5ff; }',
    '.twf-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: #22c55e; flex: none; }',
    '.twf-wcount { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; flex: 0 0 auto; flex-shrink: 0; white-space: nowrap; overflow: visible; max-width: none; cursor: pointer; font-size: 11px; font-weight: 700; color: inherit; background: #1e293b; border: 1px solid #334155; border-radius: 999px; padding: 0 5px; line-height: 16px; }',
    '.twf-pill .twf-wcount { padding: 0 3px; font-size: 10px; }',
    '.twf-drawer header > div { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }',
    '.twf-wcount-head { margin-left: 6px; }',
    '.twf-wpop { position: fixed; z-index: 2147483647; top: 64px; min-width: 170px; max-width: 240px; max-height: 50vh; overflow: auto; background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 10px; padding: 8px 10px; font: 12px/1.4 system-ui, sans-serif; box-shadow: 0 8px 24px #0009; }',
    '.twf-wpop.side-right { right: 44px; } .twf-wpop.side-left { left: 44px; }',
    '.twf-wpop-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }',
    '.twf-wpop-close { all: unset; cursor: pointer; padding: 0 4px; font-size: 14px; }',
    '.twf-wpop-list { margin: 0; padding-left: 16px; }',
    '.twf-manual { background: #f59e0b; color: #111827; border-radius: 4px; padding: 0 5px; font-size: 10px; font-weight: 900; }',
    '.twf-manual-banner { background: #78350f; color: #fef3c7; border: 1px solid #f59e0b; border-radius: 6px; padding: 5px 8px; margin: 4px 0; font-size: 12px; }',
    /* Manual Mode: make the manual call controls prominent */
    '.twf-manual-mode .twf-profile-call-btn, .twf-manual-mode .twf-callhit, .twf-manual-mode .twf-cfh, .twf-manual-mode .twf-cfh-send { outline: 3px solid #f59e0b !important; outline-offset: 1px; transform: scale(1.12); font-weight: 900 !important; box-shadow: 0 0 10px #f59e0bcc !important; }',
    '.twf-pos-rel { position: relative !important; }',
    /* v1.3.0 shared Call Log: pinned bottom-left, compact by default, expands UPWARD (max 42vh: shorter than the old tall log) */
    '.twf-calllog { position: fixed; z-index: 2147483002; left: 6px; bottom: calc(6px + env(safe-area-inset-bottom)); width: min(300px, 78vw); display: flex; flex-direction: column; gap: 3px; font: 12px/1.35 system-ui, sans-serif; pointer-events: none; }',
    '.twf-calllog > * { pointer-events: auto; }',
    '.twf-logtab { display: flex; align-items: center; gap: 5px; width: 100%; box-sizing: border-box; background: #111827f2; color: #f9fafb; border: 1px solid #374151; border-radius: 9px; padding: 4px 8px; font: 800 11px system-ui, sans-serif; cursor: pointer; text-align: left; box-shadow: 0 2px 10px #0008; }',
    '.twf-logtab-label { flex: none; } .twf-logtab-last { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 600; color: #cbd5e1; }',
    '.twf-log-badge { flex: none; background: #dc2626; color: #fff; border-radius: 999px; padding: 0 5px; font-size: 10px; }',
    '@keyframes twfPing { 0% { box-shadow: 0 0 0 0 #f59e0bcc; background: #92400e; } 100% { box-shadow: 0 0 0 10px #f59e0b00; } }',
    '.twf-logtab.twf-ping { animation: twfPing .8s ease-out 2; }',
    '.twf-logpanel { display: none; flex-direction: column; max-height: 42vh; background: #0b1220f2; color: #e5e7eb; border: 1px solid #374151; border-radius: 9px; box-shadow: 0 0 18px #0009; overflow: hidden; }',
    '.twf-logpanel.open { display: flex; }',
    '.twf-logpanel .twf-card { margin: 4px 6px; padding: 5px; }',
    '.twf-log-head { display: flex; align-items: center; gap: 4px; padding: 5px 8px; border-bottom: 1px solid #374151; } .twf-log-head .twf-log-close { all: unset; cursor: pointer; margin-left: auto; padding: 0 4px; }',
    '.twf-log-list { list-style: none; margin: 0; padding: 4px 8px; overflow-y: auto; flex: 1; min-height: 40px; }',
    '.twf-log-item { padding: 3px 0; border-bottom: 1px solid #1f2937; } .twf-log-item.unseen { font-weight: 700; color: #fff; } .twf-log-item.seen { color: #9ca3af; }',
    '.twf-log-item.help { color: #fde68a; } .twf-log-item.help.unseen { color: #fbbf24; } .twf-log-attack { color: #93c5fd; text-decoration: underline; font-weight: 800; }',
    '.twf-log-item.called::before { content: "\\260E\\FE0F "; } .twf-log-item.expired, .twf-log-item.called_off { color: #fca5a5; } .twf-log-item.silent { color: #9ca3af; font-weight: 400; }',
    '.twf-log-more { margin: 4px 8px; }',
    '.twf-chatblock-head { outline: 2px solid #e53935 !important; outline-offset: -2px; }',
    '.twf-chatblock-bar { position: absolute; bottom: 100%; left: 0; width: 100%; box-sizing: border-box; min-height: 14px; padding: 1px 6px; background: #e53935; color: #000; font: 700 10px/12px system-ui, sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; z-index: 6; pointer-events: none; border-radius: 4px 4px 0 0; }',
    '.twf-stats-note { position: fixed; z-index: 2147483003; left: 8px; bottom: calc(64px + env(safe-area-inset-bottom)); background: #1f2937; color: #fde68a; border: 1px solid #92400e; border-radius: 6px; padding: 2px 7px; font: 600 11px system-ui, sans-serif; pointer-events: none; }',
    '.twf-pick .box { display: flex; flex-direction: column; gap: 6px; }',
    '.twf-chatphone { position: absolute; bottom: 100%; right: 0; z-index: 5; margin-bottom: 2px; padding: 1px 5px; font: 13px/1.2 system-ui, sans-serif; background: #111827; color: #fff; border: 1px solid #f59e0b; border-radius: 6px; cursor: pointer; }',
    '.twf-chatwarn { color: #fecaca; background: #7f1d1d; border: 1px solid #e53935; border-radius: 4px; font: 700 11px/1.3 system-ui, sans-serif; padding: 2px 6px; margin: 2px 0; }',
    '.twf-sos { background: #dc2626; color: #fff; border-radius: 999px; padding: 0 6px; font-weight: 900; font-size: 10px; }',
    '.twf-tabs button.sos { background: #7f1d1d; color: #fde68a; }',
    '.twf-btn.amber, .twf-cfh { background: #b45309; color: #fff; border: 1px solid #f59e0b; }',
    '.twf-pbar .twf-cfh.big { background: #b45309; color: #fff; border: 2px solid #fbbf24; }',
    '.twf-help-banner { position: fixed; z-index: 2147482998; left: 50%; transform: translateX(-50%); width: min(94vw, 420px); background: #450a0aF2; color: #fff; border: 2px solid #f59e0b; border-radius: 10px; padding: 8px 10px; box-shadow: 0 6px 18px #000b; font: 700 13px/1.3 Arial; }',
    '.twf-help-banner .acts { display: flex; gap: 8px; margin-top: 6px; } .twf-help-banner .chip { font-size: 11px; color: #fde68a; margin-top: 2px; }',
    '.twf-help-banner a.twf-help-attack, .twf-help-card a.twf-help-attack { background: #dc2626; color: #fff; border-radius: 7px; padding: 7px 12px; font-weight: 900; text-decoration: none; }',
    '.twf-help-banner .twf-help-dismiss { background: #1f2937; color: #e5e7eb; border: 1px solid #4b5563; border-radius: 7px; padding: 6px 10px; }',
    '.twf-stat-chip { font-size: 11px; font-weight: 800; margin-top: 3px; } .twf-stat-chip.ok { color: #86efac; } .twf-stat-chip.no { color: #fca5a5; }',
    '.twf-help-card.filtered { opacity: .6; }',
    '.twf-stolen { color: #fecaca; background: #7f1d1d; border-radius: 6px; padding: 2px 6px; font-weight: 800; font-size: 11px; margin-top: 3px; }',
    '.twf-steal-row { font-size: 11px; padding: 3px 0; border-bottom: 1px solid #1f2937; }',
    '.twf-dot.paused { background: #9ca3af !important; }',
    '.twf-dot.off { background: #f59e0b; } .twf-dot.err { background: #ef4444; } .twf-dot.local { background: #60a5fa; }',
    '.twf-count { background: #dc2626; color: #fff; border-radius: 999px; padding: 0 6px; font-size: 10px; }',
    '.twf-drawer { position: fixed; z-index: 2147483001; top: 0; bottom: 0; width: min(340px, 88vw); height: 100vh; height: 100dvh; max-height: 100vh; box-sizing: border-box; padding-top: env(safe-area-inset-top); padding-bottom: env(safe-area-inset-bottom); background: #0b1220; color: #e5e7eb; box-shadow: 0 0 24px #000a; display: flex; flex-direction: column; font-size: 13px; visibility: hidden; transition: transform .18s ease-out, visibility .18s; will-change: transform; }',
    '.twf-drawer.side-right { right: 0; left: auto; border-radius: 12px 0 0 12px; border: 1px solid #374151; border-right: none; border-left: 2px solid #b91c1c; transform: translateX(100%); }',
    '.twf-drawer.side-left { left: 0; right: auto; border-radius: 0 12px 12px 0; border: 1px solid #374151; border-left: none; border-right: 2px solid #b91c1c; transform: translateX(-100%); }',
    '.twf-drawer.open { transform: translateX(0); visibility: visible; }',
    '.twf-drawer .twf-pulltab { position: absolute; top: 38%; transform: translateY(-50%); width: 24px; height: 56px; background: #111827f2; color: #fca5a5; border: 1px solid #374151; font: 900 18px/1 Arial; padding: 0; cursor: pointer; }',
    '.twf-drawer.side-right .twf-pulltab { left: -24px; border-right: none; border-radius: 10px 0 0 10px; } .twf-drawer.side-left .twf-pulltab { right: -24px; border-left: none; border-radius: 0 10px 10px 0; }',
    '.twf-drawer .twf-mode-badge { font-size: 10px; font-weight: 800; padding: 2px 6px; border-radius: 999px; background: #1f2937; color: #d1d5db; margin-left: 6px; }',
    '.twf-drawer header { position: sticky; top: 0; z-index: 1; background: #0b1220; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 10px 12px 4px; }',
    '.twf-drawer h3 { margin: 0; font-size: 15px; color: #fff; } .twf-drawer h4 { margin: 10px 0 4px; font-size: 13px; color: #fff; } .twf-sub { font-size: 11px; color: #9ca3af; padding: 0 12px 6px; }',
    '.twf-tabs { display: flex; gap: 4px; padding: 0 8px; border-bottom: 1px solid #1f2937; }',
    '.twf-tabs button { flex: 1; background: none; border: 0; color: #9ca3af; padding: 8px 4px; font-weight: 700; font-size: 12px; border-bottom: 2px solid transparent; }',
    '.twf-tabs button.on { color: #fff; border-color: #ef4444; }',
    '.twf-body { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 12px 24px; -webkit-overflow-scrolling: touch; }',
    '.twf-btn { background: #1f2937; color: #f3f4f6; border: 1px solid #374151; border-radius: 8px; padding: 6px 10px; font-size: 12px; font-weight: 700; text-decoration: none; display: inline-block; }',
    '.twf-btn.red { background: #991b1b; border-color: #b91c1c; } .twf-btn.green { background: #166534; border-color: #15803d; } .twf-btn.blue { background: #1e3a8a; border-color: #1d4ed8; } .twf-btn.purple { background: #6d28d9; border-color: #a855f7; }',
    '.twf-btn.big { width: 100%; padding: 10px; font-size: 14px; margin: 6px 0; text-align: center; }',
    '.twf-card { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 8px 10px; margin: 6px 0; }',
    '.twf-card.mine { border-color: #16a34a; } .twf-card.other { border-color: #b91c1c; }',
    '.twf-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }',
    '.twf-muted { color: #9ca3af; font-size: 11px; } .twf-raw { color: #d1d5db; font-style: italic; font-size: 12px; word-break: break-word; }',
    '.twf-table { width: 100%; border-collapse: collapse; font-size: 11px; } .twf-table th, .twf-table td { border-bottom: 1px solid #1f2937; padding: 4px; text-align: left; }',
    '.twf-field { margin: 8px 0; } .twf-field label { display: block; font-size: 11px; color: #9ca3af; margin-bottom: 3px; font-weight: 700; }',
    '.twf-field input[type=text], .twf-field input[type=number], .twf-field input[type=password], .twf-field textarea, .twf-field select { width: 100%; background: #030712; color: #f9fafb; border: 1px solid #374151; border-radius: 8px; padding: 7px; font-size: 13px; }',
    '.twf-field textarea { min-height: 58px; }',
    '.twf-close { background: none; border: 0; color: #9ca3af; font-size: 22px; line-height: 1; }',
    '.twf-tag { display: inline-block; padding: 1px 6px; border-radius: 6px; font-size: 10px; font-weight: 800; }',
    '.twf-tag.red { background: #7f1d1d; color: #fecaca; } .twf-tag.green { background: #14532d; color: #bbf7d0; } .twf-tag.amber { background: #78350f; color: #fde68a; } .twf-tag.blue { background: #1e3a8a; color: #bfdbfe; }',
    '.twf-row-called { box-shadow: inset 4px 0 0 #dc2626, inset 0 0 0 1px #f59e0b66 !important; }',
    '.twf-row-mine { box-shadow: inset 4px 0 0 #16a34a, inset 0 0 0 1px #22c55e66 !important; }',
    '.twf-badge { position: absolute; left: 6px; top: 0; z-index: 5; pointer-events: none; font: 800 9px/13px Arial, sans-serif; letter-spacing: .2px; padding: 0 5px; border-radius: 0 0 5px 5px; color: #fff; background: #b91c1cee; white-space: nowrap; max-width: 70%; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 1px 3px #0007; }',
    '.twf-badge.mine { background: #15803dee; }',
    '.twf-badge.other { pointer-events: auto; cursor: not-allowed; }',
    '.twf-pbar .twf-callhit { pointer-events: auto; background: #1d4ed8; color: #fff; border: 1px solid #93c5fd; border-radius: 4px; font: 800 9px/12px Arial; padding: 0 5px; margin: 0; }',
    '.twf-badge .twf-calloff { pointer-events: auto; margin-left: 5px; font: 800 9px/11px Arial; background: #052e16; color: #bbf7d0; border: 1px solid #86efac; border-radius: 4px; padding: 0 4px; }',
    '.twf-pbar { position: fixed; z-index: 2147482999; left: 50%; transform: translateX(-50%); top: 6px; display: flex; gap: 8px; align-items: center; padding: 6px 8px; border-radius: 10px; background: #0b1220f2; color: #f3f4f6; border: 1px solid #374151; box-shadow: 0 4px 14px #000a; font: 700 12px Arial; max-width: 94vw; }',
    '.twf-pbar button.big { font: 900 14px/1 Arial; padding: 9px 14px; border-radius: 8px; pointer-events: auto; }',
    '.twf-pbar .twf-callhit.big { background: #1d4ed8; color: #fff; border: 2px solid #93c5fd; }',
    '.twf-pbar .twf-calloff.big { background: #166534; color: #fff; border: 2px solid #86efac; }',
    '.twf-pbar .twf-hitcalled.big { background: #7f1d1d; color: #fecaca; border: 2px solid #dc2626; cursor: not-allowed; }',
    '.twf-qc-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 2px; border-bottom: 1px solid #1f2937; }',
    '.twf-qc-row .st.ok { color: #86efac; font-size: 10px; font-weight: 800; } .twf-qc-row .st.hosp { color: #fca5a5; font-size: 10px; font-weight: 800; }',
    '.twf-qc-row .twf-confirm { background: #16a34a; color: #fff; border: 1px solid #22c55e; border-radius: 7px; padding: 6px 10px; font-size: 12px; font-weight: 800; }',
    '.twf-qc-row .twf-blocked { background: #7f1d1d; color: #fecaca; border: 1px solid #dc2626; border-radius: 7px; padding: 6px 8px; font-size: 11px; font-weight: 800; }',
    '.twf-badge .twf-pop { background: #f59e0b; color: #111; border-radius: 3px; padding: 0 3px; margin-left: 4px; }',
    '.twf-badge button { pointer-events: auto; margin-left: 5px; font: 800 9px/11px Arial; background: #052e16; color: #bbf7d0; border: 1px solid #86efac; border-radius: 4px; padding: 0 4px; }',
    '.twf-banner { position: fixed; z-index: 2147482999; left: 50%; transform: translateX(-50%); top: 6px; pointer-events: none; padding: 7px 14px; border-radius: 10px; font: 900 15px/1.2 Arial, sans-serif; color: #fff; background: #b91c1c; border: 2px solid #fde047; box-shadow: 0 4px 18px #000b; text-align: center; max-width: 94vw; text-shadow: 0 1px 2px #000; }',
    '.twf-banner.mine { background: #15803d; border-color: #bbf7d0; font-size: 12px; }',
    '.twf-banner .twf-banner-acts { display: flex; gap: 6px; justify-content: center; margin-top: 5px; pointer-events: auto; }',
    '.twf-banner .twf-banner-acts button { pointer-events: auto; font: 900 11px/1 Arial; padding: 5px 9px; border-radius: 6px; color: #fff; }',
    '.twf-banner .twf-banner-acts .twf-calloff { background: #14532d; border: 1px solid #86efac; } .twf-banner .twf-banner-acts .twf-cfh { background: #b45309; border: 1px solid #fbbf24; }',
    '.twf-profile-call-btn { box-sizing: border-box; width: 44px; height: 44px; display: inline-flex !important; align-items: center; justify-content: center; vertical-align: top; padding: 0 !important; margin: 0 0 0 4px; border-radius: 5px !important; border: 1px solid #a16207 !important; background: linear-gradient(180deg, #fde047, #eab308) !important; box-shadow: 0 1px 3px #0006, inset 0 1px 0 #fff8; cursor: pointer; font: 20px/1 "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",Arial,sans-serif; text-indent: 0 !important; color: #111 !important; transition: filter .1s, transform .05s; position: relative; }',
    '.twf-profile-call-btn:hover { filter: brightness(1.08); } .twf-profile-call-btn:active { transform: translateY(1px) scale(.97); filter: brightness(.94); }',
    '.twf-profile-call-btn.mine { background: linear-gradient(180deg, #22c55e, #15803d) !important; border-color: #14532d !important; }',
    '.twf-profile-call-btn.other { background: linear-gradient(180deg, #ef4444, #b91c1c) !important; border-color: #7f1d1d !important; box-shadow: 0 0 0 2px #fecaca, 0 1px 3px #0006; cursor: not-allowed; }',
    '.twf-profile-call-btn .twf-pcb-ban { position: absolute; right: -4px; top: -6px; font-size: 11px; }',
    '.twf-banner small { display: block; font-size: 11px; font-weight: 700; opacity: .92; }',
    '.twf-banner.outside { background: linear-gradient(180deg, #6d28d9, #5b21b6); border-color: #c084fc; font-size: 16px; letter-spacing: .5px; }',
    '.twf-banner.outside.beside { position: absolute; transform: none; max-width: min(240px, 46vw); font-size: 13px; padding: 5px 9px; text-align: left; }',
    '.twf-xmark.purple { pointer-events: auto; cursor: not-allowed; }',
    '.twf-chain-tag { display: inline-block; margin: 0 0 6px; padding: 3px 8px; border-radius: 999px; background: #5b21b6; border: 1px solid #c084fc; color: #fff; font-size: 11px; font-weight: 800; }',
    '.twf-outside-modal .box { background: #4c1d95; border-color: #c084fc; }',
    '.twf-outside-modal .twf-unlock { margin-top: 8px; background: transparent; color: #e9d5ff; border: 1px solid #a78bfa; border-radius: 7px; padding: 4px 8px; font-size: 11px; }',
    '.twf-xmark { position: absolute; z-index: 2147482998; pointer-events: none; }',
    '.twf-xmark svg { width: 100%; height: 100%; display: block; filter: drop-shadow(0 0 2px #000) drop-shadow(0 0 5px #000c); }',
    '.twf-ac { position: fixed; z-index: 2147483002; background: #0b1220; border: 1px solid #374151; border-radius: 10px; box-shadow: 0 6px 20px #000a; max-width: calc(100vw - 8px); overflow: hidden; }',
    '.twf-ac .hd { padding: 4px 10px; font-size: 10px; font-weight: 800; color: #9ca3af; background: #111827; letter-spacing: .3px; text-transform: uppercase; }',
    '.twf-ac .opt { padding: 7px 8px 7px 10px; color: #f3f4f6; display: flex; align-items: center; justify-content: space-between; gap: 8px; border-bottom: 1px solid #1f2937; }',
    '.twf-ac .opt .nm { display: flex; flex-direction: column; min-width: 0; } .twf-ac .opt .n { font-size: 13px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.twf-ac .opt .st { font-size: 10px; font-weight: 800; } .twf-ac .opt .st.ok { color: #86efac; } .twf-ac .opt .st.hosp { color: #fca5a5; }',
    '.twf-ac .opt .s { color: #9ca3af; font-size: 10px; } .twf-ac .opt.called { background: #450a0a; color: #fecaca; } .twf-ac .opt.called .s { color: #fca5a5; font-weight: 800; }',
    '.twf-ac .twf-confirm { flex: none; background: #16a34a; color: #fff; border: 1px solid #22c55e; border-radius: 7px; padding: 6px 10px; font-size: 12px; font-weight: 800; }',
    '.twf-ac .twf-blocked { flex: none; background: #7f1d1d; color: #fecaca; border: 1px solid #dc2626; border-radius: 7px; padding: 6px 8px; font-size: 11px; font-weight: 800; cursor: not-allowed; }',
    '.twf-block { position: fixed; z-index: 2147483003; inset: 0; background: #000a; display: flex; align-items: center; justify-content: center; }',
    '.twf-block .box { background: #7f1d1d; border: 3px solid #fecaca; border-radius: 14px; padding: 16px 18px; color: #fff; text-align: center; width: min(88vw, 360px); box-shadow: 0 10px 40px #000; }',
    '.twf-block .box h2 { margin: 0 0 6px; font: 900 22px Arial; letter-spacing: .5px; } .twf-block .box p { margin: 4px 0; font-size: 14px; }',
    /* v1.3.1 contrast (WCAG AA >= 4.5:1): Torn's own li / td / small / span colours (dark #333-ish) used to win over the
       inherited light colour, giving dark text on our grey panels. Every log / history text colour is now explicit,
       on opaque backgrounds. Ratios: #f9fafb/#0b1220 17.9, #e5e7eb/#0b1220 15.1, #d1d5db/#0b1220 12.7,
       #cbd5e1/#111827 12.0, #9ca3af/#0b1220 7.4, #fca5a5/#0b1220 9.9, #fde68a/#0b1220 15.0, #93c5fd/#0b1220 10.4. */
    '.twf-logpanel { background: #0b1220 !important; color: #e5e7eb !important; } .twf-logtab { background: #111827 !important; color: #f9fafb !important; }',
    '.twf-logpanel .twf-log-head, .twf-logpanel .twf-log-head b, .twf-logpanel .twf-log-head .twf-log-close { color: #f9fafb !important; } .twf-logpanel .twf-log-head .twf-muted { color: #cbd5e1 !important; }',
    '.twf-logtab .twf-logtab-label { color: #f9fafb !important; } .twf-logtab .twf-logtab-last { color: #cbd5e1 !important; }',
    '.twf-logpanel .twf-log-item { color: #e5e7eb !important; } .twf-logpanel .twf-log-item.unseen { color: #f9fafb !important; } .twf-logpanel .twf-log-item.seen { color: #d1d5db !important; }',
    '.twf-logpanel .twf-log-item.silent { color: #9ca3af !important; } .twf-logpanel .twf-log-item.expired, .twf-logpanel .twf-log-item.called_off { color: #fca5a5 !important; }',
    '.twf-logpanel .twf-log-item.help { color: #fde68a !important; } .twf-logpanel a.twf-log-attack, .twf-logpanel a.twf-log-attack:visited { color: #93c5fd !important; }',
    '.twf-logpanel .twf-card { background: #111827 !important; color: #e5e7eb !important; } .twf-logpanel .twf-card label, .twf-logpanel .twf-card .twf-muted { color: #cbd5e1 !important; } .twf-logpanel .twf-qc-row b { color: #f9fafb !important; }',
    '.twf-drawer .twf-table th { color: #f9fafb !important; background: #111827; } .twf-drawer .twf-table td { color: #e5e7eb !important; } .twf-drawer .twf-steal-row { color: #e5e7eb !important; } .twf-drawer .twf-muted { color: #cbd5e1 !important; }',
    '.twf-stats-note { background: #1f2937 !important; color: #fde68a !important; }'
  ].join('\n');

  /** replaceChildren that skips null/undefined (DOM would turn null into a visible "null" text node). */
  function kids(node) { const list = Array.prototype.slice.call(arguments, 1).filter((c) => c != null && c !== false); node.replaceChildren.apply(node, list); return node; }
    function el(tag, attrs, children) {
    const e = document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) e.setAttribute(k, v);
    }
    for (const c of [].concat(children == null ? [] : children)) if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return e;
  }

  function fmtSec(s) { s = Math.max(0, Math.round(Number(s) || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
  /** Call Log clock: user's local time, h:mm:ss AM/PM. */
  function fmtClock(ms) {
    const d = new Date(ms); if (isNaN(d.getTime())) return '';
    const h = d.getHours(), m = d.getMinutes(), sec = d.getSeconds();
    return ((h % 12) || 12) + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0') + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  function fmtTime(ms) { try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } }
  function xidFromHref(h) { const m = String(h || '').match(/(?:XID|user2ID)=(\d+)/i); return m ? m[1] : ''; }
  function lines(v) { return String(v || '').split('\n').map((s) => s.trim()).filter(Boolean); }

  function createUI(engine) {
    const U = { open: false, tab: 'calls', root: null, lastTest: '', customRoster: '' };

    /* ---------- red HIT ALREADY CALLED popup ---------- */
    /** v1.3.0 hospital cap popup: exact text "Call out too early"; the call is NOT registered. */
    /** Settings: "Hit call cooldown time" = server-side call-off debounce (NOT a calling cooldown). Role-gated. */
    U.cooldownField = function (st) {
      const can = engine.canEditCooldown();
      const inpt = el('input', { type: 'number', class: 'twf-hitcd-input', min: '0', max: '10', step: '0.5', value: String(st.hitCallCooldownSec) });
      if (!can) { inpt.disabled = true; inpt.setAttribute('readonly', 'readonly'); }
      const save = el('button', { type: 'button', class: 'twf-btn twf-hitcd-save', text: 'Save cooldown', onclick: async (e) => {
        e.preventDefault();
        const r = await engine.saveHitCallCooldown(inpt.value);
        U.toast(r.ok ? 'Hit call cooldown set to ' + r.hitCallCooldownSec + ' s for everyone' : (r.error === 'not_allowed' ? 'Only Matchmaker, Leader, Co-leader, Megastar or TWF Champion can change this' : 'Could not save: ' + r.error));
      } });
      if (!can) save.disabled = true;
      return el('div', { class: 'twf-field twf-hitcd' }, [
        el('label', { text: 'Hit call cooldown time (seconds, default ' + TWFCallCore.HIT_CALL_COOLDOWN_DEFAULT_SEC + ')' }),
        el('div', { class: 'twf-row' }, [inpt, save]),
        el('div', { class: 'twf-muted', text: can ? 'Ignores repeat call-offs of the same call by the same person inside this window. Shared with every TWF script.' : 'Read-only: editable by Matchmaker, Leader, Co-leader, Megastar or TWF Champion.' })
      ]);
    };
    U.statRatioField = function (st) {
      const can = engine.canEditCooldown();
      const inpt = el('input', { type: 'number', class: 'twf-ratio-input', min: '1', max: '50', step: '0.1', value: String(st.statRatioMax) });
      const save = el('button', { type: 'button', class: 'twf-btn twf-ratio-save', text: 'Save ratio', onclick: async (e) => {
        e.preventDefault();
        const r = await engine.saveStatRatio(inpt.value);
        U.toast(r.ok ? 'Stat range set to ' + r.statRatioMax + 'x for everyone' : (r.error === 'not_allowed' ? 'Only Matchmaker, Leader, Co-leader, Megastar or TWF Champion can change this' : 'Could not save: ' + r.error));
      } });
      if (!can) { inpt.disabled = true; inpt.setAttribute('readonly', 'readonly'); save.disabled = true; }
      return el('div', { class: 'twf-field twf-ratio' }, [
        el('label', { text: 'Battle stat range: block calls on targets above N x your stats (default ' + TWFCallCore.STAT_RATIO_DEFAULT + 'x)' }),
        el('div', { class: 'twf-row' }, [inpt, save]),
        el('div', { class: 'twf-muted', text: 'Target stats come from TornStats spies / FF Scouter estimates (your keys below) or page estimates; your own from "My Total Battle Stats" or your Limited key. Unknown stats never block.' + (can ? '' : ' Read-only: editable by Matchmaker, Leader, Co-leader, Megastar or TWF Champion.') })
      ]);
    };
    U.note = function (text) {
      const old = document.querySelector('.twf-stats-note'); if (old) old.remove();
      const n = el('div', { class: 'twf-ui twf-stats-note', role: 'status', text });
      document.body.appendChild(n); setTimeout(() => n.remove(), 4000); return n;
    };
    U.showTooStrong = function (target, r) {
      const old = document.querySelector('.twf-block'); if (old) old.remove();
      const box = el('div', { class: 'twf-block twf-ui twf-too-strong', role: 'alertdialog', 'aria-live': 'assertive' }, [
        el('div', { class: 'box' }, [
          el('h2', { text: '\u26D4 ' + TWFCallCore.OPPONENT_TOO_STRONG }),
          el('p', null, [el('b', { text: (target && target.name) || 'Target' }), document.createTextNode(r && r.ratio ? ' has ' + r.ratio + 'x your battle stats (limit ' + r.maxRatio + 'x).' : ' is above your stat range.')]),
          el('p', { class: 'twf-muted', style: 'color:#fecaca', text: 'Your call was NOT registered.' }),
          el('button', { class: 'twf-btn big', text: 'OK', onclick: () => box.remove() })
        ])
      ]);
      box.addEventListener('click', (e) => { if (e.target === box) box.remove(); });
      document.body.appendChild(box); setTimeout(() => box.remove(), 9000); return box;
    };
    /** Several enemies named in one chat message -> pick list (one tap = that target). */
    U.showPick = function (players, onPick) {
      const old = document.querySelector('.twf-pick'); if (old) old.remove();
      const box = el('div', { class: 'twf-block twf-ui twf-pick', role: 'dialog', 'aria-label': 'Pick a target' }, [
        el('div', { class: 'box' }, [
          el('h2', { text: '\u260E\uFE0F Which target?' }),
          ...players.map((p) => el('button', { type: 'button', class: 'twf-btn big twf-pick-opt', 'data-target-id': String(p.id), text: p.name + ' [' + p.id + ']', onclick: (e) => { stop(e); box.remove(); onPick(p, e.currentTarget); } })),
          el('button', { type: 'button', class: 'twf-btn twf-pick-cancel', text: 'Cancel', onclick: () => box.remove() })
        ])
      ]);
      box.addEventListener('click', (e) => { if (e.target === box) box.remove(); });
      document.body.appendChild(box); return box;
    };
    U.showTooEarly = function (target, r) {
      const old = document.querySelector('.twf-block'); if (old) old.remove();
      const cap = (engine.settings().hospitalCapMinutes || TWFCallCore.HOSPITAL_CAP_MIN);
      const box = el('div', { class: 'twf-block twf-ui twf-too-early', role: 'alertdialog', 'aria-live': 'assertive' }, [
        el('div', { class: 'box' }, [
          el('h2', { text: '\u26D4 ' + TWFCallCore.CALL_OUT_TOO_EARLY }),
          el('p', null, [el('b', { text: (target && target.name) || 'Target' }), document.createTextNode(' is in hospital for ' + (r && r.remainingSec ? fmtSec(r.remainingSec) : 'more than ' + cap + ' min') + '. Calls open at ' + cap + ' min or less.')]),
          el('p', { class: 'twf-muted', style: 'color:#fecaca', text: 'Your call was NOT registered.' }),
          el('button', { class: 'twf-btn big', text: 'OK', onclick: () => box.remove() })
        ])
      ]);
      box.addEventListener('click', (e) => { if (e.target === box) box.remove(); });
      document.body.appendChild(box);
      setTimeout(() => box.remove(), 9000);
      return box;
    };
    U.showBlocked = function (c) {
      const st = engine.settings();
      const old = document.querySelector('.twf-block'); if (old) old.remove();
      const remaining = c.expiresAt ? Math.max(0, (c.expiresAt - engine.serverNow()) / 1000) : (c.remainingSec || 0);
      const box = el('div', { class: 'twf-block twf-ui', role: 'alertdialog', 'aria-live': 'assertive' }, [
        el('div', { class: 'box' }, [
          el('h2', { text: '\u26D4 ' + (st.alreadyCalledText || 'HIT ALREADY CALLED') }),
          el('p', null, [el('b', { text: c.targetName || 'Target' }), document.createTextNode(' is already called by '), el('b', { text: c.callerName || 'a faction mate' })]),
          el('p', { text: 'Time left on their call: ' + fmtSec(remaining) }),
          el('p', { class: 'twf-muted', style: 'color:#fecaca', text: 'Your callout was NOT sent. Pick another target.' }),
          el('button', { class: 'twf-btn big', text: 'OK', onclick: () => box.remove() })
        ])
      ]);
      box.addEventListener('click', (e) => { if (e.target === box) box.remove(); });
      document.body.appendChild(box);
      setTimeout(() => box.remove(), 9000);
      return box;
    };

    /* ---------- purple INSIDE HIT NEEDED popup (blocked Attack / Start fight on an outside target) ---------- */
    U.showInsideHit = function (ob) {
      const old = document.querySelector('.twf-outside-modal'); if (old) old.remove();
      const g = (ob && ob.guard) || {};
      const box = el('div', { class: 'twf-block twf-outside-modal twf-ui', role: 'alertdialog', 'aria-live': 'assertive' }, [
        el('div', { class: 'box' }, [
          el('h2', { text: '\uD83D\uDFE3 ' + String(g.label || engine.settings().insideHitText || 'Inside Hit Needed').toUpperCase() }),
          el('p', null, [document.createTextNode('This player '), el('b', { text: '[' + ob.target + ']' }), document.createTextNode(' is NOT in the opposing faction. An outside hit here does not help the war.')]),
          g.reason === 'milestone' ? el('p', { text: 'Chain ' + g.current + '/' + g.nextMilestone + ': ' + g.remaining + ' hit' + (g.remaining === 1 ? '' : 's') + ' to the bonus. Save the bonus hit for an enemy.' }) : el('p', { text: 'Outside hits are blocked during war (Settings).' }),
          el('p', { class: 'twf-muted', style: 'color:#e9d5ff', text: 'Your Attack / Start fight click was blocked. Nothing was sent to Torn.' }),
          el('button', { class: 'twf-btn big twf-stay', text: 'Stay Back', onclick: () => box.remove() }),
          el('div', null, [el('button', { type: 'button', class: 'twf-unlock', text: 'Unlock for this target (emergency save)', onclick: () => { UNLOCKED_OUTSIDE.add(String(ob.target)); box.remove(); rerender(); U.toast('Unlocked ' + ob.target + ' for this page load'); } })])
        ])
      ]);
      box.addEventListener('click', (e) => { if (e.target === box) box.remove(); });
      document.body.appendChild(box);
      return box;
    };

    U.toast = function (msg) {
      const t = el('div', { class: 'twf-ui', style: 'position:fixed;z-index:2147483004;left:50%;transform:translateX(-50%);bottom:120px;background:#111827;color:#fff;border:1px solid #374151;padding:8px 12px;border-radius:8px;font-size:12px;max-width:90vw', text: msg });
      document.body.appendChild(t); setTimeout(() => t.remove(), 3200);
    };

    /* ---------- fixed sidebar handle (docked to the right or left edge; never draggable) ---------- */
    U.side = () => (Config.get('sidebarSide') === 'left' ? 'left' : 'right');
    U.pill = el('div', { class: 'twf-pill twf-handle twf-ui side-' + U.side(), title: 'TWF War Callouts', role: 'button', 'aria-label': 'Open TWF War Callouts', 'aria-expanded': 'false' });
    U.pill.addEventListener('click', (e) => { stop(e); U.toggle(); });
    document.body.appendChild(U.pill);
    Store.del('pill_pos'); // old draggable position: no longer used
    U.root = el('div', { class: 'twf-drawer twf-ui side-' + U.side(), 'aria-hidden': 'true' });
    document.body.appendChild(U.root);
    /** Flip handle + drawer to the chosen edge immediately. */
    U.applySide = function () {
      const sd = U.side();
      for (const n of [U.pill, U.root]) { n.classList.toggle('side-right', sd === 'right'); n.classList.toggle('side-left', sd === 'left'); }
      U.pill.removeAttribute('data-sig');
      U.renderPill();
      if (U.open) U.render(true);
    };

    U.renderPill = function () {
      const v = engine.view(), m = v.meta;
      const dotCls = m.mode === 'local' ? 'local' : (m.backup ? 'off' : (engine.lastError ? 'err' : ''));
      let label = m.mode === 'local' || !engine.hasServer() ? 'Local' : (m.backup ? 'Server Offline \u00b7 Local Backup' : 'Server \u00b7 ' + v.watchers + ' Watcher' + (v.watchers === 1 ? '' : 's'));
      if (m.settings.testMode) label += ' \u00b7 TEST';
      const dotTitle = !Config.get('watcherMode') ? 'Watcher off' : 'Watching chat';
      const wst = engine.watcherStatus();
      const wn = engine.watcherCount();
      const cm = engine.callMode();
      const manual = cm.mode === 'manual';
      document.documentElement.classList.toggle('twf-manual-mode', manual);
      const sos = engine.alertHelps().length;
      const inside = engine.outsideGuard().active;
      const sd = U.side();
      U.pill.classList.toggle('hidden', !!U.open);
      U.pill.setAttribute('aria-expanded', U.open ? 'true' : 'false');
      const sig = [label, dotCls, v.calls.length, dotTitle, sos, inside, sd, wst, wn, manual, cm.reason].join('|');
      U.renderWatchersPop();
      if (U.pill.getAttribute('data-sig') === sig) return;
      U.pill.setAttribute('data-sig', sig);
      kids(U.pill, 
        el('span', { class: 'twf-chev', 'aria-hidden': 'true', text: sd === 'left' ? '\u203A' : '\u2039' }),
        el('span', { class: 'twf-hname', text: 'TWF' }),
        el('span', { class: 'twf-dot ' + dotCls, title: dotTitle, 'aria-label': dotTitle }),
        el('span', { class: 'twf-hlabel', text: 'TWF War \u00b7 ' + label }),
        U.watcherCountBtn(wn, 'twf-wcount twf-wbadge', wst === 'live' ? '\uD83D\uDC41 ' + wn : '\uD83D\uDC41 \u2013', wst), // always shown (v1.2.4)
        manual ? el('span', { class: 'twf-manual', title: 'Manual Mode: ' + cm.reason, text: 'Manual Mode' }, [el('small', { class: 'twf-manual-why', text: ' \u00b7 ' + cm.reason })]) : document.createTextNode(''),
        v.calls.length ? el('span', { class: 'twf-count', title: v.calls.length + ' active call(s)', text: String(v.calls.length) }) : document.createTextNode(''),
        sos ? el('span', { class: 'twf-sos', text: 'SOS ' + sos }) : document.createTextNode(''),
        inside ? el('span', { class: 'twf-purple', title: 'Inside Hit Needed', 'aria-label': 'Inside Hit Needed' }) : document.createTextNode(''));
    };

    U.toggle = function () { U.open = !U.open; U.render(true); };

    /* ---------- Call Log side panel (v1.2.3) ---------- */
    /**
     * A tab on the sidebar's inner edge + a collapsible column beside the drawer. Opens/closes ONLY when the user taps
     * the tab (open state remembered per device); nothing else ever expands it. New events while closed (or while open
     * but scrolled down) pulse the tab and bump the unread badge, one per event. Opening clears the badge; closing sets
     * the last-seen marker to the newest entry, so the next event counts from 1 again. Entries are never removed.
     */
    U.logOpen = !!Store.get('calllog_open', false);
    U.logShown = SCAN_LAST_MSGS;
    U.logPrevLatest = null;
    U.logUnseenFrom = 0;
    U.logSeen = function () { return Number(Store.get('calllog_seen', 0)) || 0; };
    U.setLogSeen = function (id) { Store.set('calllog_seen', Number(id) || 0); };
    U.logUnread = function () {
      const seen = U.logSeen();
      return engine.callLog().filter((e) => e.id > seen && U.loud(e)).length;
    };
    U.logAtTop = function () { return !U.logList || (U.logList.scrollTop || 0) <= 4; };
    U.logWrap = el('div', { class: 'twf-ui twf-calllog' });
    U.logTab = el('button', { type: 'button', class: 'twf-ui twf-logtab', 'aria-label': 'Call Log', title: 'Call Log (tap to expand)', onclick: (e) => { stop(e); U.toggleLog(); } });
    U.logPanel = el('div', { class: 'twf-ui twf-logpanel', role: 'region', 'aria-label': 'Call Log' });
    U.logWrap.appendChild(U.logPanel); U.logWrap.appendChild(U.logTab); // panel sits ABOVE the compact bar: expands upward
    /** Notifying events only: silent ones (target hit / hit landed) never ping, badge or toast. */
    U.loud = (e) => TWFCallCore.SILENT_LOG_TYPES.indexOf(e.type) < 0;
    U.toggleLog = function () {
      const latest = engine.callLogLatestId();
      if (U.logOpen) { U.logOpen = false; U.setLogSeen(latest); }            // close: everything up to now is seen
      else { U.logUnseenFrom = U.logSeen(); U.logOpen = true; U.logShown = U.defaultShown(); U.setLogSeen(latest); } // open: clear badge
      Store.set('calllog_open', U.logOpen);
      U.renderLog(true);
    };
    /** v1.3.0 scan range for the expanded log: last 30 entries OR the last 5 minutes, whichever is more ("Show older" for the rest). */
    U.defaultShown = function () {
      const list = engine.callLog(), now = engine.serverNow();
      const recent = list.filter((e) => now - e.at <= SCAN_LAST_MIN * 60000).length;
      return Math.max(SCAN_LAST_MSGS, recent);
    };
    /**
     * v1.3.1: call-offs (manual call-off / chat "never mind" bail-out / officer clear) collapse to ONE line per target:
     * the newest one is shown with a x N count, older call-offs of the same target are folded into it (still stored).
     */
    U.CALLOFF_TYPES = ['called_off', 'released', 'cleared'];
    U.collapseCalloffs = function (list) {
      const seen = new Map(), out = [];
      for (const e of list) {
        if (U.CALLOFF_TYPES.indexOf(e.type) < 0) { out.push(e); continue; }
        const k = String(e.targetId || e.targetName);
        const first = seen.get(k);
        if (first) { first.n += 1; continue; }
        const row = Object.assign({}, e, { n: 1 });
        seen.set(k, row); out.push(row);
      }
      return out;
    };
    /** One Call Log row. A Cry for Help row carries a plain attack link to the ENEMY target (same link as Cry for Help). */
    U.logItem = function (e) {
      const li = el('li', { class: 'twf-log-item ' + e.type + (!U.loud(e) ? ' silent seen' : (e.id > U.logUnseenFrom ? ' unseen' : ' seen')), 'data-id': String(e.id), text: U.logLine(e) + (e.n > 1 ? ' (\u00d7' + e.n + ')' : '') });
      if (e.type === 'help' && e.targetId) {
        li.appendChild(document.createTextNode(' '));
        li.appendChild(el('a', { class: 'twf-log-attack', href: 'https://www.torn.com/loader.php?sid=attack&user2ID=' + encodeURIComponent(e.targetId), text: 'Attack ' + (e.targetName || e.targetId) }));
      }
      return li;
    };
    U.logLine = function (e) { return TWFCallCore.callLogText(e) + ' \u00b7 ' + fmtClock(e.at); };
    U.renderLog = function (force) {
      if (!document.body.contains(U.logWrap)) document.body.appendChild(U.logWrap);
      const list = engine.callLog();
      const latest = list.length ? list[0].id : 0;
      if (U.logPrevLatest === null) {
        U.logPrevLatest = latest;
        if (!Store.get('calllog_seen', null) && Store.get('calllog_seen', null) !== 0) U.setLogSeen(latest); // first run on this device: start at 0 unread
      }
      const freshEvents = list.filter((e) => e.id > U.logPrevLatest && U.loud(e));
      const fresh = freshEvents.length > 0;
      U.logPrevLatest = Math.max(U.logPrevLatest, latest);
      // a manual call-off (button or chat bail-out) and clears notify like a message; target-hit releases stay silent
      const offs = freshEvents.filter((e) => e.type === 'called_off' || e.type === 'released' || e.type === 'cleared');
      if (offs.length === 1) U.toast(TWFCallCore.callLogText(offs[0]));
      else if (offs.length > 1) U.toast(offs.length + ' call-offs: ' + Array.from(new Set(offs.map((e) => e.targetName || e.targetId))).join(', ')); // one toast, never a flood
      if (U.logOpen && U.logAtTop() && latest > U.logSeen()) U.setLogSeen(latest); // open + at top: seen as they arrive
      const unread = U.logUnread();
      if (fresh && unread > 0) { // the "new message" ping: visual only, never opens anything
        U.logTab.classList.remove('twf-ping'); void U.logTab.offsetWidth; U.logTab.classList.add('twf-ping');
        clearTimeout(U.logPingT); U.logPingT = setTimeout(() => U.logTab.classList.remove('twf-ping'), 1600);
      }
      const lastLine = list.length ? U.logLine(list[0]) : 'No calls yet';
      const tabSig = [unread, U.logOpen, lastLine].join('|');
      if (force || U.logTab.getAttribute('data-sig') !== tabSig) {
        U.logTab.setAttribute('data-sig', tabSig);
        U.logTab.setAttribute('aria-expanded', U.logOpen ? 'true' : 'false');
        kids(U.logTab, el('span', { class: 'twf-logtab-label', text: '\uD83D\uDCDC Call Log' + (U.logOpen ? ' \u25BE' : ' \u25B4') }), el('span', { class: 'twf-logtab-last', text: lastLine }),
          unread ? el('span', { class: 'twf-log-badge', 'aria-label': unread + ' unread', text: String(unread) }) : null);
      }
      U.logPanel.classList.toggle('open', U.logOpen);
      if (!U.logOpen) { if (U.logPanel.childElementCount) kids(U.logPanel); U.logList = null; return; }
      const shown = U.collapseCalloffs(list.slice(0, U.logShown));
      const sig = [latest, shown.length, list.length, U.logUnseenFrom, engine.callLogHasMore()].join('|');
      if (!force && U.logPanel.getAttribute('data-sig') === sig && U.logPanel.childElementCount) return;
      if (!force && U.logPanel.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // never clobber typing
      U.logPanel.setAttribute('data-sig', sig);
      const keepScroll = U.logList ? U.logList.scrollTop : 0;
      const more = list.length > shown.length || engine.callLogHasMore();
      U.logList = el('ol', { class: 'twf-log-list' }, shown.length
        ? shown.map((e) => U.logItem(e))
        : [el('li', { class: 'twf-muted', text: 'No call events yet this war.' })]);
      U.logList.addEventListener('scroll', () => {
        if (U.logAtTop()) { const l0 = engine.callLogLatestId(); if (l0 > U.logSeen()) { U.setLogSeen(l0); U.renderLog(true); } }
        if (U.logList.scrollTop + U.logList.clientHeight >= U.logList.scrollHeight - 40 && more) U.showMoreLog();
      });
      kids(U.logPanel,
        el('div', { class: 'twf-log-head' }, [el('b', { text: '\uD83D\uDCDC Call Log' }), el('span', { class: 'twf-muted', text: ' ' + list.length + (engine.callLogHasMore() ? '+' : '') + ' events' }), el('button', { type: 'button', class: 'twf-log-close', 'aria-label': 'Collapse Call Log', text: '\u2715', onclick: (e) => { stop(e); U.toggleLog(); } })]),
        U.quickCall('input'), // the shared call input slot (same box + suggestions as the Active Calls tab)
        U.logList,
        more ? el('button', { type: 'button', class: 'twf-btn twf-log-more', text: 'Show older', onclick: (e) => { stop(e); U.showMoreLog(); } }) : null);
      U.logList.scrollTop = keepScroll;
    };
    U.showMoreLog = async function () {
      const list = engine.callLog();
      if (list.length <= U.logShown) await engine.loadOlderLog();
      U.logShown += 100;
      U.renderLog(true);
    };

    /* ---------- live watcher count + tap-for-names popover (v1.2.3) ---------- */
    U.watcherCountBtn = function (n, cls, text, status) {
      const st = status || 'live';
      const title = st === 'live' ? n + ' watcher' + (n === 1 ? '' : 's') + ' online \u00b7 tap for names' : (st === 'offline' ? 'Server offline' : 'No server connected');
      return el('button', { type: 'button', class: cls + (st === 'live' ? '' : ' twf-wcount-na'), 'data-status': st, title, 'aria-label': st === 'live' ? 'Watchers online: ' + n + '. Show names' : title, 'aria-haspopup': 'dialog',
        onclick: (e) => { stop(e); U.toggleWatchersPop(); } }, [text]);
    };
    U.wpop = null; U.wpopTimer = null;
    U.toggleWatchersPop = function () { if (U.wpop) U.closeWatchersPop(); else U.openWatchersPop(); };
    U.openWatchersPop = function () {
      U.wpop = el('div', { class: 'twf-ui twf-wpop side-' + U.side(), role: 'dialog', 'aria-label': 'Online watchers' });
      document.body.appendChild(U.wpop);
      U.renderWatchersPop(true);
      if (engine.watcherStatus() === 'live') engine.refreshWatchers().then(() => U.renderWatchersPop(true));
      U.wpopTimer = setInterval(() => { engine.refreshWatchers().then(() => U.renderWatchersPop(true)); }, WATCHERS_POLL_MS); // same 5 s cycle while open
    };
    U.closeWatchersPop = function () {
      if (U.wpopTimer) clearInterval(U.wpopTimer);
      U.wpopTimer = null;
      if (U.wpop) U.wpop.remove();
      U.wpop = null;
    };
    U.renderWatchersPop = function (force) {
      if (!U.wpop) return;
      const st = engine.watcherStatus();
      const names = st === 'live' ? (engine.watcherNames() || []) : [];
      const sig = st + '|' + names.map((x) => x.name + ':' + (x.chatLive ? 1 : 0)).join(',');
      if (!force && U.wpop.getAttribute('data-sig') === sig && U.wpop.childElementCount) return;
      U.wpop.setAttribute('data-sig', sig);
      kids(U.wpop,
        el('div', { class: 'twf-wpop-head' }, [el('b', { text: st === 'live' ? '\uD83D\uDC41 Watchers online (' + names.length + ')' : '\uD83D\uDC41 Watchers' }), el('button', { type: 'button', class: 'twf-wpop-close', 'aria-label': 'Close', text: '\u2715', onclick: (e) => { stop(e); U.closeWatchersPop(); } })]),
        st === 'none' ? el('div', { class: 'twf-wpop-na twf-muted', text: 'Not connected to the TWF server \u2014 watcher count needs Server Mode. Add the server URL in Settings or install from the server\u2019s link.' })
        : st === 'offline' ? el('div', { class: 'twf-wpop-na twf-muted', text: 'Server offline \u2014 the watcher count comes back when the TWF server is reachable again (running on Local Backup for now).' })
        : names.length
          ? el('ul', { class: 'twf-wpop-list' }, names.map((x) => el('li', { text: x.name + (x.chatLive ? '' : ' (chat not open)') })))
          : el('div', { class: 'twf-wpop-empty twf-muted', text: 'No watchers online' }));
    };
    // tap outside closes the popover
    document.addEventListener('click', (e) => {
      if (!U.wpop) return;
      const t = e.target;
      if (t && t.closest && (t.closest('.twf-wpop') || t.closest('.twf-wcount'))) return;
      U.closeWatchersPop();
    }, true);

    /* ---------- drawer ---------- */
    U.render = function (force) {
      U.renderPill();
      try { U.renderLog(false); } catch (e) { /* */ }
      if (!document.body.contains(U.root)) document.body.appendChild(U.root);
      if (!U.open) {
        if (U.root.classList.contains('open') || U.root.childElementCount) { U.root.classList.remove('open'); U.root.setAttribute('aria-hidden', 'true'); kids(U.root); }
        return;
      }
      const filled = U.root.childElementCount > 0;
      const active = document.activeElement;
      // never clobber a field while the user types (Settings/Test tabs)
      if (!force && filled && U.root.contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) return;
      if (!force && filled && (U.tab === 'settings' || U.tab === 'test')) return;
      const v = engine.view();
      const oldBody = U.root.querySelector('.twf-body');
      const scroll = oldBody ? oldBody.scrollTop : 0;
      const sosN = engine.alertHelps().length;
      const sd = U.side();
      const tabs = [['calls', 'Active Calls'], ['help', 'Cry for Help' + (sosN ? ' (' + sosN + ')' : '')], ['leader', 'Leader / Ignores'], ['settings', 'Settings'], ['test', 'Test']];
      const closeChev = sd === 'left' ? '\u2039' : '\u203A';
      kids(U.root, 
        el('button', { type: 'button', class: 'twf-pulltab', text: closeChev, 'aria-label': 'Collapse sidebar', onclick: () => U.toggle() }),
        el('header', null, [el('div', null, [el('h3', { style: 'display:inline', text: 'TWF War Callouts' }), el('span', { class: 'twf-mode-badge', text: v.meta.label + (v.meta.settings.testMode ? ' \u00b7 TEST' : '') }),
          (() => { const st = engine.watcherStatus(); return U.watcherCountBtn(engine.watcherCount(), 'twf-wcount twf-wcount-head', st === 'live' ? '\uD83D\uDC41 Watchers: ' + engine.watcherCount() : '\uD83D\uDC41 Watchers: \u2013', st); })()]), el('button', { class: 'twf-close', text: closeChev, 'aria-label': 'Close', title: 'Collapse', onclick: () => U.toggle() })]),
        v.callMode && v.callMode.mode === 'manual' ? el('div', { class: 'twf-manual-banner', role: 'status' }, [el('b', { text: 'Manual Mode' }), ' \u00b7 ' + v.callMode.reason, el('div', { class: 'twf-manual-chatoff', text: '\uD83D\uDEAB Chat calls off \u2014 use \u260E\uFE0F Call Hit buttons and Cry for Help.' })]) : null,
        el('div', { class: 'twf-sub', text: v.meta.rosterLabel + (engine.chatLive ? ' \u00b7 faction chat live' : ' \u00b7 faction chat not visible on this device') + (engine.lastError ? ' \u00b7 ' + engine.lastError : '') }),
        el('div', { class: 'twf-tabs' }, tabs.map(([k, t]) => el('button', { class: (U.tab === k ? 'on' : '') + (k === 'help' && sosN ? ' sos' : ''), 'data-tab': k, text: t, onclick: () => { U.tab = k; U.render(true); } }))),
        el('div', { class: 'twf-body' }, U['tab_' + U.tab](v))
      );
      U.root.classList.add('open'); U.root.removeAttribute('aria-hidden');
      const b = U.root.querySelector('.twf-body'); if (b && scroll) b.scrollTop = scroll;
    };

    U.scanNow = async function () { return { scanned: 0, matched: 0 }; }; // replaced by the chat watcher

    /* ---------- quick "Call Target" box (works with PDA native chat ON; same claim path as everything else) ---------- */
    U.quickCall = function (source) {
      // Typed or pasted text is kept exactly as entered (no maxlength, no trimming / rewriting of the box); only the
      // matcher normalises it to find the target. Shared state U.qcQuery = one input slot wherever it is shown.
      const input = el('input', { type: 'text', class: 'twf-qc-input', placeholder: 'Call a target: type or paste a name / [ID]...', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
      input.value = U.qcQuery || '';
      const list = el('div', { class: 'twf-qc-list' });
      const draw = () => {
        U.qcQuery = input.value;
        const q = input.value.trim();
        if (!q) { kids(list); return; }
        const matches = engine.quickMatches(q, 6);
        if (!matches.length) { kids(list, el('div', { class: 'twf-muted', text: engine.roster().length ? 'No enemy matches "' + q + '"' : 'No enemy roster loaded yet (war page, server roster or Test Mode)' })); return; }
        kids(list, ...matches.map((m) => {
          const p = m.player;
          const c = engine.activeCallFor(p.id);
          const taken = !!c && !Me.is(c.callerId, c.callerName);
          const status = p.state === 'Hospital' ? 'Hosp' : (p.state && p.state !== 'Unknown' ? p.state : '?');
          const btn = taken
            ? el('button', { type: 'button', class: 'twf-blocked', 'aria-disabled': 'true', text: '\u26D4 CALLED', onclick: (e) => { e.preventDefault(); U.showBlocked(c); } })
            : (c ? el('span', { class: 'twf-tag green', text: 'YOUR CALL' })
              : el('button', { type: 'button', class: 'twf-confirm', text: 'Confirm', onclick: async (e) => {
                e.preventDefault();
                const r = await tapClaim({ id: String(p.id), name: p.name }, e.currentTarget, source || 'panel');
                if (r && r.ok) { U.toast('Called ' + p.name); input.value = ''; U.qcQuery = ''; try { input.blur(); } catch (er) { /* */ } U.render(true); U.renderLog(true); } else draw();
              } }));
          return el('div', { class: 'twf-qc-row' + (taken ? ' called' : ''), 'data-target-id': p.id }, [
            el('div', null, [el('b', { text: p.name }), document.createTextNode(' '), el('span', { class: 'st ' + (status === 'Hosp' ? 'hosp' : 'ok'), text: status }),
              taken ? el('div', { class: 'twf-muted', style: 'color:#fca5a5', text: 'ALREADY CALLED by ' + c.callerName }) : el('div', { class: 'twf-muted', text: Math.round(m.score * 100) + '% match' })]),
            btn
          ]);
        }));
      };
      input.addEventListener('input', draw);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const b = list.querySelector('.twf-confirm, .twf-blocked'); if (b) b.click(); } });
      input.addEventListener('paste', () => setTimeout(draw, 0)); // paste is taken as-is
      draw();
      return el('div', { class: 'twf-card' }, [el('div', { class: 'twf-field', style: 'margin:0' }, [el('label', { text: 'Call Target' }), input]), list]);
    };

    U.diagText = function () {
      const cs = engine.chatStatus;
      let chat = !Config.get('watcherMode') ? 'watcher off' : (cs && cs.boxes ? 'Faction box connected (' + cs.msgs + ' msgs)' : 'Faction box not open');
      return 'Chat: ' + chat + ' \u00b7 Roster: ' + engine.roster().length + ' targets';
    };

    U.tab_calls = function (v) {
      const g = engine.outsideGuard();
      const chainTag = g.active ? el('div', { class: 'twf-chain-tag', text: '\uD83D\uDFE3 ' + (g.reason === 'milestone' ? 'Chain ' + g.current + '/' + g.nextMilestone + ' \u00b7 ' : '') + g.label }) : null;
      const out = [chainTag, el('div', { class: 'twf-diag twf-muted', style: 'margin:0 0 6px;font-size:11px', text: U.diagText() }), U.quickCall(), el('button', { class: 'twf-btn big blue', text: '\u21BB Scan Chat Now', onclick: async () => { const n = await U.scanNow(); U.toast(n.scanned ? 'Scanned ' + n.scanned + ' faction message(s): ' + n.matched + ' callout event(s)' : 'No faction chat visible. Open the Faction chat tab (and turn off Torn PDA popup chat on this device).'); U.render(true); } })];
      if (!v.calls.length) out.push(el('div', { class: 'twf-muted', text: 'No active calls. They show up here when someone types e.g. "I\'m on <name>" or "<name> is mine" in faction chat.' }));
      // v1.3.1: my own active calls first, then everyone else's (newest first inside each group)
      const ordered = v.calls.slice().sort((a, b) => (Me.is(b.callerId, b.callerName) ? 1 : 0) - (Me.is(a.callerId, a.callerName) ? 1 : 0) || (b.createdAt || 0) - (a.createdAt || 0));
      for (const c of ordered) {
        const mine = Me.is(c.callerId, c.callerName);
        out.push(el('div', { class: 'twf-card ' + (mine ? 'mine' : 'other') }, [
          el('div', { class: 'twf-row' }, [
            el('b', { text: c.targetName }), el('span', { class: 'twf-tag ' + (mine ? 'green' : 'red'), text: mine ? (v.meta.settings.yourCallText || 'YOUR CALL') : 'by ' + c.callerName }),
            c.onPop && !c.sawOutOfHospital ? el('span', { class: 'twf-tag amber', text: v.meta.settings.onPopText || 'ON POP' }) : null,
            el('span', { class: 'twf-muted', 'data-twf-countdown': c.expiresAt, text: fmtSec(c.remainingSec) })
          ]),
          c.rawText ? el('div', { class: 'twf-raw', text: '\u201C' + c.rawText + '\u201D' }) : null,
          c.steals && c.steals.length ? el('div', { class: 'twf-stolen', text: '\u26A0 STOLEN by ' + Array.from(new Set(c.steals.map((x) => x.thiefName || x.thiefId))).join(', ') }) : null,
          el('div', { class: 'twf-muted', text: 'match ' + Math.round((c.score || 0) * 100) + '% \u00b7 ' + fmtTime(c.messageTs) + (c.conflicts && c.conflicts.length ? ' \u00b7 blocked competing call(s): ' + c.conflicts.map((x) => x.callerName).join(', ') : '') }),
          el('div', { class: 'twf-row', style: 'margin-top:4px' }, [
            // War Mode: only the caller can finish / clear their call. Test Mode: anyone can delete test calls.
            mine ? el('button', { class: 'twf-btn red twf-calloff', text: 'Call Off', onclick: () => engine.callOff(c.id) }) : null,
            mine ? el('button', { class: 'twf-btn green', text: 'Done', onclick: () => engine.action(c.id, 'done') }) : null,
            !mine && v.meta.settings.testMode ? el('button', { class: 'twf-btn red twf-test-delete', text: 'Delete (Test)', onclick: () => engine.action(c.id, 'clear') }) : null,
            !mine && !v.meta.settings.testMode && engine.isOfficer() ? el('button', { class: 'twf-btn red twf-officer-delete', text: 'Delete', title: 'Allowed for ' + (v.meta.settings.deleteRoles || []).join(' / '), onclick: () => engine.action(c.id, 'clear') }) : null,
            mine ? el('button', { class: 'twf-btn amber twf-cfh', text: 'Cry for Help', onclick: () => tapCryForHelp(c) }) : null,
            el('a', { class: 'twf-btn', href: '/profiles.php?XID=' + encodeURIComponent(c.targetId), text: 'Profile' })
          ])
        ]));
      }
      return out;
    };

    function helpCard(x, roster) {
      const h = x.help;
      const live = roster.find((p) => String(p.id) === String(h.targetId));
      const status = live ? (live.state === 'Hospital' ? 'Hosp' : live.state) : '';
      const atk = 'https://www.torn.com/loader.php?sid=attack&user2ID=' + encodeURIComponent(h.targetId);
      return el('div', { class: 'twf-card twf-help-card' + (x.vis.visible ? '' : ' filtered'), 'data-help-id': h.id }, [
        el('div', { class: 'twf-row' }, [
          el('b', { text: '\uD83C\uDD98 ' + h.requesterName }), el('span', { text: 'needs help on' }),
          el('b', { text: h.targetName + ' [' + h.targetId + ']' }),
          status ? el('span', { class: 'twf-tag ' + (status === 'Hosp' ? 'red' : 'green'), text: status }) : null,
          el('span', { class: 'twf-muted', 'data-twf-countdown': h.expiresAt, text: fmtSec(h.remainingSec) })
        ]),
        h.text ? el('div', { class: 'twf-raw', text: '\u201C' + h.text + '\u201D' }) : null,
        el('div', { class: 'twf-stat-chip ' + (x.vis.visible ? 'ok' : 'no'), text: (x.own || !x.vis.visible ? (x.vis.visible ? 'Shown: ' : 'Hidden: ') : '') + (x.vis.label || '') + (x.vis.reason === 'higher_stats' ? ' (higher)' : '') }),
        el('div', { class: 'twf-row', style: 'margin-top:4px' }, [
          el('a', { class: 'twf-btn big red twf-help-attack', href: atk, text: 'Attack ' + h.targetName }),
          el('a', { class: 'twf-btn', href: 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(h.targetId), text: 'Profile' }),
          el('button', { class: 'twf-btn twf-help-clear', text: 'Clear', onclick: () => engine.clearHelp(h.id) })
        ])
      ]);
    }

    U.tab_help = function () {
      const roster = engine.roster();
      const all = engine.helpView();
      const shown = all.filter((x) => x.vis.visible || x.own);
      const hidden = all.filter((x) => !x.vis.visible && !x.own);
      // Send a Cry for Help (manual button, no chat needed)
      const input = el('input', { type: 'text', class: 'twf-help-input', placeholder: 'Who do you need help on? (name or [ID])', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
      input.value = U.helpQuery || '';
      const tstat = engine.settings().testMode ? el('input', { type: 'text', class: 'twf-help-teststat', placeholder: 'Test Mode: target battle stats (e.g. 50m)' }) : null;
      if (tstat) tstat.value = U.helpTestStat || '';
      const list = el('div');
      const draw = () => {
        U.helpQuery = input.value; if (tstat) U.helpTestStat = tstat.value;
        const q = input.value.trim();
        if (!q) { kids(list); return; }
        const ms = engine.quickMatches(q, 5);
        kids(list, ...(ms.length ? ms.map((m) => el('div', { class: 'twf-qc-row' }, [
          el('div', null, [el('b', { text: m.player.name }), document.createTextNode(' [' + m.player.id + ']')]),
          el('button', { type: 'button', class: 'twf-btn amber twf-cfh-send', text: 'Cry for Help', onclick: async () => {
            const r = await engine.requestHelp({ targetId: String(m.player.id), targetName: m.player.name, source: 'button', targetBattleStats: tstat ? tstat.value : undefined });
            if (r.ok) { U.toast('Cry for Help sent: ' + m.player.name); U.helpQuery = ''; } else U.toast('Cry for Help failed: ' + r.result);
            U.render(true);
          } })
        ])) : [el('div', { class: 'twf-muted', text: 'No enemy matches' })]));
      };
      input.addEventListener('input', draw); if (tstat) tstat.addEventListener('input', () => { U.helpTestStat = tstat.value; });
      draw();
      const filterOn = Config.get('helpStatFilter') !== false;
      const my = engine.myStats();
      const out = [
        el('div', { class: 'twf-card' }, [el('label', { class: 'twf-muted', text: 'Send Cry for Help' }), input, tstat, list]),
        el('div', { class: 'twf-row twf-muted' }, [(() => { const c = el('input', { type: 'checkbox', class: 'twf-help-filter' }); c.checked = filterOn; c.addEventListener('change', () => { Config.user.helpStatFilter = c.checked; Config.save(); U.render(true); }); return c; })(),
          el('span', { text: 'Only show if target\u2019s stats are lower than mine (' + (my ? formatStatNumber(my) : 'not set') + ')' })])
      ];
      if (!shown.length) out.push(el('div', { class: 'twf-muted', text: 'No cries for help right now.' }));
      shown.forEach((x) => out.push(helpCard(x, roster)));
      if (hidden.length) {
        const why = !my ? 'Set your battle stats in Settings to match enemies' : hidden.length + ' hidden (higher than your ' + formatStatNumber(my) + ' stats or unknown)' + (!Config.get('tornStatsKey') && !Config.get('ffScouterKey') ? ' \u00b7 add a TornStats / FF Scouter key in Settings' : '');
        out.push(el('div', { class: 'twf-muted twf-help-hidden-note', text: why }));
        out.push(el('button', { class: 'twf-btn', text: U.showFiltered ? 'Hide filtered' : 'Show filtered', onclick: () => { U.showFiltered = !U.showFiltered; U.render(true); } }));
        if (U.showFiltered) hidden.forEach((x) => out.push(helpCard(x, roster)));
      }
      return out;
    };

    U.tab_leader = function (v) {
      const sum = el('table', { class: 'twf-table' }, [
        el('tr', null, ['Member', 'Calls', 'Hosp/Done', 'Expired', 'Bailed', 'Conflicts', 'Stole', 'Follow-thru'].map((h) => el('th', { text: h })))
      ].concat((v.summary || []).map((t) => el('tr', null, [t.name || t.key, t.calls || 0, t.completed || 0, t.expired || 0, t.bailouts || 0, t.conflicts || 0, t.steals || 0, (t.followThrough || 0) + '%']
        .map((x, i) => el('td', { text: String(x), class: i === 6 ? 'twf-stole' : null, style: (i === 3 || i === 6) && Number(x) > 0 ? 'color:#fca5a5;font-weight:800' : null }))))));
      const steals = (v.steals || []).slice(0, 30);
      const stealList = el('div', { class: 'twf-steals' }, steals.length
        ? steals.map((x) => el('div', { class: 'twf-steal-row' }, [el('b', { style: 'color:#fca5a5', text: x.thiefName || x.thiefId }), document.createTextNode(' stole ' + (x.callerName || '?') + '\u2019s call on ' + (x.targetName || x.targetId) + ' \u00b7 ' + fmtTime(x.at))]))
        : [el('div', { class: 'twf-muted', text: 'No hit steals logged.' })]);
      const log = el('table', { class: 'twf-table' }, [
        el('tr', null, ['Time', 'Caller', 'Target', 'Outcome'].map((h) => el('th', { text: h })))
      ].concat((v.log || []).slice(0, 80).map((c) => el('tr', null, [fmtTime(c.messageTs), c.callerName, c.targetName, c.outcome || TWFCallCore.outcomeLabel(c)].map((x) => el('td', { text: String(x || '') }))))));
      return [el('h4', { text: 'Missed / Expired Summary (who is ignoring calls)' }), sum, el('h4', { text: 'Hit Steals (pressed Start fight on someone else\u2019s call)' }), stealList, el('h4', { text: 'Recent Call Log' }), log];
    };

    function field(label, input) { return el('div', { class: 'twf-field' }, [el('label', { text: label }), input]); }

    /** Settings note explaining Watcher Mode's automatic state on this device. */
    U.watcherNote = function () {
      const manual = Store.get('watcher_manual', '');
      const auto = Store.get('watcher_auto', null);
      const det = AUTO_WATCH.last || detectWebChat(document, W);
      let text;
      if (manual === 'off') text = 'Watcher Mode is OFF by your choice on this device, so it will not be turned on automatically. Tick the box and save to turn it back on.';
      else if (auto && Config.get('watcherMode')) text = (auto.wasOn ? 'Watcher Mode is on and confirmed automatically: ' : 'Watcher Mode was turned on automatically: ') + (auto.reason || det.reason) + '. Torn PDA\u2019s own settings can\u2019t be read by page scripts, so this is detected from the page.';
      else text = 'Automatic Watcher Mode: ' + det.reason + '.';
      return el('div', { class: 'twf-muted twf-watcher-note', text });
    };

    U.tab_settings = function () {
      const st = engine.settings();
      const inp = {};
      const txt = (k, v, type) => (inp[k] = el('input', { type: type || 'text', value: v == null ? '' : String(v), autocomplete: 'off' }));
      const area = (k, list) => { const t = el('textarea'); t.value = (list || []).join('\n'); inp[k] = t; return t; };
      const chk = (k, v) => { const c = el('input', { type: 'checkbox' }); c.checked = !!v; inp[k] = c; return c; };
      const mode = el('select', null, [el('option', { value: 'server', text: 'Server (shared, default)' }), el('option', { value: 'local', text: 'Local Chat (standalone / testing / backup)' })]);
      mode.value = engine.mode; inp.mode = mode;
      const ohm = el('select', { class: 'twf-outside-mode' }, [el('option', { value: 'milestone', text: 'Auto within milestone range (default)' }), el('option', { value: 'always', text: 'Always ON during war' }), el('option', { value: 'off', text: 'Off' })]);
      ohm.value = st.outsideHitMode; inp.outsideHitMode = ohm;
      const sideSel = el('select', { class: 'twf-sidebar-side' }, [el('option', { value: 'right', text: 'Right (default)' }), el('option', { value: 'left', text: 'Left' })]);
      sideSel.value = U.side(); inp.sidebarSide = sideSel;
      sideSel.addEventListener('change', () => { Config.user.sidebarSide = sideSel.value === 'left' ? 'left' : 'right'; Config.save(); U.applySide(); });
      const mmin = el('select', { class: 'twf-milestone-min' }, [10, 25, 50, 100, 250, 500, 1000].concat([10, 25, 50, 100, 250, 500, 1000].indexOf(st.milestoneMin) < 0 ? [st.milestoneMin] : []).map((n) => el('option', { value: String(n), text: String(n) + (n === 10 ? ' (default)' : '') })));
      mmin.value = String(st.milestoneMin); inp.milestoneMin = mmin;
      const saveBtn = el('button', { class: 'twf-btn big green', text: engine.mode === 'server' ? 'Save & Sync to Server' : 'Save Locally', onclick: async () => {
        const u = Config.user;
        u.autoFailover = inp.autoFailover.checked;
        const watcherChanged = inp.watcherMode.checked !== !!Config.get('watcherMode');
        if (watcherChanged) Store.set('watcher_manual', inp.watcherMode.checked ? 'on' : 'off'); // manual override, this device
        u.watcherMode = inp.watcherMode.checked;
        if (watcherChanged) { Config.save(); if (u.watcherMode) engine.heartbeat(); else engine.watcherOff(); } // count updates instantly
        u.serverUrl = inp.serverUrl.value.trim(); u.factionPasscode = inp.factionPasscode.value; u.adminPasscode = inp.adminPasscode.value;
        u.localApiKey = inp.localApiKey.value.trim(); u.myName = inp.myName.value.trim();
        u.myBattleStats = inp.myBattleStats.value.trim(); u.tornStatsKey = inp.tornStatsKey.value.trim(); u.ffScouterKey = inp.ffScouterKey.value.trim();
        u.helpStatFilter = inp.helpStatFilter.checked;
        u.sidebarSide = inp.sidebarSide.value === 'left' ? 'left' : 'right';
        const shared = {
          triggerPhrases: lines(inp.triggerPhrases.value), suffixTriggers: lines(inp.suffixTriggers.value), clearPhrases: lines(inp.clearPhrases.value),
          bailoutPhrases: lines(inp.bailoutPhrases.value), helpPhrases: lines(inp.helpPhrases.value), deleteRoles: lines(inp.deleteRoles.value),
          overlayText: inp.overlayText.value.trim(), yourCallText: inp.yourCallText.value.trim(), stopBannerPrefix: inp.stopBannerPrefix.value.trim(),
          fallbackMinutes: Number(inp.fallbackMinutes.value) || 6, helpTimeoutMinutes: Number(inp.helpTimeoutMinutes.value) || 3, cancelWindowMinutes: Number(inp.cancelWindowMinutes.value) || 5,
          pollIntervalSec: Number(inp.pollIntervalSec.value) || 10, fuzzyThreshold: Number(inp.fuzzyThreshold.value) || 0.62,
          outsideHitMode: inp.outsideHitMode.value, milestoneLeadHits: Math.max(1, Math.floor(Number(inp.milestoneLeadHits.value)) || 2),
          milestoneMin: Math.max(1, Math.floor(Number(inp.milestoneMin.value)) || 10), insideHitText: inp.insideHitText.value.trim() || 'Inside Hit Needed'
        };
        Object.assign(u, shared); Config.save(); U.applySide();
        if (u.myName) Me.name = u.myName;
        if (inp.mode.value !== engine.mode) engine.setMode(inp.mode.value);
        if (engine.isServer()) {
          try {
            const r = await Http.json('PUT', engine.url('/api/settings'), engine.adminHeaders(), shared);
            U.toast(r.status === 200 ? 'Saved & synced to every TWF member' : (r.status === 403 ? 'Saved on this phone. Syncing needs the Admin Passcode.' : 'Saved on this phone. Sync failed (HTTP ' + r.status + ')'));
            await engine.poll();
          } catch (e) { U.toast('Saved on this phone. Sync failed: ' + e.message); }
        } else U.toast('Saved locally');
        U.render(true);
      } });
      return [
        field('Mode', mode),
        el('div', { class: 'twf-warmode-line twf-card', role: 'status', text: engine.warModeLine() }),
        field('Sidebar side (this phone only)', sideSel),
        el('div', { class: 'twf-row' }, [chk('autoFailover', Config.get('autoFailover')), el('span', { text: 'Auto-failover to Local Backup if the server goes down' })]),
        el('div', { class: 'twf-row' }, [chk('watcherMode', Config.get('watcherMode')), el('span', { text: 'Watcher Mode (read faction chat for calls)' })]),
        U.watcherNote(),
        el('div', { class: 'twf-muted twf-compliance', text: 'Watcher Mode reads faction chat continuously, also while the tab is idle or in the background, and sends a heartbeat every ' + (Config.get('heartbeatSec') || 20) + ' s. This conflicts with Torn\u2019s January 2026 scripting rules on unattended / background scraping; TWF chose to run it this way. No notifications, sounds, auto-navigation or auto-clicking. Discord Cry for Help pings go out only when someone presses a Cry for Help button, never from chat.' }),
        field('Server URL', txt('serverUrl', Config.get('serverUrl'))),
        field('Faction Passcode', txt('factionPasscode', Config.get('factionPasscode'), 'password')),
        field('Admin Passcode (only needed to change shared settings)', txt('adminPasscode', Config.get('adminPasscode'), 'password')),
        field('Callout triggers, prefix (one per line: "I\'m on <name>")', area('triggerPhrases', st.triggerPhrases)),
        field('Callout triggers, suffix ("<name> is mine")', area('suffixTriggers', st.suffixTriggers)),
        field('Caller bail-out phrases (same caller only, within the bail-out window)', area('bailoutPhrases', st.bailoutPhrases)),
        field('Cry for Help phrases (one per line)', area('helpPhrases', st.helpPhrases)),
        field('War Mode delete roles (one per line)', area('deleteRoles', st.deleteRoles)),
        U.cooldownField(st),
        U.statRatioField(st),
        el('h4', { text: 'Inside Hit Needed (outside-hit block)' }),
        field('Outside-hit block ("Inside Hit Needed")', ohm),
        field('Milestone warning range (hits before bonus, default 2)', txt('milestoneLeadHits', st.milestoneLeadHits, 'number')),
        field('Minimum chain milestone to guard', mmin),
        field('Outside-hit overlay text', txt('insideHitText', st.insideHitText)),
        field('Clear / done phrases', area('clearPhrases', st.clearPhrases)),
        field('Overlay text (someone else\'s call)', txt('overlayText', st.overlayText)),
        field('Your Call text', txt('yourCallText', st.yourCallText)),
        field('Profile STOP banner prefix', txt('stopBannerPrefix', st.stopBannerPrefix)),
        field('Fallback timer (minutes)', txt('fallbackMinutes', st.fallbackMinutes, 'number')),
        field('Cry for Help timeout (minutes, default 3)', txt('helpTimeoutMinutes', st.helpTimeoutMinutes, 'number')),
        field('Bail-out window (minutes)', txt('cancelWindowMinutes', st.cancelWindowMinutes, 'number')),
        field('Poll interval (seconds)', txt('pollIntervalSec', st.pollIntervalSec, 'number')),
        field('Fuzzy threshold (0.3 to 0.99, default 0.62)', txt('fuzzyThreshold', st.fuzzyThreshold, 'number')),
        field('Optional Local Torn API key (Public/Limited; Local + Test Mode only; stays on this phone)', txt('localApiKey', Config.get('localApiKey'), 'password')),
        el('h4', { text: 'Cry for Help battle-stat filter' }),
        el('div', { class: 'twf-row' }, [chk('helpStatFilter', Config.get('helpStatFilter') !== false), el('span', { text: 'Only show cries for help if target\u2019s battle stats are lower than mine' })]),
        field('My Total Battle Stats (e.g. 250m, 1.4b; auto-filled from a Limited key' + (Store.get('my_bs_auto', 0) ? ': ' + formatStatNumber(Store.get('my_bs_auto', 0)) : '') + ')', txt('myBattleStats', Config.get('myBattleStats'))),
        field('TornStats API key (optional: faction spy totals)', txt('tornStatsKey', Config.get('tornStatsKey'), 'password')),
        field('FF Scouter API key (optional: battle stat estimates)', txt('ffScouterKey', Config.get('ffScouterKey'), 'password')),
        field('Your Torn name (only if auto-detect is wrong; detected: ' + (Me.name || 'not detected') + ')', txt('myName', Config.get('myName'))),
        saveBtn,
        el('div', { class: 'twf-muted', text: 'v' + VERSION + ' \u00b7 storage: ' + Store.backend + ' \u00b7 http: ' + Http.transport() + ' \u00b7 watcher ' + engine.watcherId })
      ];
    };

    U.tab_test = function () {
      const st = engine.settings();
      const ta = el('textarea', { placeholder: 'Type a sample chat message, e.g. I\'m on Johnnyy' });
      ta.value = U.lastTest || '';
      const custom = el('textarea', { placeholder: 'Optional custom test roster, one name per line (blank = current enemy / Test Mode roster)' });
      custom.value = U.customRoster || '';
      const out = el('div', { class: 'twf-card' }, [el('span', { class: 'twf-muted', text: 'Result appears here.' })]);
      const rosterFor = () => {
        const ls = lines(custom.value);
        return ls.length ? ls.map((n, i) => ({ id: String(8000001 + i), name: n, state: 'Okay', until: 0 })) : engine.roster();
      };
      const run = () => {
        U.lastTest = ta.value; U.customRoster = custom.value;
        const roster = rosterFor();
        const r = TWFMatcher.parseMessage(ta.value, roster, st);
        const sug = TWFMatcher.suggestForDraft(ta.value, roster, st);
        const dup = engine.duplicateCheck(ta.value);
        const tops = (r.suggestions && r.suggestions.length ? r.suggestions : (sug ? sug.suggestions : []));
        kids(out, 
          el('div', null, [el('b', { text: 'Type: ' }), el('span', { class: 'twf-tag ' + (r.type === 'call' ? 'green' : r.type === 'none' ? 'amber' : 'blue'), text: r.type.toUpperCase() }), r.reason ? el('span', { class: 'twf-muted', text: ' (ignored: ' + r.reason + ')' }) : null]),
          el('div', { text: 'Trigger: ' + (r.phrase || '\u2014') + ' \u00b7 candidate: ' + (r.candidate || '\u2014') }),
          el('div', { text: 'Target: ' + (r.target ? r.target.name + ' [' + r.target.id + ']' : '\u2014') + ' \u00b7 confidence ' + Math.round((r.score || 0) * 100) + '%' }),
          dup ? el('div', { class: 'twf-tag red', text: 'WOULD BE BLOCKED: already called by ' + dup.callerName }) : null,
          el('div', { class: 'twf-muted', text: 'Top matches: ' + (tops.map((s) => s.player.name + ' ' + Math.round(s.score * 100) + '%').join(', ') || '\u2014') + ' \u00b7 roster ' + roster.length })
        );
        return r;
      };
      const testToggle = el('input', { type: 'checkbox' }); testToggle.checked = !!st.testMode;
      testToggle.addEventListener('change', async () => {
        if (engine.isServer()) {
          const r = await Http.json('PUT', engine.url('/api/settings'), engine.adminHeaders(), { testMode: testToggle.checked }).catch(() => ({ status: 0 }));
          if (r.status !== 200) U.toast('Server Test Mode needs the Admin Passcode (HTTP ' + r.status + ')');
          await engine.poll();
        } else {
          Config.user.testMode = testToggle.checked; Config.save(); engine.resetTestRoster();
          await engine.refreshApiRoster();
        }
        U.render(true);
      });
      return [
        el('div', { class: 'twf-card' }, [el('div', { class: 'twf-row' }, [testToggle, el('b', { text: 'Test Mode' })]),
          el('div', { class: 'twf-tag ' + (st.testMode ? 'amber' : 'blue'), text: engine.rosterLabel() }),
          el('div', { class: 'twf-muted', text: 'Test Mode loads the last faction TWF fought and its real live roster (Torn public API: rankedwars, then wars, then v1 fallback). Server Mode uses the server\'s key; Local Mode uses your optional local key, or the editable sample roster if no key is set.' })]),
        el('div', { class: 'twf-card twf-chain-sim' }, [
          el('b', { text: 'Simulate Chain Count (Test Mode)' }),
          el('div', { class: 'twf-row' }, [
            (U.chainInput = el('input', { type: 'number', class: 'twf-test-chain', placeholder: 'e.g. 96', value: Store.get('test_chain', 0) ? String(Store.get('test_chain', 0)) : '' })),
            el('button', { class: 'twf-btn purple twf-set-chain', text: 'Set Test Chain', onclick: () => { const n = engine.setTestChain(U.chainInput.value); U.toast(n ? 'Test chain set to ' + n + (st.testMode ? '' : ' (turn on Test Mode to use it)') : 'Test chain cleared'); rerender(); U.render(true); } }),
            el('button', { class: 'twf-btn', text: 'Clear', onclick: () => { engine.setTestChain(0); rerender(); U.render(true); } })
          ]),
          (() => { const g = engine.outsideGuard(); return el('div', { class: 'twf-muted', text: 'Guard: ' + (g.active ? 'ACTIVE (' + (g.reason === 'milestone' ? 'chain ' + g.current + '/' + g.nextMilestone + ', ' + g.remaining + ' to bonus' : g.reason) + ')' : 'inactive (' + g.reason + ')') + ' \u00b7 mode ' + st.outsideHitMode + ', range ' + st.milestoneLeadHits + ', min ' + st.milestoneMin }); })()
        ]),
        field('Test Callout Simulator', ta),
        field('Custom test roster', custom),
        el('div', { class: 'twf-row' }, [
          el('button', { class: 'twf-btn blue', text: 'Parse + Match', onclick: run }),
          el('button', { class: 'twf-btn green', text: 'Run as my chat message', onclick: async () => {
            const r = run();
            const dup = engine.duplicateCheck(ta.value);
            if (dup) { U.showBlocked(dup); return; }
            const res = await engine.onChatMessage({ text: ta.value, callerId: Me.id, callerName: Me.name || 'Me', force: true });
            U.toast('Engine: ' + (res.result || 'ok') + (r.target ? ' \u2192 ' + r.target.name : ''));
            if (res.conflict) U.showBlocked(res.conflict);
          } })
        ]),
        out
      ];
    };
    return U;
  }

  /* ------------------------------ Overlay renderer (war list / profile / attack) ------------------------------ */
  let ENGINE_REF = null;
  const ATTACK_BTN_SEL = 'a[href*="loader.php?sid=attack"], a[href*="page.php?sid=attack"], [id*="button0-profile-"], .profile-button-attack, [aria-label*="Attack" i], a[href*="user2ID="]';

  let UI_REF = null;
  let CHAT_REF = null; // chat watcher (faction chat post after a confirmed phone-button call)
  const PHONE_SOURCES = ['profile_phone', 'chat_phone'];
  function rerender() { if (!ENGINE_REF) return; const v = ENGINE_REF.view(); renderOverlay(v.calls, v.meta); if (UI_REF) UI_REF.render(false); }
  function stop(e) { if (!e) return; e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation(); }

  /** Dibs: same claim path as chat + panel (server /api/claim, or local store). Race -> red popup with the winner. */
  async function tapClaim(target, btn, source) {
    if (!ENGINE_REF) return null;
    if (btn) btn.disabled = true;
    let r;
    let sc = null;
    try {
      const existing = ENGINE_REF.activeCallFor(target.id);
      // already-called block first (instant); then the battle stat range check (unknown -> allowed + small note)
      if (!existing) sc = await ENGINE_REF.statCheck(target.id);
      r = await ENGINE_REF.claim(target, '', source || 'button', sc ? { callerStats: sc.callerStats, targetStats: sc.targetStats } : null);
    } catch (e) { r = { ok: false, error: e.message }; }
    if (btn) btn.disabled = false;
    if (!r.ok) {
      if (r.conflict && UI_REF) UI_REF.showBlocked(r.conflict);
      else if (r.tooEarly && UI_REF) UI_REF.showTooEarly(target, r);
      else if (r.tooStrong && UI_REF) UI_REF.showTooStrong(target, r);
      else if (r.notOpen && UI_REF) UI_REF.toast(r.message);
      else if (UI_REF) UI_REF.toast(r.error === 'unknown_me' ? 'Set your Torn name in TWF Settings first' : 'Could not call hit: ' + (r.error || 'error'));
    } else if (!r.already && PHONE_SOURCES.indexOf(source) >= 0 && CHAT_REF) {
      // v1.3.0: a phone button (profile ☎️ / chat ☎️) stamps the time and posts the call to faction chat (one tap = one message)
      try { CHAT_REF.postToFactionChat('\u260E\uFE0F Calling ' + target.name + ' [' + target.id + '] \u00b7 ' + fmtClock((r.call && r.call.createdAt) || Date.now())); } catch (e) { /* */ }
    }
    if (r.ok && !r.already && sc && sc.result === 'unknown' && UI_REF) UI_REF.note('stats unknown');
    rerender();
    return r;
  }
  async function tapCallOff(call) { if (ENGINE_REF) await ENGINE_REF.callOff(call.id); rerender(); }
  /** Manual "Cry for Help" on my own call: releases it and asks TWF to jump in (source 'button'). */
  async function tapCryForHelp(call) {
    if (!ENGINE_REF || !call) return null;
    const r = await ENGINE_REF.requestHelp({ targetId: String(call.targetId), targetName: call.targetName, callId: call.id, source: 'button' });
    if (UI_REF) UI_REF.toast(r.ok ? 'Cry for Help sent: TWF can now hit ' + call.targetName : 'Cry for Help failed: ' + r.result);
    rerender();
    return r;
  }
  /** In-page Cry for Help banner (foreground page DOM only: no Notification API, no sound, no navigation). */
  /** Dismissed help ids, persisted per phone (a Dismiss survives page loads / navigation). */
  const DISMISSED_HELP = {
    get() { const m = Store.get('dismissed_helps', {}) || {}; return m && typeof m === 'object' ? m : {}; },
    has(id) { return !!this.get()[id]; },
    add(id) {
      const m = this.get(), now = Date.now();
      m[id] = now;
      for (const k of Object.keys(m)) if (now - m[k] > 3600000) delete m[k];
      Store.set('dismissed_helps', m);
    }
  };
  /** Newest first, ties by id: the banner never flips between helps when server / local order differs. */
  function sortHelps(items) { return items.slice().sort((a, b) => (b.help.createdAt || 0) - (a.help.createdAt || 0) || String(a.help.id).localeCompare(String(b.help.id))); }
  /** One timer at the earliest help expiry: the banner, tab card and SOS badge vanish exactly at 0:00. */
  let helpExpiryTimer = 0, helpExpiryAt = 0;
  function scheduleHelpExpiry() {
    if (!ENGINE_REF) return;
    const next = (ENGINE_REF.view().helps || []).reduce((m, h) => Math.min(m, Number(h.expiresAt) || Infinity), Infinity);
    if (!Number.isFinite(next) || next === helpExpiryAt) return;
    if (helpExpiryTimer) clearTimeout(helpExpiryTimer);
    helpExpiryAt = next;
    const wait = Math.max(0, next - ENGINE_REF.serverNow()) + 20;
    helpExpiryTimer = setTimeout(() => {
      helpExpiryTimer = 0; helpExpiryAt = 0;
      try { ENGINE_REF.pruneHelps(); renderHelpBanner(); if (UI_REF) { UI_REF.renderPill(); UI_REF.render(false); } } catch (e) { /* page gone */ }
    }, Math.min(wait, 2147483000));
  }
  /** Top offset below any profile / attack banner or bar, so the help banner never overlaps them. */
  function helpBannerTop() {
    let top = 6;
    for (const sel of ['.twf-banner', '.twf-pbar']) {
      const n = document.querySelector(sel);
      if (!n) continue;
      let bottom = 0;
      try { const r = n.getBoundingClientRect(); bottom = r && r.height ? r.bottom : 0; } catch (e) { /* */ }
      top = Math.max(top, bottom ? Math.round(bottom) + 6 : top + (sel === '.twf-banner' ? 58 : 52));
    }
    return top;
  }
  /**
   * In-page Cry for Help banner. Stable node: rebuilt only when the visible help set changes (never per tick);
   * the 1 s countdown ticker updates only its [data-twf-countdown] span.
   */
  function renderHelpBanner() {
    if (!ENGINE_REF) return;
    const items = sortHelps(ENGINE_REF.alertHelps().filter((x) => !DISMISSED_HELP.has(x.help.id)));
    let b = document.querySelector('.twf-help-banner');
    scheduleHelpExpiry();
    if (!items.length) { if (b) b.remove(); return; }
    const x = items[0], h = x.help;
    if (!b) { b = el('div', { class: 'twf-help-banner twf-ui', role: 'status' }); document.body.appendChild(b); }
    const top = helpBannerTop() + 'px';
    if (b.style.top !== top) b.style.top = top;
    const sig = items.map((i) => i.help.id).join(',') + '|' + h.targetName + '|' + h.requesterName + '|' + x.vis.label + '|' + h.expiresAt;
    if (b.getAttribute('data-sig') === sig) return;
    b.setAttribute('data-sig', sig);
    kids(b,
      el('div', { class: 'msg', text: '\uD83C\uDD98 CRY FOR HELP \u00b7 ' + h.requesterName + ' needs help on ' + h.targetName + (items.length > 1 ? ' (+' + (items.length - 1) + ' more)' : '') }),
      el('div', { class: 'chip' }, [x.vis.label ? x.vis.label + ' \u00b7 ' : '', 'ends in ', el('span', { class: 'twf-help-left', 'data-twf-countdown': h.expiresAt, text: fmtSec(Math.max(0, (h.expiresAt - ENGINE_REF.serverNow()) / 1000)) })]),
      el('div', { class: 'acts' }, [
        el('a', { class: 'twf-help-attack', href: 'https://www.torn.com/loader.php?sid=attack&user2ID=' + encodeURIComponent(h.targetId), text: 'Attack ' + h.targetName }),
        el('button', { type: 'button', class: 'twf-help-dismiss', text: 'Dismiss', onclick: (e) => { stop(e); DISMISSED_HELP.add(h.id); renderHelpBanner(); } })
      ])
    );
  }


  function tapBlocked(call) { if (UI_REF) UI_REF.showBlocked(call); }

  /* Attack screen: ONLY Torn's "Start fight" button (never Leave/Mug/Hospitalize/Retry/Continue/weapons). */
  const START_FIGHT_RE = /^\s*start\s+fight\s*$/i;
  const START_DISMISSED = new Set(); // callIds whose Start fight was pressed on this attack screen
  // v1.3.1 fix: Torn's attack screen now lives at page.php?sid=attack (loader.php?sid=attack only redirects there),
  // so matching loader.php alone meant no Start fight detection -> no hit steals ever recorded.
  const ATTACK_PAGE_RE = /(?:loader|page)\.php\?(?:[^#]*&)?sid=attack/i;
  const isAttackPage = () => { try { return ATTACK_PAGE_RE.test(String(W.location.href)); } catch (e) { return false; } };
  function isStartFight(b) {
    if (!b || !b.getAttribute || b.closest('.twf-ui, #chatRoot')) return false;
    const act = String(b.getAttribute('data-action') || '').trim().toLowerCase();
    return act === 'start' || act === 'start-fight' || act === 'startfight' || START_FIGHT_RE.test(String(b.textContent || ''));
  }
  function startFightButtons() {
    if (!isAttackPage()) return [];
    return Array.from(document.querySelectorAll('button, a, [role="button"], [data-action]')).filter((b) => isStartFight(b) && !Array.from(b.querySelectorAll('button, a, [role="button"]')).some(isStartFight));
  }

  /* "Inside Hit Needed": purple X + click block on Attack / Start fight for players NOT in the enemy faction. */
  const UNLOCKED_OUTSIDE = new Set(); // emergency per-target unlocks, this page load only
  function pageTargetId() {
    let href = '';
    try { href = String(W.location.href); } catch (e) { return ''; }
    if (/profiles\.php/i.test(href)) return (href.match(/XID=(\d+)/i) || [])[1] || '';
    if (ATTACK_PAGE_RE.test(href)) return (href.match(/user2ID=(\d+)/i) || [])[1] || '';
    return '';
  }
  /** {target, guard} when this page's target must be blocked, else null. Only with a loaded enemy roster; enemies are never "outside". */
  function outsideBlock() {
    if (!ENGINE_REF) return null;
    const target = pageTargetId();
    if (!target || target === String(Me.id || '')) return null;
    const roster = ENGINE_REF.roster();
    if (!roster.length || roster.some((p) => String(p.id) === target)) return null;
    if (UNLOCKED_OUTSIDE.has(target)) return null;
    if (ENGINE_REF.activeCallFor(target)) return null; // a tracked / called target is never "outside"
    // v1.3.1: purple Inside-hit-needed overlays only while War Mode is ACTIVE (actual war start -> end; never in the
    // 15-minute pre-war call-out window). Test Mode counts as active (its test opponent).
    if (!ENGINE_REF.warMode().active) return null;
    const guard = ENGINE_REF.outsideGuard();
    return guard.active ? { target, guard } : null;
  }
  function outsideSubline(g) {
    if (g.reason === 'milestone') return 'Chain ' + g.current + '/' + g.nextMilestone + ' (' + g.remaining + ' hit' + (g.remaining === 1 ? '' : 's') + ' to bonus) \u00b7 Outside target \u2014 hit opposing faction';
    return 'Outside target \u00b7 hit opposing faction';
  }
  function attackButtons() { return Array.from(document.querySelectorAll(ATTACK_BTN_SEL)).filter((b) => !b.closest('.twf-ui, #chatRoot')); }
  const PURPLE_X = '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><path d="M18 18 L82 82 M82 18 L18 82" stroke="#111" stroke-width="28" stroke-linecap="round"/><path d="M18 18 L82 82 M82 18 L18 82" stroke="#a855f7" stroke-width="16" stroke-linecap="round"/></svg>';
  function renderOutside(ob, st, banner, marks) {
    marks.filter((x) => !x.classList.contains('purple')).forEach((x) => x.remove());
    const pm = marks.filter((x) => x.classList.contains('purple'));
    if (!banner) { banner = document.createElement('div'); document.body.appendChild(banner); }
    banner.className = 'twf-banner twf-ui outside';
    const text = String(ob.guard.label || st.insideHitText || 'Inside Hit Needed').toUpperCase();
    const sub = outsideSubline(ob.guard);
    const sig = ['outside', ob.target, text, sub].join('|');
    if (banner.getAttribute('data-sig') !== sig) { banner.setAttribute('data-sig', sig); kids(banner, document.createTextNode(text), el('small', { text: sub })); }
    // v1.3.1: on a profile, the banner sits to the RIGHT of Torn's action buttons (not a big block pinned to the top);
    // the chain explanation line stays. No button grid (attack screen / unknown layout) -> the old top position.
    const grid = !isAttackPage() ? profileButtonsList() : null;
    if (grid) {
      banner.classList.add('beside');
      const r = grid.getBoundingClientRect();
      const left = Math.round(r.right + window.scrollX + 8), top = Math.round(r.top + window.scrollY);
      if (banner.style.left !== left + 'px') banner.style.left = left + 'px';
      if (banner.style.top !== top + 'px') banner.style.top = top + 'px';
    } else { banner.style.left = ''; banner.style.top = ''; }
    const buttons = isAttackPage() ? startFightButtons() : attackButtons();
    let i = 0;
    for (const b of buttons) {
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const size = Math.max(28, Math.max(r.width, r.height) * 1.1);
      let x = pm[i++];
      if (!x) {
        x = el('div', { class: 'twf-xmark twf-ui purple' + (isAttackPage() ? ' start' : ''), role: 'button', 'aria-label': text, title: text });
        x.innerHTML = PURPLE_X;
        x.addEventListener('click', (e) => { stop(e); const o = outsideBlock(); if (o && UI_REF) UI_REF.showInsideHit(o); });
        document.body.appendChild(x);
      }
      Object.assign(x.style, { left: (r.left + window.scrollX + r.width / 2 - size / 2) + 'px', top: (r.top + window.scrollY + r.height / 2 - size / 2) + 'px', width: size + 'px', height: size + 'px' });
    }
    for (; i < pm.length; i++) pm[i].remove();
  }
  /** Capture-phase guard: blocks Attack (profile) / Start fight (attack screen) on outside targets. Sends nothing. */
  function outsideClickGuard(e) {
    const t = e.target && e.target.closest ? e.target.closest(isAttackPage() ? 'button, a, [role="button"], [data-action]' : ATTACK_BTN_SEL) : null;
    if (!t || t.closest('.twf-ui, #chatRoot')) return;
    if (isAttackPage() && !isStartFight(t)) return;
    const ob = outsideBlock();
    if (!ob) return;
    stop(e);
    if (e.type === 'click' && UI_REF) UI_REF.showInsideHit(ob);
  }

  /* Profile page: square ☎️ Call Hit button inside Torn's own profile button grid (under Bounty, next to FF Scouter). */
  const PROFILE_GRID_SEL = '.profile-buttons .buttons-list, .profile-action .buttons-list, [class*="buttons-list"]';
  const BOUNTY_BTN_SEL = 'a[href*="bounties.php"], [class*="profile-button-bounty"], [aria-label*="bounty" i]';
  const FFS_RE = /ffscouter|ff-scouter|ff_scouter|(^|[^a-z])ffs([^a-z]|$)/i;
  function profileButtonsList() {
    for (const n of document.querySelectorAll(PROFILE_GRID_SEL)) if (!n.closest('.twf-ui, #chatRoot, .twf-drawer')) return n;
    // fallback: the parent of Bounty / Attack, only when it really is a grid of profile buttons
    const anchor = Array.from(document.querySelectorAll(BOUNTY_BTN_SEL + ', ' + ATTACK_BTN_SEL)).find((b) => !b.closest('.twf-ui, #chatRoot'));
    const par = anchor && anchor.parentElement;
    if (par && par !== document.body && Array.from(par.children).filter((c) => !c.classList.contains('twf-ui') && /profile-button/.test(String(c.className))).length >= 2) return par;
    return null;
  }
  function isFfsButton(n) {
    if (!n || !n.getAttribute || n.classList.contains('twf-profile-call-btn')) return false;
    const vals = [n.id, String(n.className || ''), n.getAttribute('title'), n.getAttribute('aria-label'), n.getAttribute('href')];
    for (const a of Array.from(n.attributes || [])) if (/^data-/i.test(a.name)) vals.push(a.name, a.value);
    return FFS_RE.test(vals.filter(Boolean).join(' '));
  }
  /** FF Scouter's button as a DIRECT child of the grid (it may wrap its own markup). */
  function ffsChild(list) {
    for (const c of Array.from(list.children)) if (isFfsButton(c) || Array.from(c.querySelectorAll('*')).some(isFfsButton)) return c;
    return null;
  }
  /** Idempotent: one button per page, moved right after FF Scouter if/when it shows up. */
  function mountProfileCallBtn(list, state, pc, target, name) {
    let btn = document.querySelector('.twf-profile-call-btn');
    if (!btn) { btn = el('button', { type: 'button', class: 'profile-button twf-profile-call-btn twf-ui' }); }
    const ffs = ffsChild(list);
    if (ffs) { if (btn.previousElementSibling !== ffs || btn.parentElement !== list) ffs.insertAdjacentElement('afterend', btn); }
    else if (btn.parentElement !== list) list.appendChild(btn);
    if (!btn.getAttribute('data-sized')) {
      const sib = Array.from(list.children).find((c) => c !== btn && /profile-button/.test(String(c.className)));
      let w = 0, h = 0;
      try { if (sib) { const cs = getComputedStyle(sib); w = parseFloat(cs.width) || 0; h = parseFloat(cs.height) || 0; } } catch (e) { /* */ }
      btn.style.width = (w >= 24 && w <= 80 ? w : 44) + 'px'; btn.style.height = (h >= 24 && h <= 80 ? h : 44) + 'px';
      btn.setAttribute('data-sized', '1');
    }
    btn.className = 'profile-button twf-profile-call-btn twf-ui ' + state;
    const sig = [state, pc ? pc.id : '', pc ? pc.callerName : '', target].join('|');
    if (btn.getAttribute('data-sig') !== sig) {
      btn.setAttribute('data-sig', sig);
      btn.removeAttribute('aria-disabled');
      if (state === 'free') { btn.title = 'TWF: Call Hit'; btn.setAttribute('aria-label', 'Call Hit'); kids(btn, document.createTextNode('\u260E\uFE0F')); }
      else if (state === 'mine') { btn.title = 'TWF: YOUR CALL (tap to Call Off)'; btn.setAttribute('aria-label', 'Call Off'); kids(btn, document.createTextNode('\u260E\uFE0F')); }
      else { btn.title = 'TWF: HIT CALLED by ' + (pc.callerName || '?'); btn.setAttribute('aria-label', 'Hit Already Called'); btn.setAttribute('aria-disabled', 'true'); kids(btn, document.createTextNode('\u260E\uFE0F'), el('span', { class: 'twf-pcb-ban', 'aria-hidden': 'true', text: '\u26D4' })); }
    }
    btn.onclick = (e) => {
      stop(e);
      if (state === 'free') tapClaim({ id: target, name }, btn, 'profile_phone');
      else if (state === 'mine') tapCallOff(pc);
      else tapBlocked(pc);
    };
    return btn;
  }

  /** Single unified render pipeline for both modes (war rows, profile bar + banner + yellow X, attack banner). */
  function renderOverlay(calls, meta) {
    const st = (meta && meta.settings) || {};
    const map = new Map((calls || []).map((c) => [String(c.targetId), c]));
    const roster = ENGINE_REF ? ENGINE_REF.roster() : [];
    const enemy = new Map(roster.map((p) => [String(p.id), p]));
    const touched = new Set();
    for (const a of document.querySelectorAll('a[href*="profiles.php?XID="]')) {
      if (a.closest(UI_EXCLUDE)) continue;
      const id = xidFromHref(a.getAttribute('href'));
      const c = map.get(id);
      const foe = enemy.get(id);
      if (!c && !foe) continue;
      const row = a.closest('li, tr, [class*="table-row"], [class*="member-row"]');
      if (!row || touched.has(row) || row.matches('body, html, main, #mainContainer')) continue;
      touched.add(row);
      const mine = !!c && Me.is(c.callerId, c.callerName);
      const state = !c ? 'free' : (mine ? 'mine' : 'other');
      try { if (getComputedStyle(row).position === 'static') row.style.position = 'relative'; } catch (e) { /* */ }
      row.classList.toggle('twf-row-called', state === 'other'); row.classList.toggle('twf-row-mine', state === 'mine');
      row.setAttribute('data-twf-target', id);
      let badge = Array.from(row.children).find((x) => x.classList && x.classList.contains('twf-badge'));
      // v1.3.1: no inline Call Hit button on member rows any more; uncalled rows stay untouched (call from the
      // profile ☎️, the Call Log input or the chat ☎️). Called rows keep their CALLED ALREADY / YOUR CALL badge.
      if (state === 'free') { if (badge) badge.remove(); continue; }
      if (!badge) { badge = document.createElement('div'); row.appendChild(badge); }
      badge.className = 'twf-badge twf-ui ' + state;
      const pop = c && c.onPop && !c.sawOutOfHospital;
      const sig = [state, c ? c.id : '', pop, c ? c.callerName : '', st.overlayText, st.yourCallText].join('|');
      if (badge.getAttribute('data-sig') === sig) continue;
      badge.setAttribute('data-sig', sig);
      badge.onclick = null; badge.removeAttribute('role');
      if (state === 'mine') {
        kids(badge, 
          document.createTextNode((st.yourCallText || 'YOUR CALL') + ' '),
          el('span', { 'data-twf-countdown': c.expiresAt, text: fmtSec(c.remainingSec) }),
          pop ? el('span', { class: 'twf-pop', text: st.onPopText || 'ON POP' }) : null,
          el('button', { type: 'button', class: 'twf-calloff', text: 'Call Off', onclick: (e) => { stop(e); tapCallOff(c); } })
        );
      } else {
        badge.setAttribute('role', 'button');
        badge.onclick = (e) => { stop(e); tapBlocked(c); };
        kids(badge, 
          document.createTextNode((st.overlayText || 'CALLED ALREADY') + ' \u00b7 ' + c.callerName + ' '),
          el('span', { 'data-twf-countdown': c.expiresAt, text: fmtSec(c.remainingSec) }),
          pop ? el('span', { class: 'twf-pop', text: st.onPopText || 'ON POP' }) : null
        );
      }
    }
    for (const row of document.querySelectorAll('[data-twf-target]')) {
      if (touched.has(row)) continue;
      row.classList.remove('twf-row-called', 'twf-row-mine'); row.removeAttribute('data-twf-target');
      Array.from(row.children).forEach((x) => { if (x.classList && x.classList.contains('twf-badge')) x.remove(); });
    }

    // profile + attack pages
    const href = String(location.href);
    let pageTarget = '';
    const isProfile = /profiles\.php/i.test(href);
    if (isProfile) pageTarget = (href.match(/XID=(\d+)/i) || [])[1] || '';
    else if (ATTACK_PAGE_RE.test(href)) pageTarget = (href.match(/user2ID=(\d+)/i) || [])[1] || '';
    let banner = document.querySelector('.twf-banner');
    let pbar = document.querySelector('.twf-pbar');
    const pc = pageTarget ? map.get(pageTarget) : null;
    const pfoe = pageTarget ? enemy.get(pageTarget) : null;
    let marks = Array.from(document.querySelectorAll('.twf-xmark'));
    const mine = !!pc && Me.is(pc.callerId, pc.callerName);
    // Profile Dibs: square ☎️ button in Torn's profile grid; floating bar only if the grid is missing.
    const onEnemyProfile = isProfile && (pc || pfoe) && pageTarget !== String(Me.id || '');
    const grid = onEnemyProfile ? profileButtonsList() : null;
    const oldBtn = document.querySelector('.twf-profile-call-btn');
    if (grid) {
      if (pbar) { pbar.remove(); pbar = null; }
      mountProfileCallBtn(grid, !pc ? 'free' : (mine ? 'mine' : 'other'), pc, pageTarget, (pfoe && pfoe.name) || (pc && pc.targetName) || pageTarget);
    } else if (oldBtn) oldBtn.remove();
    if (grid) { /* square button mounted */ } else if (onEnemyProfile) {
      if (!pbar) { pbar = el('div', { class: 'twf-pbar twf-ui' }); document.body.appendChild(pbar); }
      const state = !pc ? 'free' : (mine ? 'mine' : 'other');
      pbar.style.top = pc ? '64px' : '6px';
      const psig = [state, pc ? pc.id : '', pfoe ? pfoe.state : ''].join('|');
      if (pbar.getAttribute('data-sig') !== psig) {
        pbar.setAttribute('data-sig', psig);
        pbar.className = 'twf-pbar twf-ui ' + state;
        const name = (pfoe && pfoe.name) || (pc && pc.targetName) || pageTarget;
        const status = pfoe ? (pfoe.state === 'Hospital' ? 'Hosp' : pfoe.state) : '';
        if (state === 'free') {
          kids(pbar, el('span', { class: 'lbl', text: 'TWF \u00b7 ' + name + (status ? ' \u00b7 ' + status : '') }),
            el('button', { type: 'button', class: 'twf-callhit big', text: 'Call Hit', onclick: (e) => { stop(e); tapClaim({ id: pageTarget, name }, e.currentTarget, 'profile'); } }));
        } else if (state === 'mine') {
          kids(pbar, el('button', { type: 'button', class: 'twf-calloff big', text: 'Call Off', onclick: (e) => { stop(e); tapCallOff(pc); } }),
            el('button', { type: 'button', class: 'twf-cfh big', text: 'Cry for Help', onclick: (e) => { stop(e); tapCryForHelp(pc); } }));
        } else {
          kids(pbar, el('button', { type: 'button', class: 'twf-hitcalled big', 'aria-disabled': 'true', text: '\u26D4 HIT CALLED', onclick: (e) => { stop(e); tapBlocked(pc); } }));
        }
      }
    } else if (pbar) pbar.remove();

    // Purple "Inside Hit Needed" (outside target near a chain bonus). Never for enemy-faction targets.
    const ob = outsideBlock();
    if (ob) { renderOutside(ob, st, banner, marks); return; }
    marks = marks.filter((x) => { if (x.classList.contains('purple')) { x.remove(); return false; } return true; });
    if (banner && banner.classList.contains('outside')) { banner.remove(); banner = null; }

    if (!pc) { if (banner) banner.remove(); marks.forEach((x) => x.remove()); return; }
    if (!banner) { banner = document.createElement('div'); document.body.appendChild(banner); }
    banner.className = 'twf-banner twf-ui' + (mine ? ' mine' : '');
    const bannerActs = mine && isProfile;
    const bsig = [pc.id, mine, pc.callerName, st.stopBannerPrefix, st.yourCallText, bannerActs, pc.createdAt].join('|');
    if (banner.getAttribute('data-sig') !== bsig) {
      banner.setAttribute('data-sig', bsig);
      kids(banner, 
        document.createTextNode(mine ? (st.yourCallText || 'YOUR CALL') + ' \u00b7 ' + pc.targetName : (st.stopBannerPrefix || 'STOP: HIT CALLED BY') + ' ' + String(pc.callerName || '?').toUpperCase()),
        pc.createdAt ? el('small', { class: 'twf-banner-at', text: 'ACTIVE CALL \u00b7 called ' + fmtClock(pc.createdAt) }) : document.createTextNode(''),
        el('small', null, [document.createTextNode(mine ? 'auto-clears on hosp or in ' : pc.targetName + ' \u00b7 '), el('span', { 'data-twf-countdown': pc.expiresAt, text: fmtSec(pc.remainingSec) }), document.createTextNode(pc.onPop && !pc.sawOutOfHospital ? ' \u00b7 ' + (st.onPopText || 'ON POP') : '')]),
        bannerActs ? el('div', { class: 'twf-banner-acts' }, [
          el('button', { type: 'button', class: 'twf-calloff', text: 'Call Off', onclick: (e) => { stop(e); tapCallOff(pc); } }),
          el('button', { type: 'button', class: 'twf-cfh', text: 'Cry for Help', onclick: (e) => { stop(e); tapCryForHelp(pc); } })
        ]) : document.createTextNode('')
      );
    }
    if (mine) { marks.forEach((x) => x.remove()); return; }
    // Yellow X (pointer-events:none; layout and Torn's click untouched):
    //   profile page -> over the Attack buttons; attack screen -> over "Start fight" until it is pressed.
    const buttons = isAttackPage()
      ? (START_DISMISSED.has(pc.id) ? [] : startFightButtons())
      : Array.from(document.querySelectorAll(ATTACK_BTN_SEL)).filter((b) => !b.closest('.twf-ui, #chatRoot'));
    let i = 0;
    for (const b of buttons) {
      const r = b.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const size = Math.max(28, Math.max(r.width, r.height) * 1.1);
      let x = marks[i++];
      if (!x) {
        x = el('div', { class: 'twf-xmark twf-ui' + (isAttackPage() ? ' start' : ''), 'aria-hidden': 'true' });
        x.innerHTML = '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><path d="M18 18 L82 82 M82 18 L18 82" stroke="#111" stroke-width="28" stroke-linecap="round"/><path d="M18 18 L82 82 M82 18 L18 82" stroke="#facc15" stroke-width="16" stroke-linecap="round"/></svg>';
        document.body.appendChild(x);
      }
      Object.assign(x.style, { left: (r.left + window.scrollX + r.width / 2 - size / 2) + 'px', top: (r.top + window.scrollY + r.height / 2 - size / 2) + 'px', width: size + 'px', height: size + 'px' });
    }
    for (; i < marks.length; i++) marks[i].remove();
  }

  /* ------------------------------ Suggestion popup placement ------------------------------ */
  const AC_WIDTH = 230;
  const AC_SIDE_MIN = 240; // need this much free viewport beside the chat box
  /**
   * Prefer LEFT of the chat box, else RIGHT, else (narrow portrait phones) right above the chat input.
   * Returns { side: 'left'|'right'|'above', left, top?, bottom? } in viewport px.
   */
  function placeSuggestions(boxRect, inputRect, vw, vh, width) {
    const w = width || AC_WIDTH;
    const spaceLeft = boxRect.left;
    const spaceRight = vw - boxRect.right;
    const top = Math.max(4, Math.min(inputRect.top - 40, vh - 260));
    if (spaceLeft >= AC_SIDE_MIN) return { side: 'left', left: Math.round(boxRect.left - w - 6), top: Math.round(top) };
    if (spaceRight >= AC_SIDE_MIN) return { side: 'right', left: Math.round(boxRect.right + 6), top: Math.round(top) };
    return { side: 'above', left: Math.round(Math.max(4, Math.min(inputRect.left, vw - Math.min(w, vw - 8) - 4))), bottom: Math.round(Math.max(4, vh - inputRect.top + 4)) };
  }

  /* ------------------------------ Chat watcher + send guard + autocomplete ------------------------------ */
  /* ------------------------------ Watcher runs continuously (v1.2.3) ------------------------------ */
  /**
   * v1.2.3: the old active-viewing guard (pause after 2 min idle / hidden tab / unfocused window) is REMOVED at TWF's
   * request: chat watching and watcher heartbeats run straight through, including on idle or background tabs.
   * Note: this conflicts with Torn's January 2026 scripting rules on unattended/background scraping; TWF leadership
   * was told and chose to run it this way. Activity is kept only as an always-on stub for older callers.
   */
  const Activity = {
    install() { /* no idle / visibility tracking any more */ },
    pausedReason() { return ''; },
    label() { return 'Watching chat'; }
  };

  /* ------------------------------ Automatic Watcher Mode (v1.2.3) ------------------------------ */
  /**
   * Torn PDA keeps its settings (incl. the native-chat / "remove Torn chat" toggle) in Flutter SharedPreferences.
   * Page JS can't read them: PDA's JS handlers are PDA_http*, PDA_storage (per-script storage), PDA_getTabState,
   * isTornPDA, notifications, etc., and none returns app settings. So the signal comes from the page:
   * running inside PDA + Torn's own web chat (#chatRoot) rendered, NOT hidden by PDA's removeChatJS
   * (display:none on #chatRoot / [class*="chat-app-container_"]) and with faction chat => PDA's native chat is off.
   */
  function isTornPda(win) {
    const w = win || W;
    try {
      if (w.flutter_inappwebview && typeof w.flutter_inappwebview.callHandler === 'function') return true;
      if (typeof w.PDA_httpGet === 'function' || typeof w.PDA_httpPost === 'function') return true;
      return /TornPDA|com\.manuito\.tornpda/i.test(String((w.navigator && w.navigator.userAgent) || ''));
    } catch (e) { return false; }
  }
  function hiddenEl(n, win) {
    if (!n) return true;
    if (n.style && String(n.style.display).trim() === 'none') return true;
    try { const cs = (win || W).getComputedStyle(n); if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true; } catch (e) { /* */ }
    return false;
  }
  /** { inPda, rendered, hiddenByPda, faction, webChat, reason } for this page. */
  function detectWebChat(doc, win) {
    const d = doc || document, w = win || W;
    const inPda = isTornPda(w);
    const root = d.querySelector('#chatRoot');
    const rendered = !!(root && root.querySelector('*'));
    const containers = Array.from(d.querySelectorAll('#chatRoot, [class*="chat-app-container_"]'));
    const hiddenByPda = !!w.__pdaNoTchat || (containers.length > 0 && containers.every((n) => hiddenEl(n, w)));
    let faction = false;
    if (rendered) {
      try { faction = ChatDom.factionBoxes(root).length > 0; } catch (e) { faction = false; }
      if (!faction) faction = Array.from(root.querySelectorAll('[id*="faction" i], [class*="faction" i], [aria-label*="faction" i], [title*="faction" i]')).some((n) => !n.closest('.twf-ui'));
    }
    const webChat = inPda && rendered && !hiddenByPda && faction;
    const reason = !inPda ? 'not running inside Torn PDA' : (!rendered ? 'Torn web chat not on this page' : (hiddenByPda ? 'Torn web chat hidden by PDA (native chat on)' : (!faction ? 'faction chat not found in Torn web chat' : 'Torn PDA with Torn\u2019s web chat (faction) visible, so PDA\u2019s native chat is off')));
    return { inPda, rendered, hiddenByPda, faction, webChat, reason };
  }
  /**
   * Auto-enable Watcher Mode when detectWebChat().webChat. A manual OFF in Settings is remembered per device
   * (Store 'watcher_manual' = 'off') and is never overridden. Returns true when it switched Watcher Mode on.
   */
  function autoWatcher(doc, win) {
    const det = detectWebChat(doc, win);
    AUTO_WATCH.last = det;
    if (!det.webChat || Store.get('watcher_manual', '') === 'off') return false;
    if (Config.get('watcherMode') && Store.get('watcher_auto', null)) return false;
    const wasOn = !!Config.get('watcherMode');
    if (!wasOn) { Config.user.watcherMode = true; Config.save(); }
    Store.set('watcher_auto', { at: Date.now(), reason: det.reason, wasOn });
    return !wasOn;
  }
  const AUTO_WATCH = { last: null };

  function createChatWatcher(engine, ui) {
    const C = { seenEls: new WeakSet(), seenKeys: new Map(), observer: null, attachedRoot: null, primed: false, ac: null };

    /*
     * Handled chat messages are remembered across page loads (Store 'seen_chat_keys'), so history that Torn re-renders
     * on every profile / attack / war page never re-fires: a Cry for Help naming a target 24 h, everything else 10 min.
     * Max 400 entries. Keys are deterministic: Torn's message id, else sender + normalized text.
     */
    const PSEEN_MAX = 400, PSEEN_HELP_TTL = 24 * 3600000, PSEEN_TTL = 10 * 60000;
    function stableKey(rec) { return rec.messageId ? 'm:' + rec.messageId : 't:' + String(rec.callerId || rec.callerName || '').toLowerCase() + '|' + String(rec.text || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
    function pseen() { const m = Store.get('seen_chat_keys', {}) || {}; return m && typeof m === 'object' ? m : {}; }
    function pseenHas(k) { const e = pseen()[k]; return !!e && Date.now() < e[0] + e[1]; }
    function pseenAdd(recs) {
      if (!recs.length) return;
      const m = pseen(), now = Date.now();
      for (const rec of recs) {
        let ttl = PSEEN_TTL;
        try { const p = engine.clientMatch(rec.text).parsed; if (p.type === 'help' && p.target) ttl = PSEEN_HELP_TTL; } catch (e) { /* */ }
        m[stableKey(rec)] = [now, ttl];
      }
      let keys = Object.keys(m);
      for (const k of keys) if (now >= m[k][0] + m[k][1]) delete m[k];
      keys = Object.keys(m);
      if (keys.length > PSEEN_MAX) keys.sort((a, b) => m[a][0] - m[b][0]).slice(0, keys.length - PSEEN_MAX).forEach((k) => delete m[k]);
      Store.set('seen_chat_keys', m);
    }
    function keySeen(k, rec) { const t = C.seenKeys.get(k); return (!!t && Date.now() - t < 120000) || (!!rec && pseenHas(stableKey(rec))); }
    function markSeen(rec, batch) {
      C.seenEls.add(rec.el); C.seenKeys.set(rec.key, Date.now());
      if (C.seenKeys.size > 800) { const cut = Date.now() - 120000; for (const [k, t] of C.seenKeys) if (t < cut) C.seenKeys.delete(k); }
      if (batch) batch.push(rec); else pseenAdd([rec]);
    }

    C.primedBoxes = new WeakSet();
    C.collect = function () {
      const root = ChatDom.root();
      const boxes = ChatDom.factionBoxes(root);
      // PDA v4 popup chat on => no Torn chat DOM here; silently skip (overlay keeps working).
      engine.chatLive = boxes.length > 0;
      const msgs = [];
      const fresh = [];
      for (const b of boxes) { const m = ChatDom.messages(b); msgs.push(...m); if (!C.primedBoxes.has(b)) fresh.push(...m); }
      engine.chatStatus = { boxes: boxes.length, msgs: msgs.length, at: Date.now() };
      return { root, boxes, msgs, fresh };
    };

    /** force=true: "Scan Chat Now" re-checks every visible message (engine/server dedupe prevents doubles). */
    C.sweep = async function (force) {
      // Manual Mode chat-call indicator is for everyone (watcher or not); keep the chat observer on while it shows.
      try {
        C.syncBlock();
        C.decorateSend();
        const r0 = engine.isManual() ? ChatDom.root() : null;
        if (r0 && r0 !== C.attachedRoot) C.attach(r0);
      } catch (e) { /* */ }
      if (!Config.get('watcherMode') && !force) { engine.chatLive = false; return { scanned: 0, matched: 0 }; }
      engine.watcherPaused = ''; // v1.2.3: never pauses (idle / hidden / unfocused guard removed)
      let res;
      try { res = C.collect(); } catch (e) { return { scanned: 0, matched: 0 }; }
      if (res.root && res.root !== C.attachedRoot) C.attach(res.root);
      if (res.boxes.length && (!C.primed || res.fresh.length || res.boxes.some((b) => !C.primedBoxes.has(b)))) {
        // Messages already on screen when we attach (or when a Faction window mounts / re-mounts): v1.3.0 scan range.
        // The last SCAN_LAST_MSGS (30) messages OR everything from the last SCAN_LAST_MIN (5) minutes, whichever
        // catches more, are still read; anything older is history. Server / seen-key dedupe stops double calls.
        const newBoxes = res.boxes.filter((b) => !C.primedBoxes.has(b));
        const batch = [];
        const hist = C.primed ? res.fresh : res.msgs;
        const keep = scanRange(hist, Date.now());
        for (const m of hist) if (!keep.has(m)) markSeen(m, batch);
        pseenAdd(batch);
        newBoxes.forEach((b) => C.primedBoxes.add(b));
        C.primed = true;
      }
      let matched = 0;
      for (const m of res.msgs) {
        if (!force && (C.seenEls.has(m.el) || keySeen(m.key, m))) { if (!C.seenEls.has(m.el)) C.seenEls.add(m.el); continue; }
        markSeen(m);
        let r = null;
        try { r = await engine.onChatMessage({ text: m.text, callerId: m.callerId, callerName: m.callerName, messageId: m.messageId, ts: msgTime(m) || undefined }); } catch (e) { r = null; }
        if (r && r.result && r.result !== 'ignored') matched++;
      }
      return { scanned: res.msgs.length, matched };
    };

    /** Message time from Torn's DOM (datetime / title / "HH:MM[:SS]" text in a time element); 0 if unknown. */
    function msgTime(m) {
      const el0 = m && m.el;
      if (!el0 || !el0.querySelector) return 0;
      const t = el0.querySelector('time, [datetime], [class*="time" i], [class*="timestamp" i]');
      if (!t) return 0;
      const raw = t.getAttribute('datetime') || t.getAttribute('title') || t.textContent || '';
      const iso = Date.parse(raw);
      if (!isNaN(iso) && /\d{4}-\d\d-\d\d/.test(raw)) return iso;
      const hm = String(raw).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?/i);
      if (!hm) return 0;
      let h = Number(hm[1]); const mi = Number(hm[2]), se = Number(hm[3] || 0), ap = (hm[4] || '').toLowerCase();
      if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
      const d0 = new Date(); d0.setHours(h, mi, se, 0);
      let ts = d0.getTime(); if (ts > Date.now() + 60000) ts -= 86400000; // "23:59" seen just after midnight
      return ts;
    }
    /** v1.3.0 scan range: last SCAN_LAST_MSGS messages per chat window OR last SCAN_LAST_MIN minutes, whichever is more. */
    function scanRange(msgs, now) {
      const keep = new Set();
      const byBox = new Map();
      for (const m of msgs) { const b = (m.el && m.el.closest && m.el.closest('[id^="faction-"], [class*="chat-box___"], [class*="chat-window"]')) || null; if (!byBox.has(b)) byBox.set(b, []); byBox.get(b).push(m); }
      for (const list of byBox.values()) {
        list.slice(-SCAN_LAST_MSGS).forEach((m) => keep.add(m));
        for (const m of list) { const t = msgTime(m); if (t && now - t <= SCAN_LAST_MIN * 60000) keep.add(m); }
      }
      return keep;
    }
    C.scanRange = scanRange; C.msgTime = msgTime;

    let pending = null;
    C.attach = function (root) {
      if (C.observer) C.observer.disconnect();
      C.attachedRoot = root;
      C.observer = new MutationObserver((recs) => {
        try { if (onlyOwnMutations(recs)) return; } catch (e) { return; } // page torn down / our own nodes: never re-trigger
        C.syncBlock(); // Torn re-rendered the header / panel: re-attach the Manual Mode indicator immediately
        if (pending) return;
        pending = setTimeout(() => { pending = null; C.sweep(false); }, 250);
      });
      C.observer.observe(root, { childList: true, subtree: true, characterData: true });
    };

    /* ---- Manual Mode: chat calls OFF indicator on the faction chat window (v1.2.3) ---- */
    const BLOCK_TEXT = 'zero watchers online. Please manually call divs.';
    const BLOCK_WARN = '\uD83D\uDEAB Chat calls off \u2014 not enough watchers. Use \u260E\uFE0F Call buttons.';
    /** Outermost header container of a chat window (holds the faction logo/avatar AND the name). */
    function headerOf(box) {
      const hs = Array.from(box.querySelectorAll(CHAT_HEADER_SEL)).filter((h) => !h.closest('.twf-ui') && !h.querySelector('textarea, [contenteditable="true"]'));
      return hs.find((h) => !hs.some((o) => o !== h && o.contains(h))) || null;
    }
    function minimizedBox(box) {
      return /minimi[sz]ed|collapsed|closed/i.test(String(box.className || '')) || box.getAttribute('aria-expanded') === 'false' || !ChatDom.input(box);
    }
    C.blockedBoxes = new Set();
    /**
     * While Manual Mode is on, every Faction chat window gets (1) a red #e53935 border around its header container
     * (logo/avatar + name; drawn with outline, so nothing shifts) and (2) a red bar fixed to the window's top edge
     * (absolute, width:100% -> stretches / shrinks with the window; ResizeObserver mirrors the px width in data-w)
     * carrying small BLACK text "zero watchers online. Please manually call divs.". Both are pointer-events:none,
     * never fade or dismiss, are re-attached whenever Torn re-renders, and are removed the moment Manual Mode ends.
     */
    C.syncBlock = function () {
      const on = engine.isManual();
      const root = ChatDom.root();
      const boxes = on && root ? ChatDom.factionBoxes(root) : [];
      for (const b of Array.from(C.blockedBoxes)) {
        if (boxes.indexOf(b) >= 0 && b.isConnected) continue;
        b.querySelectorAll(':scope > .twf-chatblock-bar').forEach((n) => n.remove());
        b.querySelectorAll('.twf-chatblock-head').forEach((n) => n.classList.remove('twf-chatblock-head'));
        if (b.__twfRO) { try { b.__twfRO.disconnect(); } catch (e) { /* */ } b.__twfRO = null; }
        C.blockedBoxes.delete(b);
      }
      if (!on) { document.querySelectorAll('.twf-chatblock-bar').forEach((n) => n.remove()); document.querySelectorAll('.twf-chatblock-head').forEach((n) => n.classList.remove('twf-chatblock-head')); return 0; }
      for (const box of boxes) {
        C.blockedBoxes.add(box);
        if (getComputedStyle(box).position === 'static') box.classList.add('twf-pos-rel');
        const head = headerOf(box);
        if (head && !head.classList.contains('twf-chatblock-head')) head.classList.add('twf-chatblock-head');
        let bar = box.querySelector(':scope > .twf-chatblock-bar');
        if (!bar) { bar = el('div', { class: 'twf-ui twf-chatblock-bar', role: 'status', text: BLOCK_TEXT }); box.insertBefore(bar, box.firstChild); }
        bar.classList.toggle('min', minimizedBox(box));
        if (!box.__twfRO && typeof ResizeObserver !== 'undefined') {
          try { box.__twfRO = new ResizeObserver(() => { const bb = box.querySelector(':scope > .twf-chatblock-bar'); if (bb) bb.setAttribute('data-w', String(Math.round(box.clientWidth || 0))); }); box.__twfRO.observe(box); } catch (e) { /* */ }
        }
      }
      return boxes.length;
    };

    /** Manual Mode: a typed chat call is intercepted (not sent, text kept) with a short inline warning by the input. */
    function warnInline(box) {
      const input = ChatDom.input(box);
      if (!input) return;
      const host = input.parentElement || box;
      let w = host.querySelector(':scope > .twf-chatwarn');
      if (!w) { w = el('div', { class: 'twf-ui twf-chatwarn', role: 'alert', text: BLOCK_WARN }); host.insertBefore(w, input); }
      clearTimeout(w.__t); w.__t = setTimeout(() => w.remove(), 4000);
    }
    function manualBlock(e, box) {
      if (!box || !engine.isManual()) return false;
      const draft = draftOf(box);
      if (!draft || engine.clientMatch(draft).parsed.type !== 'call') return false; // normal chat still sends
      e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      closeAc();
      warnInline(box);
      return true;
    }
    C.manualBlock = manualBlock;
    /** Battle stat range check for a typed chat call (cached stats only, synchronous). Unknown stats -> sends. */
    function tooStrongBlock(e, box) {
      const draft = draftOf(box);
      if (!draft) return false;
      const cm = engine.clientMatch(draft);
      if (cm.parsed.type !== 'call' || !cm.clientMatch) return false;
      const t = engine.knownTargetStats(cm.clientMatch.targetId);
      const r = TWFCallCore.statRangeCheck(engine.myStats(), t ? t.total : 0, engine.settings().statRatioMax);
      if (r.result !== 'too_strong') return false;
      e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      closeAc();
      ui.showTooStrong({ id: cm.clientMatch.targetId, name: cm.clientMatch.targetName }, r);
      return true;
    }
    C.tooStrongBlock = tooStrongBlock;

    /* ---- send guard: block double-calls on Enter / send button (YOUR message only) ---- */
    function chatBoxOf(node) {
      const root = ChatDom.root();
      if (!root || !node || !root.contains(node)) return null;
      return ChatDom.factionBoxes(root).find((b) => b.contains(node)) || null;
    }
    function draftOf(box) { const i = ChatDom.input(box); return i ? (i.value != null ? i.value : i.textContent) : ''; }
    function guard(e, box) {
      if (C.posting) return false; // our own confirmed phone-button post (allowed under the Manual Mode overlay too)
      if (manualBlock(e, box)) return true;
      if (box && tooStrongBlock(e, box)) return true;
      if (!Config.get('blockDuplicateSend') || !box) return false;
      const dup = engine.duplicateCheck(draftOf(box));
      if (!dup) return false;
      e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      closeAc();
      ui.showBlocked(dup);
      return true;
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const t = e.target;
      if (!t || (!/TEXTAREA|INPUT/.test(t.tagName) && !t.isContentEditable)) return;
      guard(e, chatBoxOf(t));
    }, true);
    const sendGuard = (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button, [class*="send"], [role="button"]') : null;
      if (!btn || btn.closest('.twf-ui')) return;
      const box = chatBoxOf(btn);
      if (!box) return;
      const input = ChatDom.input(box);
      if (!input || input === btn || btn.contains(input)) return;
      const label = String(btn.className || '') + ' ' + (btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('type') || '') + ' ' + (btn.getAttribute('title') || '');
      if (!/send|submit/i.test(label) && !(btn.parentElement && /send/i.test(String(btn.parentElement.className || '')))) return;
      guard(e, box);
    };
    /* ---- v1.3.0: faction chat send button lookup, chat ☎️ (above Send) and the confirmed-call chat post ---- */
    function findSend(box) {
      const input = ChatDom.input(box);
      return Array.from(box.querySelectorAll('button, [role="button"]')).find((b) => {
        if (b.closest('.twf-ui') || b === input || (input && b.contains(input))) return false;
        const label = String(b.className || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('type') || '') + ' ' + (b.getAttribute('title') || '');
        return /send|submit/i.test(label) || (b.parentElement && /send/i.test(String(b.parentElement.className || '')));
      }) || null;
    }
    C.findSend = findSend;
    /** Post one message to the (first open) Faction chat: native value setter + input event, then Send / Enter. */
    C.postToFactionChat = function (text) {
      const root = ChatDom.root();
      const boxes = root ? ChatDom.factionBoxes(root) : [];
      const box = boxes.find((b) => ChatDom.input(b)) || null;
      if (!box) return false; // PDA native chat / no chat open: call log only
      const input = ChatDom.input(box);
      setDraft(input, text);
      C.posting = true;
      try {
        const send = findSend(box);
        if (send) send.click();
        else for (const t of ['keydown', 'keypress', 'keyup']) input.dispatchEvent(new KeyboardEvent(t, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      } finally { C.posting = false; }
      C.lastPost = { text, at: Date.now() };
      return true;
    };
    /**
     * Find every enemy named ANYWHERE in a typed / pasted message (as-is, no trigger words needed):
     * [ID] / XID / bare roster ids, then 1-3 word windows fuzzy-matched against the roster (>= 0.8).
     * Exact (1.0) hits win over fuzzy ones. -> [player] sorted best first.
     */
    C.findTargetsInText = function (raw) {
      const roster = engine.roster();
      const text = String(raw == null ? '' : raw);
      if (!text.trim() || !roster.length) return [];
      const prepared = TWFMatcher.prepareRoster(roster);
      const best = new Map();
      const add = (p, sc) => { const k = String(p.id); if (!best.has(k) || best.get(k).score < sc) best.set(k, { player: p, score: sc }); };
      for (const m of text.matchAll(/\[(\d{3,9})\]|XID=(\d{3,9})|(?:^|[^\d])(\d{4,9})(?=$|[^\d])/g)) {
        const id = m[1] || m[2] || m[3]; const e = prepared.find((x) => x.id === id); if (e) add(e.player, 1);
      }
      const words = text.replace(/\[\d+\]/g, ' ').split(/[^A-Za-z0-9_\-.]+/).map((w) => w.replace(/^[.\-]+|[.\-]+$/g, '')).filter(Boolean);
      for (let i = 0; i < words.length; i++) {
        for (let n = 1; n <= 3 && i + n <= words.length; n++) {
          const parts = words.slice(i, i + n);
          for (const cand of n === 1 ? [parts[0]] : [parts.join(' '), parts.join('_'), parts.join('')]) {
            if (cand.replace(/[^A-Za-z0-9]/g, '').length < 3) continue;
            for (const x of TWFMatcher.rankCandidates(cand, prepared, { limit: 3 })) if (x.score >= 0.8) add(x.player, x.score);
          }
        }
      }
      let list = Array.from(best.values()).sort((a, b) => b.score - a.score);
      if (list.some((x) => x.score >= 0.999)) list = list.filter((x) => x.score >= 0.999);
      return list.map((x) => x.player);
    };
    C.chatPhone = async function (box, btn) {
      const raw = draftOf(box); // taken as-is
      if (!String(raw || '').trim()) { ui.toast('Type or paste a target in faction chat first'); return { ok: false, error: 'empty' }; }
      const found = C.findTargetsInText(raw);
      closeAc();
      if (!found.length) { ui.toast('No enemy name found in "' + raw + '"'); return { ok: false, error: 'no_match' }; }
      const go = (p, b) => tapClaim({ id: String(p.id), name: p.name }, b || btn, 'chat_phone'); // same /api/claim as every path
      if (found.length > 1) { ui.showPick(found, (p, b) => go(p, b)); return { ok: false, error: 'pick', options: found }; }
      return go(found[0]);
    };
    /** Small ☎️ directly ABOVE each Faction chat Send button (Torn web chat only; PDA native chat has no DOM for it). */
    C.decorateSend = function () {
      const root = ChatDom.root();
      if (!root) return 0;
      let n = 0;
      for (const box of ChatDom.factionBoxes(root)) {
        const send = findSend(box);
        if (!send || !send.parentElement) continue;
        const host = send.parentElement;
        if (host.querySelector(':scope > .twf-chatphone')) { n++; continue; }
        if (getComputedStyle(host).position === 'static') host.classList.add('twf-pos-rel');
        const b = el('button', { type: 'button', class: 'twf-ui twf-chatphone', title: 'Call the typed target (TWF)', 'aria-label': 'Call typed target', text: '\u260E\uFE0F' });
        b.addEventListener('click', (e) => { stop(e); C.chatPhone(box, b); });
        b.style.right = Math.max(0, (host.clientWidth || 0) - (send.offsetLeft || 0) - (send.offsetWidth || 0)) + 'px';
        host.insertBefore(b, send);
        n++;
      }
      return n;
    };
    document.addEventListener('pointerdown', sendGuard, true);
    document.addEventListener('click', sendGuard, true);
    document.addEventListener('submit', (e) => { const box = chatBoxOf(e.target); if (box) guard(e, box); }, true);

    /* ---- live autocomplete popup ---- */
    function closeAc() { if (C.ac && C.ac.el) C.ac.el.remove(); C.ac = null; }
    function setDraft(input, value) {
      if (input.isContentEditable) { input.textContent = value; input.dispatchEvent(new Event('input', { bubbles: true })); return; }
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(input, value); else input.value = value; // React-controlled textarea safe
      input.dispatchEvent(new Event('input', { bubbles: true }));
      try { input.focus(); input.setSelectionRange(value.length, value.length); } catch (e) { /* */ }
    }
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (!Config.get('autocomplete') || !t || (!/TEXTAREA|INPUT/.test(t.tagName) && !t.isContentEditable)) return;
      const box = chatBoxOf(t);
      if (!box) return;
      const draft = t.value != null ? t.value : t.textContent;
      const s = TWFMatcher.suggestForDraft(draft, engine.roster(), engine.settings());
      closeAc();
      if (!s) return;
      const wrap = el('div', { class: 'twf-ac twf-ui', role: 'listbox' });
      wrap.appendChild(el('div', { class: 'hd', text: 'Tap Confirm to call' }));
      const roster = engine.roster();
      // Test Mode: sending "trigger + name" auto-locks the closest match, so no Confirm step for open targets.
      // Only already-called targets are shown (red CALLED -> HIT ALREADY CALLED); Enter on those is still blocked.
      const testMode = !!engine.settings().testMode;
      const sugs = testMode ? s.suggestions.filter((sg) => { const c0 = engine.activeCallFor(sg.player.id); return !!c0 && !Me.is(c0.callerId, c0.callerName); }) : s.suggestions;
      if (!sugs.length) return;
      if (testMode) wrap.firstChild.textContent = 'Test Mode \u00b7 already called';
      for (const sug of sugs) {
        const c = engine.activeCallFor(sug.player.id);
        const takenByOther = !!c && !Me.is(c.callerId, c.callerName);
        const live = roster.find((p) => String(p.id) === String(sug.player.id)) || sug.player;
        const status = live.state === 'Hospital' ? 'Hosp' : (live.state && live.state !== 'Unknown' ? live.state : '?');
        let last = 0;
        const act = (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          if (Date.now() - last < 600) return; // pointerdown + click fire for one tap
          last = Date.now();
          if (takenByOther) { closeAc(); ui.showBlocked(c); return; }
          setDraft(t, draft.slice(0, s.start) + sug.player.name + ' [' + sug.player.id + '] ');
          closeAc();
        };
        const btn = takenByOther
          ? el('button', { type: 'button', class: 'twf-blocked', 'aria-disabled': 'true', title: 'Already called by ' + c.callerName, text: '\u26D4 CALLED' })
          : el('button', { type: 'button', class: 'twf-confirm', text: 'Confirm' });
        btn.addEventListener('pointerdown', act);
        btn.addEventListener('click', act);
        const opt = el('div', { class: 'opt' + (takenByOther ? ' called' : ''), role: 'option', 'aria-disabled': takenByOther ? 'true' : null, 'data-target-id': sug.player.id }, [
          el('div', { class: 'nm' }, [
            el('span', { class: 'n', text: sug.player.name }),
            el('span', { class: 'st ' + (status === 'Hosp' ? 'hosp' : 'ok'), text: status }),
            el('span', { class: 's', text: takenByOther ? 'ALREADY CALLED by ' + c.callerName : (c ? 'your call' : Math.round(sug.score * 100) + '% match') })
          ]),
          btn
        ]);
        if (takenByOther) { opt.addEventListener('pointerdown', act); opt.addEventListener('click', act); }
        wrap.appendChild(opt);
      }
      document.body.appendChild(wrap);
      const pos = placeSuggestions(box.getBoundingClientRect(), t.getBoundingClientRect(), window.innerWidth, window.innerHeight, AC_WIDTH);
      wrap.setAttribute('data-side', pos.side);
      Object.assign(wrap.style, { width: AC_WIDTH + 'px', left: pos.left + 'px', top: pos.top != null ? pos.top + 'px' : '', bottom: pos.bottom != null ? pos.bottom + 'px' : '' });
      C.ac = { el: wrap, box };
    }, true);
    document.addEventListener('focusout', (e) => { if (C.ac && C.ac.box && e.target && C.ac.box.contains(e.target)) setTimeout(closeAc, 250); }, true);

    ui.scanNow = () => C.sweep(true);
    return C;
  }

  /** True when every mutation is our own UI (banner / sidebar / X marks): never feed our renders back into a re-render. */
  function isOwnNode(n) { const e = n && (n.nodeType === 1 ? n : n.parentElement); return !!(e && e.closest && e.closest('.twf-ui')); }
  function onlyOwnMutations(recs) {
    for (const r of recs || []) {
      if (!isOwnNode(r.target) && r.target !== document.body) return false;
      for (const n of Array.from(r.addedNodes || []).concat(Array.from(r.removedNodes || []))) {
        if (n.nodeType !== 1) { if (!isOwnNode(r.target)) return false; continue; }
        if (!(n.classList && n.classList.contains('twf-ui')) && !isOwnNode(n) && !isOwnNode(r.target)) return false;
      }
    }
    return true;
  }

  /* ------------------------------ Boot ------------------------------ */
  async function boot() {
    await Store.init(['config', 'server_settings', 'server_cache', 'local_state', 'backup_state', 'watcher_id', 'me', 'pill_pos', 'own_faction_id', 'stat_cache', 'my_bs_auto', 'my_bs_auto_at', 'my_position', 'test_chain', 'dismissed_helps', 'seen_chat_keys', 'watcher_manual', 'watcher_auto', 'calllog_open', 'calllog_seen']);
    Config.load();
    Me.detect(document);
    const style = document.createElement('style'); style.textContent = CSS; (document.head || document.documentElement).appendChild(style);
    let ui = null;
    let watcherRef = null;
    const engine = createEngine({ onChange: () => { if (!ui) return; ui.render(false); const v = engine.view(); renderOverlay(v.calls, v.meta); if (watcherRef) { try { watcherRef.syncBlock(); } catch (e) { /* */ } } } });
    ENGINE_REF = engine;
    ui = createUI(engine);
    UI_REF = ui;
    const watcher = createChatWatcher(engine, ui);
    CHAT_REF = watcher;
    watcherRef = watcher; // Manual Mode chat indicator follows every mode change
    W.TWFWarCallouts = { engine, ui, watcher, Config, Store, Me, ChatDom, activity: Activity, autoWatcher: () => autoWatcher(document, W), detectWebChat: () => detectWebChat(document, W), version: VERSION };
    // Automatic Watcher Mode: check now, every loop, and whenever Torn's chat root appears / disappears.
    const recheckWatcher = () => { try { if (autoWatcher(document, W)) { ui.toast('Watcher Mode turned on automatically (Torn web chat in use)'); engine.heartbeat(); ui.render(false); } } catch (e) { /* */ } };
    recheckWatcher();
    if (typeof MutationObserver !== 'undefined' && document.body) {
      let hadRoot = !!document.querySelector('#chatRoot');
      new MutationObserver(() => { try { const has = !!document.querySelector('#chatRoot'); if (has !== hadRoot) { hadRoot = has; recheckWatcher(); } } catch (e) { /* page torn down */ } }).observe(document.body, { childList: true });
    }

    let lastHeartbeat = 0;
    let lastStats = 0;
    const loop = async () => {
      try {
        const now = Date.now();
        recheckWatcher();
        // Chat watching + watcher heartbeat run straight through (v1.2.3), even on an idle / hidden tab.
        if (engine.isServer() && Config.get('watcherMode') && now - lastHeartbeat >= Math.min(Number(Config.get('heartbeatSec')) || 5, 5) * 1000) { lastHeartbeat = now; engine.heartbeat(); }
        if (engine.isServer() && now - (engine.lastWatchersPoll || 0) >= WATCHERS_POLL_MS) engine.refreshWatchers(); // watcher count + names + mode
        if (document.hidden) await watcher.sweep(false);
        else {
          engine.domRoster = parseWarDomRoster(document);
          if (engine.mode === 'server' && engine.hasServer()) {
            if (engine.backup) { if (now - engine.lastProbe >= Number(Config.get('healthProbeSec') || 30) * 1000) await engine.probe(); }
            else if (now - engine.lastPoll >= (Number(engine.settings().pollIntervalSec) || 10) * 1000) await engine.poll();
          }
          if (!engine.isServer()) {
            if (now - engine.apiRosterAt >= 15000) engine.refreshApiRoster();
            engine.localTick();
          }
          if (Config.get('localApiKey') && now - engine.chainAt >= 30000) engine.refreshChain().catch(() => {});
          await watcher.sweep(false);
          if (now - lastStats >= 20000) { lastStats = now; engine.refreshStats().catch(() => {}); }
        }
      } catch (e) { console.warn('[TWF War Callouts] loop', e); }
      setTimeout(loop, 2000);
    };
    // Hit-steal check: page-level delegated listener (survives React re-renders). Observes only, never
    // preventDefault/stopPropagation, so Torn's own "Start fight" click always goes through untouched.
    document.addEventListener('click', (e) => {
      if (!isAttackPage()) return;
      const t = e.target && e.target.closest ? e.target.closest('button, a, [role="button"], [data-action]') : null;
      if (!t || !isStartFight(t)) return;
      const tid = (String(location.href).match(/user2ID=(\d+)/i) || [])[1];
      const pc = tid ? engine.activeCallFor(tid) : null;
      if (!pc || Me.is(pc.callerId, pc.callerName)) return;
      START_DISMISSED.add(pc.id);
      document.querySelectorAll('.twf-xmark').forEach((x) => x.remove());
      engine.recordSteal(pc).then((r) => {
        // v1.3.0: hit-landed notifications are suppressed (the steal is still recorded for the Leader view)
      }).catch(() => {});
    }, true);
    for (const type of ['pointerdown', 'mousedown', 'touchstart', 'click']) W.addEventListener(type, outsideClickGuard, { capture: true, passive: false });
    let realign = 0;
    const realignX = () => { if (realign) return; realign = setTimeout(() => { realign = 0; try { const v = engine.view(); renderOverlay(v.calls, v.meta); } catch (e) { /* page gone */ } }, 50); };
    window.addEventListener('scroll', realignX, { passive: true });
    window.addEventListener('resize', realignX, { passive: true });
    if (typeof MutationObserver !== 'undefined' && document.body) new MutationObserver((recs) => { try { if (isAttackPage() && !onlyOwnMutations(recs)) realignX(); } catch (e) { /* page gone */ } }).observe(document.body, { childList: true, subtree: true });

    // Live pickup: 1.5s light re-check of Faction chat while actively viewed (React re-mounts / late #faction-<id>).
    setInterval(() => { watcher.sweep(false); }, 1500);
    // Watcher presence: release immediately when this page goes away.
    const bye = () => { try { engine.beaconOff(); } catch (e) { /* */ } };
    window.addEventListener('pagehide', bye);
    window.addEventListener('beforeunload', bye);
    let lastHelpSig = '';
    // Countdown + overlay refresh every second (no network).
    setInterval(() => {
      if (document.hidden) return;
      const now = engine.serverNow();
      document.querySelectorAll('[data-twf-countdown]').forEach((n) => { n.textContent = fmtSec((Number(n.getAttribute('data-twf-countdown')) - now) / 1000); });
      // Cry for Help ends right at 0:00 (or the moment its target is in Hospital): prune, then re-render once.
      const pruned = engine.pruneHelps();
      const v = engine.view();
      const hsig = (v.helps || []).map((h) => h.id).join(',');
      if (pruned || hsig !== lastHelpSig) { lastHelpSig = hsig; ui.render(false); }
      renderOverlay(v.calls, v.meta); ui.renderPill(); renderHelpBanner();
      document.querySelectorAll('.twf-diag').forEach((n) => { const t = ui.diagText(); if (n.textContent !== t) n.textContent = t; });
    }, 1000);
    // Pull immediately when the member opens / returns to the page.
    const wake = () => { if (!document.hidden && engine.mode === 'server' && !engine.backup && engine.hasServer()) engine.poll(); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('pageshow', wake);
    if (engine.mode === 'server' && engine.hasServer()) await engine.poll();
    else if (engine.mode === 'server') engine.lastError = 'No server URL set: open Settings, or switch to Local mode';
    ui.render(true);
    loop();
  }

  /* ------------------------------ Test hook / autostart ------------------------------ */
  const internals = { DEFAULT_CONFIG, NS, TWFMatcher, TWFTorn, TWFCallCore, Http, Store, Config, Me, LocalTorn, ChatDom, createEngine, parseWarDomRoster, parseStatusText, normalizeHttpResult, renderOverlay, fmtSec, placeSuggestions, Activity, detectWebChat, autoWatcher, isTornPda, outsideBlock, UNLOCKED_OUTSIDE, parseStatNumber, formatStatNumber, shouldShowHelp, StatCache, scrapePageStats, VERSION };
  if (W.__TWF_NO_AUTOSTART__) { W.__TWF_INTERNALS__ = internals; return; }
  if (W.__TWF_WAR_CALLOUTS_LOADED__) return;
  W.__TWF_WAR_CALLOUTS_LOADED__ = true;
  const start = () => boot().catch((e) => console.error('[TWF War Callouts] failed to start', e));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
