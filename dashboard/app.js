// Token Launch Radar's page. It reads window.RADAR (written beside dashboard/ by
// main.ts from the same board) and renders the ranked board, a detail view for
// each protocol, the live-token set and the model that fitted it. No network:
// every byte it shows is in data.js, and the page recomputes each row's implied
// value from its own factors and checks it against the board's number, so the
// page's code and the board's data are visibly the same arithmetic.
(function () {
  'use strict';

  var DATA = window.RADAR;
  if (!DATA) return;
  var rows = DATA.rows;
  var live = DATA.live;
  var model = DATA.value_model;
  var odds = DATA.odds_model;
  var topValue = rows.length ? rows[0].implied_value_usd : 1;

  var params = new URLSearchParams(window.location.search);
  var state = {
    q: params.get('q') || '',
    category: params.get('category') || 'all',
    chain: params.get('chain') || 'all',
    sort: params.get('sort') || 'implied',
    watchlist: params.get('watchlist') === '1',
    tab: params.get('tab') || 'board',
    detail: params.get('detail') || null,
  };

  var $ = function (id) { return document.getElementById(id); };

  var usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd0.format(Math.round(n));
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.round(days) + 'd';
  }
  function fmtOdds(o) {
    if (o === null || o === undefined) return 'n/a';
    return Math.round(o * 100) + '%';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // The integrity strip: what the snapshot is, and what is missing from it.
  function renderStrip() {
    var g = DATA.integrity;
    $('asof').textContent = DATA.as_of;
    $('strip').innerHTML =
      stat(DATA.board_size, 'ranked') +
      stat(DATA.watchlist_size, 'on the watchlist') +
      stat(g.protocols, 'protocols in snapshot') +
      stat(g.live_token, 'already trade a token') +
      stat(fmtPct(model.r2 * 100).replace('%', '') + ' R\u00B2', 'value model fit') +
      stat(fmtOdds(odds.accuracy) + ' acc.', 'token-odds fit');
    function stat(value, label) {
      return '<div class="stat"><b>' + esc(value) + '</b><span>' + esc(label) + '</span></div>';
    }
    $('foot-source').textContent = 'Snapshot: ' + DATA.source + '. Floor for the watchlist: ' + fmtUsd(DATA.floor_usd) + '.';
  }

  function fillSelects() {
    var cats = {};
    var chains = {};
    rows.forEach(function (r) {
      if (r.category) cats[r.category] = 1;
      r.chains.forEach(function (c) { chains[c] = 1; });
    });
    Object.keys(cats).sort().forEach(function (c) { addOption($('category'), c); });
    Object.keys(chains).sort().forEach(function (c) { addOption($('chain'), c); });
    function addOption(sel, value) {
      var o = document.createElement('option');
      o.value = value;
      o.textContent = value;
      sel.appendChild(o);
    }
    $('category').value = state.category in cats || state.category === 'all' ? state.category : 'all';
    $('chain').value = state.chain in chains || state.chain === 'all' ? state.chain : 'all';
  }

  function filtered() {
    var q = state.q.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (state.watchlist && !r.watchlist) return false;
      if (state.category !== 'all' && r.category !== state.category) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var key = state.sort;
    list.sort(function (a, b) {
      if (key === 'tvl') return b.tvl_usd - a.tvl_usd;
      if (key === 'growth') return (b.change_7d === null ? -Infinity : b.change_7d) - (a.change_7d === null ? -Infinity : a.change_7d);
      if (key === 'age') return (b.age_days === null ? -1 : b.age_days) - (a.age_days === null ? -1 : a.age_days);
      if (key === 'odds') return b.token_odds - a.token_odds;
      if (key === 'name') return a.name < b.name ? -1 : 1;
      return a.rank - b.rank;
    });
    return list;
  }

  function renderBoard() {
    var list = filtered();
    $('count').textContent = list.length + ' of ' + rows.length + ' ranked protocols shown' +
      (state.watchlist ? ' (watchlist only)' : '') +
      (state.category !== 'all' ? ' · ' + state.category : '') +
      (state.chain !== 'all' ? ' · ' + state.chain : '');
    var html = '';
    list.forEach(function (r) {
      var pct = Math.max(2, Math.round((r.implied_value_usd / topValue) * 100));
      html += '<tr data-slug="' + esc(r.slug) + '"' + (state.detail === r.slug ? ' class="selected"' : '') + '>' +
        '<td class="num rank' + (r.rank <= 3 ? ' top3' : '') + '">' + r.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span>' +
        (r.watchlist ? '<span class="badge">WATCHLIST</span>' : '') +
        '<span class="meta">' + esc(r.slug) + (r.category ? ' · ' + esc(r.category) : '') + '</span></td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num ' + (r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg') + '">' + fmtPct(r.change_7d) + '</td>' +
        '<td class="num">' + fmtAge(r.age_days) + '</td>' +
        '<td class="num"><span class="odds">' + fmtOdds(r.token_odds) + '</span></td>' +
        '<td class="num"><b>' + fmtUsd(r.implied_value_usd) + '</b><span class="valbar"><i style="width:' + pct + '%"></i></span></td>' +
        '<td><button type="button" class="btn" data-detail="' + esc(r.slug) + '">Farm plan</button></td>' +
        '</tr>';
    });
    $('board-body').innerHTML = html || '<tr><td colspan="8">Nothing matches this filter.</td></tr>';
    $('board-note').textContent = 'Implied value is the board\u2019s own claim, fitted from the ' +
      model.fit_n + ' protocols that record a market cap. Click a row for its model breakdown and farm plan.';
  }

  function renderDetail() {
    var box = $('detail');
    if (!state.detail) { box.hidden = true; box.innerHTML = ''; return; }
    var r = null;
    rows.forEach(function (row) { if (row.slug === state.detail) r = row; });
    if (!r) { box.hidden = true; return; }
    // Recompute the row from its own factors and check it against the board.
    var recomputed = Math.round(r.base_value_usd * r.growth_factor * r.age_factor);
    var matches = Math.abs(recomputed - r.implied_value_usd) <= Math.max(2, Math.round(r.implied_value_usd * 0.002));
    var steps = '';
    r.farm_steps.forEach(function (s) {
      var cut = s.lastIndexOf(' Cost: ');
      var action = cut > 0 ? s.slice(0, cut) : s;
      var cost = cut > 0 ? s.slice(cut + 1) : '';
      steps += '<li>' + esc(action) + '<span class="cost">' + esc(cost) + '</span></li>';
    });
    box.innerHTML =
      '<div class="detail-head"><div><h2>#' + r.rank + ' ' + esc(r.name) + '</h2>' +
      '<p class="sub">' + esc(r.slug) + (r.category ? ' · ' + esc(r.category) : '') +
      ' · ' + esc(r.chains.join(', ') || 'no chain recorded') +
      ' · records no token · TVL ' + fmtUsd(r.tvl_usd) + '</p></div>' +
      '<button type="button" class="btn" id="detail-close">Close</button></div>' +
      '<div class="detail-grid">' +
      kv(fmtUsd(r.implied_value_usd), 'Implied value', 'if a token traded at the fitted multiple') +
      kv(fmtOdds(r.token_odds), 'Token odds', 'fitted from the peers\u2019 record') +
      kv(r.peer_token_rate === null ? 'n/a' : fmtOdds(r.peer_token_rate), 'Peers with a token', 'same size and age, share that record one') +
      kv(fmtUsd(r.tvl_usd), 'TVL', '7d ' + fmtPct(r.change_7d)) +
      kv(fmtAge(r.age_days), 'Age with no token', 'since DefiLlama first tracked it') +
      kv('$' + r.farm_capital_usd + ' + gas', 'Farm budget', r.farm_hold_days + '-day hold') +
      '</div>' +
      '<h3>How the value is built</h3>' +
      '<div class="table-wrap"><table class="math"><tbody>' +
      '<tr><td>Base from TVL</td><td class="num">' + fmtUsd(r.base_value_usd) + '</td><td>10^(' + model.intercept.toFixed(3) + ' + ' + model.tvl_coef.toFixed(3) + ' \u00D7 log\u2081\u2080 TVL)</td></tr>' +
      '<tr><td>Growth factor</td><td class="num">' + r.growth_factor.toFixed(3) + '\u00D7</td><td>7-day change ' + fmtPct(r.change_7d) + ' (clamped to \u00B1' + model.growth_clamp[1] + '%)</td></tr>' +
      '<tr><td>Age factor</td><td class="num">' + r.age_factor.toFixed(3) + '\u00D7</td><td>' + fmtAge(r.age_days) + ' with no token recorded</td></tr>' +
      '<tr><td><b>Implied value</b></td><td class="num"><b>' + fmtUsd(r.implied_value_usd) + '</b></td><td>base \u00D7 growth \u00D7 age</td></tr>' +
      '</tbody></table></div>' +
      '<p class="check-line">Page recompute: ' + fmtUsd(recomputed) + (matches ? ' — matches the board.' : ' — differs from the board; do not trust this row.') + '</p>' +
      '<h3>Farm plan — ' + r.farm_hold_days + ' days, about $' + r.farm_capital_usd + ' of capital plus gas</h3>' +
      '<ol class="farm">' + steps + '</ol>' +
      '<p class="note">Implied value is a claim about worth, not a prediction that a token will be issued. ' +
      'Farm plans are starting points: verify every step on the protocol\u2019s own pages.</p>';
    box.hidden = false;
    $('detail-close').addEventListener('click', function () { setDetail(null); });
    function kv(value, label, sub) {
      return '<div class="kv"><b>' + esc(value) + '</b><span>' + esc(label) + '</span><small>' + esc(sub) + '</small></div>';
    }
  }

  function renderLive() {
    var html = '';
    live.forEach(function (p) {
      var ratio = p.mcap_usd ? (p.mcap_usd / p.tvl_usd).toFixed(2) + '\u00D7' : 'n/a';
      html += '<tr><td><span class="name">' + esc(p.name) + '</span><span class="meta">' + esc(p.slug) +
        (p.category ? ' · ' + esc(p.category) : '') + '</span></td>' +
        '<td class="num">' + fmtUsd(p.tvl_usd) + '</td>' +
        '<td class="num">' + (p.mcap_usd === null ? 'not recorded' : fmtUsd(p.mcap_usd)) + '</td>' +
        '<td class="num">' + ratio + '</td>' +
        '<td class="num ' + (p.change_7d === null ? '' : p.change_7d >= 0 ? 'pos' : 'neg') + '">' + fmtPct(p.change_7d) + '</td></tr>';
    });
    $('live-body').innerHTML = html;
    $('live-note').textContent = 'Top ' + live.length + ' by market cap, out of ' + DATA.integrity.live_token +
      ' protocols that record a token. ' + DATA.integrity.live_no_mcap + ' of those record a token but no market cap, so they never enter the fit.';
  }

  function renderModel() {
    var g = DATA.integrity;
    var ages = rows.map(function (r) { return r.age_days; }).filter(function (a) { return a !== null; });
    var oldest = ages.length ? Math.max.apply(null, ages) : 365;
    var ageSpan = Math.pow(10, -model.age_coef * (Math.log10(oldest + 1) - Math.log10(3)));
    var cv = model.cv_r2.map(function (v, i) {
      return '<tr><td>Fold ' + (i + 1) + ' held out</td><td class="num">' + v.toFixed(3) + '</td></tr>';
    }).join('');
    $('model-body').innerHTML =
      '<div class="model-cards">' +
      '<div class="card"><h3>The value model</h3><p>Fitted by least squares on the <b>' + model.fit_n +
      '</b> protocols that record a positive market cap, in this run, from this snapshot alone:</p>' +
      '<p class="mono">log\u2081\u2080(market cap) = ' + model.intercept.toFixed(3) + ' + ' + model.tvl_coef.toFixed(3) +
      ' \u00D7 log\u2081\u2080(TVL)<br>&nbsp;&nbsp;&nbsp;&nbsp;+ ' + model.growth_coef.toFixed(3) +
      ' \u00D7 7-day growth (clamped \u00B1' + model.growth_clamp[1] + '%)<br>&nbsp;&nbsp;&nbsp;&nbsp;+ ' + model.age_coef.toFixed(3) +
      ' \u00D7 log\u2081\u2080(age in days + 1)</p>' +
      '<p>Each pre-token protocol is scored by the same formula. A token&rsquo;s implied value is ' +
      '10 raised to that sum. No protocol name is ever special-cased.</p></div>' +
      '<div class="card"><h3>Held-out validation</h3><p>The fit is honest about being weak: TVL scale carries ' +
      'most of the signal, and a week of growth or a year of age adds little once TVL is in.</p>' +
      '<table><tbody><tr><td>In-sample R\u00B2</td><td class="num">' + model.r2.toFixed(3) + '</td></tr>' +
      '<tr><td>Mean absolute error</td><td class="num">' + model.mae_dex.toFixed(2) + ' dex</td></tr>' + cv +
      '<tr><td><b>Mean held-out R\u00B2</b></td><td class="num"><b>' + model.cv_mean.toFixed(3) + '</b></td></tr>' +
      '</tbody></table><p>Five folds, every fifth protocol by slug held out in turn. ' +
      'Treat implied values as order-of-magnitude: a rank is a claim, not a price.</p></div>' +
      '<div class="card"><h3>What the fit actually says</h3><p>TVL elasticity <b>' + model.tvl_coef.toFixed(2) +
      '</b>: ten times the TVL is worth about ' + (Math.pow(10, model.tvl_coef)).toFixed(1) + ' times the implied value. ' +
      'The growth slope is <b>' + model.growth_coef.toFixed(2) + '</b>: in the live set a one-week TVL spike ' +
      'is associated with a <i>lower</i> market-cap multiple, so the model trims spikes instead of chasing them ' +
      '&mdash; hot money, not durable value. The age slope is <b>' + model.age_coef.toFixed(2) +
      '</b>: across the ages on this board it moves a valuation by up to about ' + ageSpan.toFixed(1) +
      '\u00D7, with older protocols valued lower &mdash; in the live set, running longer with no token ' +
      'goes with a lower multiple.</p></div>' +
      '<div class="card"><h3>Token odds</h3><p>A logistic fit on all ' + odds.train_n + ' protocols: records a token, ' +
      'from log\u2081\u2080(TVL) and age in years. It calls the training set right <b>' + fmtOdds(odds.accuracy) +
      '</b> of the time; the base rate of recording a token is <b>' + fmtOdds(odds.base_rate) + '</b>. ' +
      'The odds are the peers&rsquo; record &mdash; how often protocols this big and this old record a token &mdash; ' +
      'not a forecast that one will appear.</p></div>' +
      '<div class="card"><h3>Integrity: what the snapshot does not say</h3><p>' + g.change_7d_missing +
      ' protocols record no 7-day change (treated as 0% growth); ' + g.listed_at_missing +
      ' record no listing date (treated as the median age, ' + fmtAge(677) + '); ' + g.mcap_sentinel +
      ' record a market cap of -1, the snapshot&rsquo;s sentinel for no figure, and are left out of the fit; ' +
      g.live_no_mcap + ' protocols record a token but no market cap and never enter the fit. ' +
      'The board ranks ' + DATA.board_size + ' pre-token protocols: all ' + DATA.watchlist_size +
      ' watchlist slugs plus ' + (DATA.board_size - DATA.watchlist_size) +
      ' more below the ' + fmtUsd(DATA.floor_usd) + ' floor. Exchanges, bridges, liquid-staking products, ' +
      'versioned pools and wrapped or staked products are never ranked, by the watchlist&rsquo;s own rule.</p></div>' +
      '<div class="card"><h3>Separation</h3><p>Live-token protocols are never ranked. Their market caps are ' +
      'the market&rsquo;s own values, shown on the &ldquo;Already trading&rdquo; tab; the board holds only ' +
      'protocols that record no token. Say a protocol &ldquo;records no token&rdquo;, never that it has none: ' +
      'a record can miss a token that exists.</p></div>' +
      '</div>';
  }

  function setTab(tab) {
    state.tab = tab;
    ['board', 'live', 'model'].forEach(function (t) {
      $('view-' + t).hidden = t !== tab;
      $('tab-' + t).classList.toggle('active', t === tab);
    });
  }

  function setDetail(slug) {
    state.detail = slug;
    renderBoard();
    renderDetail();
    if (slug) {
      var box = $('detail');
      if (box.scrollIntoView) box.scrollIntoView({ block: 'start' });
    }
  }

  function bind() {
    ['board', 'live', 'model'].forEach(function (t) {
      $('tab-' + t).addEventListener('click', function () { setTab(t); });
    });
    $('q').value = state.q;
    $('q').addEventListener('input', function (e) { state.q = e.target.value; renderBoard(); });
    $('category').addEventListener('change', function (e) { state.category = e.target.value; renderBoard(); });
    $('chain').addEventListener('change', function (e) { state.chain = e.target.value; renderBoard(); });
    $('sort').value = state.sort;
    $('sort').addEventListener('change', function (e) { state.sort = e.target.value; renderBoard(); });
    $('watchlist').checked = state.watchlist;
    $('watchlist').addEventListener('change', function (e) { state.watchlist = e.target.checked; renderBoard(); });
    $('board-body').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-detail]');
      var tr = e.target.closest('tr[data-slug]');
      var slug = btn ? btn.getAttribute('data-detail') : tr ? tr.getAttribute('data-slug') : null;
      if (slug) setDetail(state.detail === slug ? null : slug);
    });
  }

  renderStrip();
  fillSelects();
  bind();
  setTab(['board', 'live', 'model'].indexOf(state.tab) >= 0 ? state.tab : 'board');
  renderBoard();
  renderDetail();
  renderLive();
  renderModel();
})();
