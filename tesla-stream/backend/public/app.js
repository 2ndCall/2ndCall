/* tesla-stream – spillerside: kildeliste, start/stopp, lyd og status. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var api = TeslaStream.api;
  var busy = false;
  var lastSources = [];
  var current = { id: null, state: 'idle' };

  var query = new URLSearchParams(location.search); // ?lyd=enkel tvinger vanlig <audio src>
  var player = new TeslaStream.Player({ mount: $('mount'), audio: $('audio'), onUpdate: render, audioMode: query.get('lyd') || undefined });
  window.__player = player; // for feilsøking og automatiske tester

  var STATE_TEXT = { idle: 'Stoppet', starting: 'Starter …', playing: 'Spiller', ended: 'Ferdig', error: 'Feil', 'kobler til': 'Kobler til …', ukjent: '…' };
  var AUDIO_TEXT = { av: 'av', kobler: 'kobler …', spiller: 'spiller', blokkert: 'trykk «Lyd på»', feil: 'prøver igjen …', 'ingen-lyd': 'kilden har ikke lyd', dempet: 'slått av' };
  function ms(v) { return v === null || v === undefined || isNaN(v) ? '–' : (Math.abs(v) >= 1000 ? (v / 1000).toFixed(2) + ' s' : Math.round(v) + ' ms'); }

  function render(m) {
    current.id = m.source ? m.source.id : null;
    current.state = m.state;
    var pill = $('pill');
    pill.textContent = (STATE_TEXT[m.state] || m.state) + (m.source && m.state === 'playing' ? '' : '');
    pill.setAttribute('data-state', m.state);
    $('stop').disabled = busy || !(m.state === 'playing' || m.state === 'starting');
    var overlay = $('overlay');
    var showOverlay = m.state !== 'playing' || m.fpsDecode < 1;
    overlay.hidden = !showOverlay;
    if (showOverlay) {
      overlay.textContent = m.state === 'error' ? 'Kunne ikke spille kilden: ' + (m.error || 'ukjent feil')
        : m.state === 'playing' ? 'Laster bilde …'
        : m.state === 'starting' ? 'Starter …'
        : m.state === 'ended' ? 'Kilden er ferdig. Velg en kilde for å spille igjen.'
        : m.state === 'kobler til' ? 'Kobler til serveren …' : 'Velg en kilde for å starte';
    }
    $('s-fps').textContent = m.state === 'playing' ? m.fpsDecode.toFixed(1) + (m.width ? ' · ' + m.width + '×' + m.height : '') : '–';
    $('s-lat').textContent = m.state === 'playing' ? ms(m.videoLatencyMs) : '–';
    $('s-av').textContent = m.state === 'playing' && m.audioState === 'spiller' ? ms(m.avOffsetMs) : '–';
    $('s-kbps').textContent = m.state === 'playing' && m.kbps ? Math.round(m.kbps) + ' kbit/s' : '–';
    $('s-audio').textContent = AUDIO_TEXT[m.audioState] || m.audioState;
    var mute = $('mute');
    var on = player.audioWanted && m.audioState !== 'blokkert';
    mute.textContent = on ? 'Lyd av' : 'Lyd på';
    mute.setAttribute('aria-pressed', on ? 'true' : 'false');
    markCurrent();
  }

  function markCurrent() {
    var buttons = $('sources').querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var active = buttons[i].getAttribute('data-id') === current.id && (current.state === 'playing' || current.state === 'starting');
      if (active) buttons[i].setAttribute('aria-current', 'true'); else buttons[i].removeAttribute('aria-current');
      buttons[i].disabled = busy;
    }
    $('add-go').disabled = busy;
  }

  var KIND = { test: 'Innebygd test', file: 'Lokal fil', url: 'Åpen strøm' };
  function drawSources(list) {
    lastSources = list;
    var ul = $('sources');
    ul.textContent = '';
    if (!list.length) {
      var li = document.createElement('li'); li.className = 'empty';
      li.textContent = 'Ingen kilder funnet. Legg videofiler i media/-mappen på serveren.';
      ul.appendChild(li); return;
    }
    list.forEach(function (s) {
      var li = document.createElement('li');
      var b = document.createElement('button');
      b.className = 'src'; b.type = 'button'; b.setAttribute('data-id', s.id);
      var name = document.createElement('span'); name.textContent = s.title;
      var kind = document.createElement('small'); kind.textContent = (KIND[s.kind] || s.kind) + (s.host ? ' · ' + s.host : '');
      b.appendChild(name); b.appendChild(kind);
      b.addEventListener('click', function () { start(s.id); });
      li.appendChild(b);
      if (s.removable) {
        var x = document.createElement('button');
        x.className = 'rm'; x.type = 'button'; x.textContent = 'Fjern';
        x.setAttribute('aria-label', 'Fjern ' + s.title);
        x.addEventListener('click', function () { remove(s); });
        li.className = 'has-rm'; li.appendChild(x);
      }
      ul.appendChild(li);
    });
    markCurrent();
  }

  function say(text) { $('msg').textContent = text || ''; }
  function setBusy(v) { busy = v; markCurrent(); $('stop').disabled = v || !(current.state === 'playing' || current.state === 'starting'); }

  function loadSources() {
    return api('GET', '/api/sources').then(function (r) {
      if (r.status === 401) { location.reload(); return; }
      if (!r.ok) { say('Kunne ikke hente kildelisten (' + r.status + ').'); return; }
      drawSources(r.data.sources); say('');
      $('add').hidden = !r.data.urlInput;
    }).catch(function () { say('Får ikke kontakt med serveren. Prøver igjen ved neste oppdatering.'); });
  }

  function start(id) {
    if (busy) return;
    player.setAudioEnabled(true); // brukertrykket låser opp lydavspilling
    setBusy(true); say('');
    api('POST', '/api/start', { id: id }).then(function (r) {
      if (!r.ok) say(r.data && r.data.error ? 'Kunne ikke starte: ' + r.data.error : 'Kunne ikke starte kilden (' + r.status + ').');
    }).catch(function () { say('Får ikke kontakt med serveren.'); }).then(function () { setBusy(false); });
  }

  function remove(s) {
    if (busy || !window.confirm('Fjerne «' + s.title + '» fra listen?')) return;
    setBusy(true);
    api('POST', '/api/sources/remove', { id: s.id }).then(function (r) {
      if (!r.ok) say(r.data && r.data.error ? 'Kunne ikke fjerne: ' + r.data.error : 'Kunne ikke fjerne kilden (' + r.status + ').');
      return loadSources();
    }).catch(function () { say('Får ikke kontakt med serveren.'); }).then(function () { setBusy(false); });
  }

  $('add').addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (busy) return;
    setBusy(true); say('Sjekker adressen …');
    api('POST', '/api/sources/add', { url: $('add-url').value, title: $('add-title').value, live: $('add-live').checked }).then(function (r) {
      if (!r.ok) { say(r.data && r.data.error ? 'Adressen ble ikke lagt til: ' + r.data.error : 'Adressen ble ikke lagt til (' + r.status + ').'); return; }
      $('add-url').value = ''; $('add-title').value = ''; $('add-live').checked = false;
      return loadSources().then(function () { say('Lagt til «' + r.data.source.title + '». Trykk på den i listen for å spille.'); });
    }).catch(function () { say('Får ikke kontakt med serveren.'); }).then(function () { setBusy(false); });
  });

  $('stop').addEventListener('click', function () {
    if (busy) return;
    setBusy(true);
    api('POST', '/api/stop', {}).catch(function () { say('Får ikke kontakt med serveren.'); }).then(function () { setBusy(false); });
  });
  $('mute').addEventListener('click', function () {
    var on = player.audioWanted && player.audioState !== 'blokkert';
    player.setAudioEnabled(!on);
  });
  $('volume').addEventListener('input', function () { $('audio').volume = Number(this.value); });
  $('big').addEventListener('click', function () {
    var on = document.body.classList.toggle('big');
    this.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.textContent = on ? 'Vanlig visning' : 'Stor visning';
  });
  $('reload').addEventListener('click', loadSources);

  loadSources();
})();
