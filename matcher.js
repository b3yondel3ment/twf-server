'use strict';
/**
 * TWF War Callouts — trigger-phrase parser + fuzzy opponent-roster matcher.
 *
 * The block between the @@TWF_MATCHER_CORE markers is copied byte-for-byte into
 * twf-war-callouts.user.js by tools/sync-cores.js, and tests/userscript.test.js fails
 * if the two copies ever drift. Edit it HERE, then run `node tools/sync-cores.js`.
 */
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

if (typeof module !== 'undefined' && module.exports) module.exports = TWFMatcher;
