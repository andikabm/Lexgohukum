/* ==========================================================================
   LexGo.hukum — Frontend SPA Engine (GAS-PRO-API + Scale Turbo)
   Zero-delay SWR state, in-flight deduplication, anti-CORS POST, client CBT
   ========================================================================== */
(function () {
  'use strict';

  const CONFIG = window.LEXGO_CONFIG || {};
  const GAS_URL = String(CONFIG.GAS_URL || '').trim();
  const IS_CONFIGURED = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(GAS_URL);

  const LS_TOKEN = 'lexgo_token_v1';
  const LS_BOOT = 'lexgo_boot_v1';
  const LS_NAV_MINI = 'lexgo_nav_mini_v1';
  const LS_ZOOM = 'lexgo_cat_zoom_v1';
  const LS_EXAM_PREFIX = 'lexgo_exam_v1_';

  const _inflight = {};
  let _writeEpoch = 0;
  let _examInterval = null;
  let _submitting = false;

  const STATE = {
    route: 'landing', // landing | login | register | dashboard | biodata | paket | cat | review | pengumuman | akun | admin-*
    token: localStorage.getItem(LS_TOKEN) || '',
    boot: null,       // { user, paketList, riwayat, pengumuman, settings, stats }
    publicData: null, // { totalSoal, totalPaket, paketPreview, pengumuman }
    searchQuery: '',
    chartFilterCat: 'Semua',
    historyShowAll: false,
    paketFilterCat: 'Semua',
    annTab: 'pengumuman', // pengumuman | leaderboard
    annFilterCat: 'Semua',
    lbPaketId: '',
    lbData: null,
    exam: null,       // { sesiId, paket, questions, currentIdx, answers, flags, endTimeMs, waktuMulai }
    review: null,     // { summary, reviewItems }
    reviewFilter: 'semua',
    reviewSearch: '',
    admin: {
      overview: null,
      soalList: null,
      soalFilterPaket: '',
      soalFilterSub: '',
      soalFilterDiff: '',
      soalSearch: '',
      soalPage: 1,
      soalTab: 'soal',       // soal | paket
      verifTab: 'Menunggu',  // Menunggu | Disetujui | Ditolak | Semua
      userFilter: 'Semua',   // Semua | Aktif | Nonaktif
      userPage: 1,
      aksesList: null,
      selectedAksesId: '',
      usersList: null,
      userSearch: '',
      configData: null,
      migrasiRes: null
    },
    mobileMenuOpen: false,
    catNumsOpen: false,
    catZoom: Number(localStorage.getItem(LS_ZOOM)) || 1,
    navMini: localStorage.getItem(LS_NAV_MINI) === '1'
  };

  // ========================================================================
  // HELPERS
  // ========================================================================
  function esc(v) {
    return String(v === undefined || v === null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function initials(name) {
    const parts = String(name || 'LG').trim().split(/\s+/);
    return ((parts[0] || '')[0] || 'L').toUpperCase() + ((parts[1] || '')[0] || '').toUpperCase();
  }

  function fmtDate(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 16);
    return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fmtRupiah(n) {
    const num = Number(n || 0);
    if (!num) return 'Gratis';
    return 'Rp ' + num.toLocaleString('id-ID');
  }

  function fmtHMS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const hh = String(Math.floor(s / 3600)).padStart(2, '0');
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${hh} : ${mm} : ${ss}`;
  }

  function toast(msg, type = 'info') {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => { el.remove(); }, 3400);
  }

  function openModal(html, wide = false) {
    const root = document.getElementById('modal-root');
    root.innerHTML = `<div class="modal-box ${wide ? 'wide' : ''}">${html}</div>`;
    root.classList.remove('hidden');
    // Hubungkan label dengan inputnya
    root.querySelectorAll('.field').forEach((f, i) => {
      const label = f.querySelector('label'), inp = f.querySelector('input, select, textarea');
      if (!label || !inp) return;
      if (!inp.id) inp.id = 'modal-f' + i;
      label.htmlFor = inp.id;
    });
    root.onclick = function (e) {
      if (e.target === root) closeModal();
    };
  }

  // Dialog konfirmasi. Mengembalikan Promise<boolean>.
  function confirmModal(title, text, okLabel) {
    return new Promise(resolve => {
      openModal(`
        <div class="modal-head"><h3>${esc(title)}</h3></div>
        <p style="margin:0;color:var(--text-secondary);">${esc(text)}</p>
        <div class="modal-foot">
          <button class="btn btn-secondary" id="confirm-no" type="button">Batal</button>
          <button class="btn btn-primary" id="confirm-yes" type="button">${esc(okLabel)}</button>
        </div>`);
      const root = document.getElementById('modal-root');
      const done = ok => { document.removeEventListener('keydown', onKey); closeModal(); resolve(ok); };
      const onKey = e => { if (e.key === 'Escape') done(false); };
      document.addEventListener('keydown', onKey);
      root.onclick = e => { if (e.target === root) done(false); };
      document.getElementById('confirm-no').onclick = () => done(false);
      document.getElementById('confirm-yes').onclick = () => done(true);
      document.getElementById('confirm-no').focus();
    });
  }

  function closeModal() {
    const root = document.getElementById('modal-root');
    root.classList.add('hidden');
    root.innerHTML = '';
  }

  // ========================================================================
  // API LAYER (Anti-CORS text/plain + Deduplication + Background Drain)
  // ========================================================================
  async function api(action, data = {}, opts = {}) {
    if (!IS_CONFIGURED) {
      return { success: false, message: 'URL backend GAS belum dikonfigurasi di js/config.js.' };
    }
    const isRead = /^(get|list|boot|public|adminOverview)/i.test(action);
    if (!isRead) _writeEpoch++;

    const key = _writeEpoch + '|' + action + '|' + JSON.stringify(data || {});
    if (isRead && _inflight[key] && !opts.force) {
      return _inflight[key];
    }

    const p = (async () => {
      try {
        const res = await fetch(GAS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // WAJIB anti-CORS preflight
          body: JSON.stringify({ action, token: STATE.token, data })
        });
        const json = await res.json();
        if (json.code === 'AUTH_INVALID') {
          logout(true);
        }
        if (json.nq && json.nq > 0) {
          setTimeout(() => { api('drainNotif', {}, { silent: true }); }, 150);
        }
        return json;
      } catch (err) {
        if (!opts.silent) console.error('API error:', err);
        return { success: false, message: 'Gagal terhubung ke server GAS: ' + (err.message || err) };
      } finally {
        delete _inflight[key];
      }
    })();

    if (isRead) _inflight[key] = p;
    return p;
  }

  async function refreshBoot(silent = false) {
    if (!STATE.token) return;
    const res = await api('boot', {}, { silent, force: true });
    if (res.success && res.data) {
      STATE.boot = res.data;
      STATE.bootFailed = false;
      try { localStorage.setItem(LS_BOOT, JSON.stringify(res.data)); } catch (_) {}
      render();
    } else {
      if (!silent && res.message) toast(res.message, 'error');
      if (!STATE.boot && STATE.token) { STATE.bootFailed = true; render(); }
    }
  }

  function logout(silent = false) {
    STATE.token = '';
    STATE.boot = null;
    STATE.exam = null;
    stopExamTimer();
    localStorage.removeItem(LS_TOKEN);
    localStorage.removeItem(LS_BOOT);
    STATE.route = 'landing';
    render();
    if (!silent) toast('Anda telah keluar dari portal.', 'info');
    loadPublicData();
  }

  function go(route) {
    if (STATE.route === 'cat' && route !== 'cat' && STATE.exam) {
      // Tetap simpan progress ujian di localStorage jika peserta berpindah sementara
      saveExamToLS();
      stopExamTimer();
    }
    STATE.route = route;
    STATE.mobileMenuOpen = false;
    render();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // ========================================================================
  // SVG ICONS RINGAN
  // ========================================================================
  const ICO = {
    scales: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/></svg>',
    home: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    user: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    exam: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    book: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>',
    bell: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
    card: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg>',
    settings: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    logout: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
    search: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    download: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    shield: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>',
    menu: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/></svg>',
    db: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>'
  };

  // Ikon Lucide (lucide.dev, lisensi ISC) untuk tampilan baru
  const LUC = {
    eye: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" /> <circle cx="12" cy="12" r="3" /></svg>',
    left: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>',
    flag: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" /> <line x1="4" x2="4" y1="22" y2="15" /></svg>',
    grid: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2" /> <path d="M3 12h18" /> <path d="M12 3v18" /></svg>',
    zin: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8" /> <line x1="21" x2="16.65" y1="21" y2="16.65" /> <line x1="11" x2="11" y1="8" y2="14" /> <line x1="8" x2="14" y1="11" y2="11" /></svg>',
    zout: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8" /> <line x1="21" x2="16.65" y1="21" y2="16.65" /> <line x1="8" x2="14" y1="11" y2="11" /></svg>',
    target: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /> <circle cx="12" cy="12" r="6" /> <circle cx="12" cy="12" r="2" /></svg>',
    award: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m15.477 12.89 1.515 8.526a.5.5 0 0 1-.81.47l-3.58-2.687a1 1 0 0 0-1.197 0l-3.586 2.686a.5.5 0 0 1-.81-.469l1.514-8.526" /> <circle cx="12" cy="8" r="6" /></svg>',
    no: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /> <path d="m15 9-6 6" /> <path d="m9 9 6 6" /></svg>',
    help: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /> <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /> <path d="M12 17h.01" /></svg>',
    lock: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2" /> <path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>',
    arrow: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14" /> <path d="m12 5 7 7-7 7" /></svg>',
    scale: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" /> <path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z" /> <path d="M7 21h10" /> <path d="M12 3v18" /> <path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2" /></svg>',
    plus: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14" /> <path d="M12 5v14" /></svg>',
    edit: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /> <path d="m15 5 4 4" /></svg>',
    upload: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /> <polyline points="17 8 12 3 7 8" /> <line x1="12" x2="12" y1="3" y2="15" /></svg>',
    download: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /> <polyline points="7 10 12 15 17 10" /> <line x1="12" x2="12" y1="15" y2="3" /></svg>',
    x: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18" /> <path d="m6 6 12 12" /></svg>',
    check: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>',
    image: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2" ry="2" /> <circle cx="9" cy="9" r="2" /> <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" /></svg>',
    find: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8" /> <path d="m21 21-4.3-4.3" /></svg>',
    home: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="7" height="9" x="3" y="3" rx="1" /> <rect width="7" height="5" x="14" y="3" rx="1" /> <rect width="7" height="9" x="14" y="12" rx="1" /> <rect width="7" height="5" x="3" y="16" rx="1" /></svg>',
    beranda: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" /> <path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>',
    user: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /> <circle cx="12" cy="7" r="4" /></svg>',
    users: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /> <circle cx="9" cy="7" r="4" /> <path d="M22 21v-2a4 4 0 0 0-3-3.87" /> <path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>',
    exam: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" /> <path d="M14 2v4a2 2 0 0 0 2 2h4" /> <path d="M10 9H8" /> <path d="M16 13H8" /> <path d="M16 17H8" /></svg>',
    library: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 6 4 14" /> <path d="M12 6v14" /> <path d="M8 8v12" /> <path d="M4 4v16" /></svg>',
    book: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7v14" /> <path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" /></svg>',
    bell: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /> <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>',
    megaphone: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 18-5v12L3 14v-3z" /> <path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" /></svg>',
    card: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" /> <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" /></svg>',
    verif: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z" /> <path d="m9 12 2 2 4-4" /></svg>',
    settings: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /> <circle cx="12" cy="12" r="3" /></svg>',
    logout: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /> <polyline points="16 17 21 12 16 7" /> <line x1="21" x2="9" y1="12" y2="12" /></svg>',
    search: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8" /> <path d="m21 21-4.3-4.3" /></svg>',
    shield: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="7" height="9" x="3" y="3" rx="1" /> <rect width="7" height="5" x="14" y="3" rx="1" /> <rect width="7" height="9" x="14" y="12" rx="1" /> <rect width="7" height="5" x="3" y="16" rx="1" /></svg>',
    portal: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z" /> <path d="M22 10v6" /> <path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5" /></svg>',
    menu: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><line x1="4" x2="20" y1="12" y2="12" /> <line x1="4" x2="20" y1="6" y2="6" /> <line x1="4" x2="20" y1="18" y2="18" /></svg>',
    db: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3" /> <path d="M3 5V19A9 3 0 0 0 21 19V5" /> <path d="M3 12A9 3 0 0 0 21 12" /></svg>',
    panel: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2" /> <path d="M9 3v18" /></svg>',
    down: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>',
    right: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>',
    history: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /> <path d="M3 3v5h5" /> <path d="M12 7v5l4 2" /></svg>',
    clock: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /> <polyline points="12 6 12 12 16 14" /></svg>',
    ok: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /> <path d="m9 12 2 2 4-4" /></svg>',
    inbox: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12" /> <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /></svg>',
  };

  // Ilustrasi timbangan dan gedung pengadilan
  const ART_SCALES = '<svg viewBox="0 0 520 300" preserveAspectRatio="xMaxYMax slice" aria-hidden="true"><circle cx="360" cy="150" r="150" fill="#8f2323"/><path d="M-1500 300h3000V262H-1500z" fill="#4a0f0f"/><path d="M205 262h315v-16H205z" fill="#a83232"/><g><path d="M218 246h34V120h-34zM468 246h34V120h-34z" fill="#c95a5a"/><path d="M240 246h12V120h-12zM490 246h12V120h-12z" fill="#a83232"/><path d="M210 120h50v-14h-50zM460 120h50v-14h-50z" fill="#e48b8b"/></g><path d="M196 106 360 30l164 76z" fill="#b94242"/><path d="M360 30l164 76H360z" fill="#9c2e2e"/><path d="M350 84h20v150h-20z" fill="#fff"/><path d="M362 84h8v150h-8z" fill="#f3c9c9"/><path d="M318 246c0-14 18-18 42-18s42 4 42 18z" fill="#fff"/><path d="M360 228c24 0 42 4 42 18h-42z" fill="#f3c9c9"/><circle cx="360" cy="80" r="11" fill="#fff"/><path d="M284 104q76-26 152 0" stroke="#fff" stroke-width="7" fill="none" stroke-linecap="round"/><path d="M286 106l-26 62m26-62 26 62M434 106l-26 62m26-62 26 62" stroke="#f3c9c9" stroke-width="2.5"/><path d="M254 168h64a32 24 0 0 1-64 0zM402 168h64a32 24 0 0 1-64 0z" fill="#fff"/><path d="M286 168h32a32 24 0 0 1-32 24zM434 168h32a32 24 0 0 1-32 24z" fill="#f3c9c9"/></svg>';

  // ========================================================================
  // RENDER DISPATCHER
  // ========================================================================
  // Kolom pencarian memicu render ulang tiap ketikan: kembalikan fokus dan posisi kursor.
  function render() {
    const act = document.activeElement;
    let sel = '', caret = null;
    if (act && act.closest && act.closest('#app')) {
      if (act.id && act.tagName === 'INPUT') {
        sel = '#' + act.id;
        caret = [act.selectionStart, act.selectionEnd];
      } else if (act.tagName === 'BUTTON' && act.dataset.action) {
        sel = Object.keys(act.dataset).map(k => '[data-' + k + '="' + CSS.escape(act.dataset[k]) + '"]').join('');
      }
    }
    renderApp();
    const el = sel && document.querySelector('#app ' + sel);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (caret) try { el.setSelectionRange(caret[0], caret[1]); } catch (_) {}
  }

  function renderApp() {
    const app = document.getElementById('app');
    if (!app) return;

    if (!STATE.token) {
      if (STATE.route === 'login' || STATE.route === 'register') {
        app.innerHTML = renderAuthPage();
      } else {
        app.innerHTML = renderLandingPage();
      }
      bindEvents();
      return;
    }

    if (!STATE.boot) {
      app.innerHTML = `<div class="boot-splash"><div class="splash-card"><div class="brand-badge">${ICO.scales}</div><h2>LexGo.hukum</h2>${STATE.bootFailed
        ? '<p>Data gagal dimuat. Periksa koneksi internet Anda, lalu coba lagi.</p><div class="ax-row" style="justify-content:center"><button class="btn btn-primary" data-action="retry-boot">Coba Lagi</button><button class="btn btn-secondary" data-action="logout">Keluar</button></div>'
        : '<p>Menyiapkan ruang belajar Anda...</p>'}</div></div>`;
      bindEvents();
      return;
    }

    const isAdminRoute = STATE.route.startsWith('admin-');
    if (isAdminRoute && STATE.boot.user.role !== 'Admin') {
      STATE.route = 'dashboard';
    }

    if (STATE.route === 'cat' && STATE.exam) {
      app.innerHTML = renderCatView(); // layar penuh tanpa sidebar
      // Gulir panel nomor ke soal yang sedang dikerjakan
      const nums = document.querySelector('.ex-nums'), cur = nums && nums.querySelector('[aria-current]');
      if (cur) nums.scrollTop = cur.offsetTop - nums.clientHeight / 2;
    } else if (isAdminRoute) {
      app.innerHTML = renderShell(renderAdminView(), true, false);
    } else {
      app.innerHTML = renderShell(renderParticipantView(), false, false);
    }
    bindEvents();
  }

  // ========================================================================
  // 1. LANDING PAGE (beranda_masuk_portal_lexgo.hukum)
  // ========================================================================
  function renderLandingPage() {
    const pub = STATE.publicData || {};
    const pakets = pub.paketPreview || [];
    const totalSoal = Number(pub.totalSoal) || 0; // hanya tampil bila server mengirim angkanya
    const program = [
      ['Calon Hakim', 'Calon Hakim', LUC.scale, 'Hukum acara perdata dan pidana, kelembagaan MA, dan kode etik KEPPH.'],
      ['CPNS Hukum', 'CPNS Hukum', LUC.library, 'Persiapan analis perkara peradilan Mahkamah Agung, Kejaksaan, serta kementerian dan lembaga terkait.'],
      ['UPA', 'Ujian Profesi Advokat (UPA)', LUC.exam, 'Hukum acara perdata dan pidana, PTUN, surat kuasa khusus, dan kode etik advokat.']
    ];
    const unggul = [
      [LUC.clock, 'Waktu seperti ujian resmi', 'Kerjakan soal dengan batas waktu. Jawaban tersimpan otomatis.'],
      [LUC.scale, 'Pembahasan praktisi hukum', 'Analisis pasal, doktrin, dan yurisprudensi untuk setiap soal.'],
      [LUC.target, 'Rapor evaluasi', 'Lihat skor, passing grade, akurasi per sub-materi, dan rapor PDF.']
    ];

    return `
      <div class="ld" id="top">
        <header class="ld-top"><div class="ld-in">
          <a href="#top" class="ld-brand"><span class="brand-icon-box">${ICO.scales}</span>LexGo.hukum</a>
          <nav class="ld-links" aria-label="Bagian halaman">
            <a href="#program-seleksi">Program Seleksi</a><a href="#keunggulan">Keunggulan</a>${pakets.length ? '<a href="#paket-preview">Paket Try Out</a>' : ''}
          </nav>
          <div class="ld-acts">
            <button class="btn btn-secondary" data-action="go" data-route="login">Masuk</button>
            <button class="btn btn-primary ld-hide" data-action="go" data-route="register">Daftar Peserta</button>
          </div>
        </div></header>

        <main>
          <section class="ld-hero">
            <div class="ld-in">
              <div class="ld-hero-t">
                <h1>Taklukkan seleksi profesi dan instansi hukum dengan simulasi CAT akurat</h1>
                <p>Persiapan terstruktur untuk seleksi Calon Hakim, CPNS Hukum (Mahkamah Agung dan Kejaksaan), serta Ujian Profesi Advokat (UPA).</p>
                <div class="ax-row">
                  <button class="btn px-white" data-action="go" data-route="register">Mulai Latihan${LUC.arrow}</button>
                  <button class="btn ld-line" data-action="go" data-route="login">Masuk ke Akun</button>
                </div>
                ${totalSoal ? `<p class="ld-fact"><strong>${totalSoal.toLocaleString('id-ID')}</strong> soal dengan pembahasan untuk 3 jalur seleksi</p>` : ''}
              </div>
              ${ART_SCALES}
            </div>
          </section>

          ${!IS_CONFIGURED ? `<div class="ld-in"><p class="px-note"><strong>Mode pratinjau:</strong> isi <code>GAS_URL</code> di <code>js/config.js</code> agar login dan penyimpanan data aktif.</p></div>` : ''}

          <section class="ld-sec" id="program-seleksi"><div class="ld-in">
            <h2>Program seleksi</h2><p class="ld-sub">Pilih jalur ujian sesuai target karier hukum Anda.</p>
            <div class="ax-cards">${program.map(([kat, nama, ico, isi]) => `
              <article class="ov-card ax-paket"><div class="ax-cover ld-cover ${katClass(kat)}"><h3>${nama}</h3>${ico}</div>
                <div class="ax-paket-in"><p class="ax-p">${isi}</p><div><button class="btn btn-secondary" data-action="go" data-route="register" aria-label="Mulai persiapan ${nama}">Mulai${LUC.arrow}</button></div></div></article>`).join('')}</div>
          </div></section>

          <section class="ld-sec ld-soft" id="keunggulan"><div class="ld-in">
            <h2>Berlatih, lalu tahu apa yang perlu diperbaiki</h2>
            <div class="ld-feats">${unggul.map(([ico, j, isi]) => `<div>${ico}<div><h3>${j}</h3><p class="ax-p">${isi}</p></div></div>`).join('')}</div>
          </div></section>

          ${pakets.length ? `<section class="ld-sec" id="paket-preview"><div class="ld-in">
            <h2>Paket simulasi tersedia</h2><p class="ld-sub">Masuk atau daftar untuk mengerjakan paket simulasi CAT.</p>
            <div class="ax-cards">${pakets.slice(0, 3).map(p => `
              <article class="ov-card ax-paket"><div class="ax-paket-in">
                <div><span class="ov-note">${esc(p.KategoriSeleksi)}</span><h3 class="ld-h3">${esc(p.JudulPaket)}</h3><p class="ax-p">${esc(p.Deskripsi)}</p><p class="ov-note" style="margin-top:8px">${paketSpec(p)}</p></div>
                <div class="ax-between"><strong>${fmtRupiah(p.Harga)}</strong><button class="btn btn-primary" data-action="go" data-route="login" aria-label="Coba paket ${esc(p.JudulPaket)}">Coba Paket</button></div>
              </div></article>`).join('')}</div>
          </div></section>` : ''}
        </main>

        <footer class="ld-foot"><div class="ld-in"><span>LexGo.hukum, platform simulasi CAT dan bank soal hukum Indonesia</span><a href="#darurat" data-action="go-darurat">Akses Pengelola</a></div></footer>
      </div>`;
  }

  // ========================================================================
  // 2. AUTH PAGE (Login / Register / Darurat)
  // ========================================================================
  function renderAuthPage() {
    const isReg = STATE.route === 'register';
    const isDarurat = window.location.hash === '#darurat';
    const fld = (id, label, input) => `<div class="field"><label for="${id}">${label}</label>${input}</div>`;
    const pass = attrs => `<div class="au-pass"><input class="input" id="au-pass" type="password" name="password" required ${attrs}><button type="button" class="icon-btn" data-action="toggle-pass" aria-label="Tampilkan kata sandi" aria-pressed="false">${LUC.eye}</button></div>`;
    const title = isReg ? 'Daftar akun peserta' : (isDarurat ? 'Masuk pengelola (darurat)' : 'Masuk ke portal');
    const sub = isReg ? 'Mulai latihan simulasi CAT hukum.' : (isDarurat ? 'Khusus pengelola LexGo.hukum.' : 'Untuk peserta dan administrator.');

    return `
      <div class="au">
        <aside class="au-side">
          <div class="ld-brand"><span class="brand-icon-box">${ICO.scales}</span>LexGo.hukum</div>
          <p class="au-tag">Berlatih seperti ujian sebenarnya</p>
          ${ART_SCALES}
        </aside>
        <main class="au-main"><div class="au-box">
          <h1>${title}</h1><p class="ld-sub">${sub}</p>
          <form id="${isReg ? 'form-register' : 'form-login'}">
            ${isReg
              ? fld('au-nama', 'Nama lengkap', '<input class="input" id="au-nama" name="nama" required autocomplete="name" placeholder="Nama dan gelar">')
                + fld('au-email', 'Email aktif', '<input class="input" id="au-email" type="email" name="email" required autocomplete="email" placeholder="nama@email.com">')
                + fld('au-target', 'Target seleksi utama', '<select class="select" id="au-target" name="targetSeleksi"><option value="Calon Hakim">Calon Hakim</option><option value="CPNS Hukum">CPNS Hukum (MA / Kejaksaan / Kemenkumham)</option><option value="UPA">Ujian Profesi Advokat (UPA)</option></select>')
                + fld('au-instansi', 'Instansi atau kampus, opsional', '<input class="input" id="au-instansi" name="instansiAsal" autocomplete="organization">')
                + fld('au-pass', 'Kata sandi, minimal 6 karakter', pass('minlength="6" autocomplete="new-password"'))
              : fld('au-email', isDarurat ? 'Username pengelola' : 'Email atau username', `<input class="input" id="au-email" name="email" required autocomplete="username" autocapitalize="none" value="${isDarurat ? 'darurat' : ''}" placeholder="nama@email.com">`)
                + fld('au-pass', 'Kata sandi', pass('autocomplete="current-password"'))}
            <p class="px-note" id="auth-error" role="alert" hidden></p>
            <button class="btn btn-primary btn-full" type="submit" id="btn-auth-submit">${isReg ? 'Buat Akun &amp; Masuk' : 'Masuk ke Portal'}</button>
          </form>
          <p class="au-alt">${isReg ? 'Sudah punya akun?' : 'Belum punya akun?'} <button type="button" class="au-link" data-action="go" data-route="${isReg ? 'login' : 'register'}">${isReg ? 'Masuk' : 'Daftar peserta baru'}</button></p>
          <button type="button" class="au-link" data-action="go" data-route="landing">${LUC.left}Kembali ke beranda</button>
        </div></main>
      </div>`;
  }

  // Galat masuk/daftar tampil di dalam form, dekat tombolnya
  function authError(msg) {
    const box = document.getElementById('auth-error');
    if (!box) { if (msg) toast(msg, 'error'); return; }
    box.textContent = msg || '';
    box.hidden = !msg;
  }

  // ========================================================================
  // 3. SHELL SIDEBAR + MAIN WORKSPACE
  // ========================================================================
  function renderShell(contentHtml, isAdminMode, isCatMode) {
    const user = STATE.boot.user || {};
    const paketList = STATE.boot.paketList || [];
    const pengumuman = STATE.boot.pengumuman || [];
    const activePaketCount = paketList.filter(p => p.aksesStatus === 'Aktif').length;

    const participantNav = [
      { id: 'dashboard', label: 'Beranda', icon: LUC.beranda },
      { id: 'biodata', label: 'Biodata', icon: LUC.user },
      { id: 'paket', label: 'Try Out', icon: LUC.exam, badge: activePaketCount || '' },
      { id: 'latihan', label: 'Latihan Soal', icon: LUC.book },
      { id: 'pengumuman', label: 'Pengumuman', icon: LUC.megaphone, badge: pengumuman.length || '' },
      { id: 'pembayaran', label: 'Pembayaran', icon: LUC.card },
      { id: 'akun', label: 'Akun', icon: LUC.settings }
    ];

    const adminNav = [
      { id: 'admin-overview', label: 'Overview', icon: LUC.home },
      { id: 'admin-soal', label: 'Paket & Bank Soal', icon: LUC.library },
      { id: 'admin-verif', label: 'Verifikasi Bayar', icon: LUC.verif, badge: pendingVerifCount() || '' },
      { id: 'admin-users', label: 'Direktori Peserta', icon: LUC.users },
      { id: 'admin-pengumuman', label: 'Pengumuman', icon: LUC.megaphone },
      { id: 'admin-sistem', label: 'Pengaturan & Migrasi', icon: LUC.settings }
    ];

    const navList = isAdminMode ? adminNav : participantNav;
    const activeRoute = STATE.route === 'cat' ? 'paket' : (STATE.route === 'review' ? 'dashboard' : STATE.route);
    const useProtrude = !isAdminMode && !isCatMode && activeRoute === 'dashboard';

    return `
      <div class="app-shell ${isAdminMode ? 'admin-mode' : ''} ${STATE.navMini ? 'nav-mini' : ''}">
        <aside class="sidebar ${STATE.mobileMenuOpen ? 'open' : ''}">
          <div class="sidebar-brand">
            <div class="sidebar-brand-icon">${ICO.scales}</div>
            <div class="sidebar-brand-text">
              <strong>LexGo.hukum</strong>
              <small>${isAdminMode ? 'Panel Admin' : 'Portal Peserta'}</small>
            </div>
          </div>

          <nav class="sidebar-nav">
            ${navList.map(item => {
              const isAct = activeRoute === item.id;
              const cls = isAct ? (useProtrude ? 'active-protrude' : 'active-pill') : '';
              return `
                <button class="nav-item ${cls}" data-action="nav" data-route="${item.id}" title="${esc(item.label)}" ${isAct ? 'aria-current="page"' : ''}>
                  <span class="nav-item-left">${item.icon}<span>${item.label}</span></span>
                  ${item.badge ? `<span class="nav-badge">${item.badge}</span>` : ''}
                </button>
              `;
            }).join('')}
          </nav>

          ${!isAdminMode && !isCatMode ? `
            <div class="sidebar-promo">
              <strong>Paket Tryout Terkurasi</strong>
              <p>Uji ketahanan waktu CAT Calon Hakim, CPNS MA &amp; UPA.</p>
              <button class="btn btn-amber-solid btn-sm btn-full" data-action="nav" data-route="paket">Lihat Paket</button>
            </div>
          ` : ''}

          <div class="sidebar-footer">
            ${user.role === 'Admin' ? `
              <button class="nav-item foot-btn" data-action="nav" data-route="${isAdminMode ? 'dashboard' : 'admin-overview'}">
                <span class="nav-item-left">${isAdminMode ? LUC.portal : LUC.shield}<span>${isAdminMode ? 'Portal Peserta' : 'Panel Admin'}</span></span>
              </button>
            ` : ''}
            <button class="nav-item foot-btn" data-action="logout">
              <span class="nav-item-left">${LUC.logout}<span>Keluar</span></span>
            </button>
          </div>
        </aside>

        <button class="nav-scrim ${STATE.mobileMenuOpen ? 'open' : ''}" data-action="toggle-mobile-menu" aria-label="Tutup menu"></button>

        <div class="main-workspace ${isCatMode ? 'slate-bg' : ''}">
          ${!isCatMode ? renderTopBar(user, isAdminMode) : ''}
          ${contentHtml}
        </div>
      </div>
    `;
  }

  function pendingVerifCount() {
    const ov = STATE.admin.overview;
    return Number((ov && ov.kpi && ov.kpi.pendingVerif) || 0);
  }

  function renderTopBar(user, isAdminMode) {
    // Admin: lonceng menuju antrean pembayaran. Peserta: menuju pengumuman.
    const count = isAdminMode ? pendingVerifCount() : (STATE.boot.pengumuman || []).length;
    const label = isAdminMode ? 'Pembayaran menunggu verifikasi' : 'Pengumuman';
    return `
      <header class="topbar">
        <div class="topbar-left">
          <button class="mobile-menu-btn" data-action="toggle-mobile-menu" aria-label="Buka menu">${LUC.menu}</button>
          <button class="icon-btn nav-toggle" data-action="toggle-nav-mini" aria-label="Ciutkan atau lebarkan sidebar">${LUC.panel}</button>
          <div class="search-box">
            <span class="search-ico">${ICO.search}</span>
            <input type="text" id="global-search-input" value="${esc(STATE.searchQuery)}" aria-label="Cari" placeholder="${isAdminMode ? 'Cari soal, peserta, atau paket...' : 'Cari paket ujian atau materi hukum...'}">
          </div>
        </div>
        <div class="topbar-right">
          <button class="notif-btn" data-action="nav" data-route="${isAdminMode ? 'admin-verif' : 'pengumuman'}" title="${label}" aria-label="${label}: ${count}">
            ${LUC.bell}
            ${count ? `<span class="notif-count">${count > 99 ? '99+' : count}</span>` : ''}
          </button>
          <details class="user-menu">
            <summary class="user-chip" aria-label="Menu profil">
              ${LUC.down}
              <div class="user-chip-text">
                <strong>${esc(user.nama || 'Peserta')}</strong>
                <small>${esc(user.role === 'Admin' ? 'Administrator' : ('Peserta ' + (user.targetSeleksi || '')))}</small>
              </div>
              <div class="avatar-circle">${esc(initials(user.nama))}</div>
            </summary>
            <div class="user-menu-list">
              <button data-action="nav" data-route="akun">${LUC.user}Akun saya</button>
              <button data-action="logout">${LUC.logout}Keluar</button>
            </div>
          </details>
        </div>
      </header>
    `;
  }

  // ========================================================================
  // 4. PARTICIPANT VIEWS
  // ========================================================================
  function renderParticipantView() {
    switch (STATE.route) {
      case 'dashboard': return renderDashboard();
      case 'biodata': return renderBiodata();
      case 'paket':
      case 'latihan':
      case 'pembayaran': return renderKatalogPaket();
      case 'review': return renderReviewView();
      case 'pengumuman': return renderPengumumanLeaderboard();
      case 'akun': return renderBiodata(true);
      default: return renderDashboard();
    }
  }

  // Ujian yang belum dikumpulkan dan waktunya masih berjalan (tersimpan di perangkat ini)
  function findRunningExam() {
    for (const p of (STATE.boot.paketList || [])) {
      try {
        const s = JSON.parse(localStorage.getItem(LS_EXAM_PREFIX + p.PaketID) || 'null');
        if (s && s.endTimeMs > Date.now()) return { paket: p, done: Object.values(s.answers || {}).filter(Boolean).length };
      } catch (_) {}
    }
    return null;
  }
  const paketSpec = p => `${esc(p.JumlahSoal)} soal, ${esc(p.DurasiMenit)} menit, passing grade ${esc(p.PassingGrade)}`;
  const katClass = k => 'ax-cat-' + (k === 'CPNS Hukum' ? 'cpns' : (k === 'UPA' ? 'upa' : 'hakim'));
  const lulusPill = s => `<span class="pill ${s === 'Lulus' ? 'pill-success' : 'pill-danger'}">${esc(s)}</span>`;
  const KATEGORI = ['Semua', 'Calon Hakim', 'CPNS Hukum', 'UPA'];
  const katTabs = (action, cur) => `<div class="ax-tabs">${KATEGORI.map(c => `<button type="button" data-action="${action}" data-cat="${c}" aria-pressed="${cur === c}">${c}</button>`).join('')}</div>`;

  function renderSkorChart(rows) {
    const max = Math.max(100, ...rows.map(r => Math.max(Number(r.SkorTotal) || 0, Number(r.PassingGrade) || 0)));
    const pgs = [...new Set(rows.map(r => Number(r.PassingGrade) || 0))];
    const pg = pgs.length === 1 ? pgs[0] : 0; // garis batas hanya bila semua paket berbatas sama
    return `<div>
      <div class="ov-bars px-skor">
        ${rows.map(r => `<button data-action="open-review" data-sesi="${esc(r.SesiID)}" title="${esc(r.JudulPaket)}: ${esc(r.SkorTotal)}, ${esc(r.StatusLulus)}" aria-label="Buka pembahasan ${esc(r.JudulPaket)}, skor ${esc(r.SkorTotal)}"><i style="height:${Math.max(0, r.SkorTotal) / max * 82}%"></i></button>`).join('')}
        ${pg ? `<div class="px-line" style="bottom:${pg / max * 82}%"><span>Passing grade ${pg}</span></div>` : ''}
      </div>
      <div class="ov-axis">${rows.map(r => { const d = new Date(r.WaktuSelesai); return `<span><b>${esc(r.SkorTotal)}</b><br>${isNaN(d) ? '' : d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })}</span>`; }).join('')}</div>
    </div>`;
  }

  function renderDashboard() {
    const boot = STATE.boot;
    const user = boot.user;
    const pakets = boot.paketList || [];
    const stats = boot.stats || {};
    const q = STATE.searchQuery.toLowerCase().trim();
    const filteredHistory = (boot.riwayat || []).filter(r =>
      (STATE.chartFilterCat === 'Semua' || r.KategoriSeleksi === STATE.chartFilterCat)
      && (!q || String(r.JudulPaket).toLowerCase().includes(q) || String(r.KategoriSeleksi).toLowerCase().includes(q)));
    const chartSource = filteredHistory.slice(0, 8).reverse();
    const displayed = STATE.historyShowAll ? filteredHistory : filteredHistory.slice(0, 5);
    const nextPkg = pakets.find(p => p.aksesStatus === 'Aktif') || pakets[0];
    const run = findRunningExam();
    const first = esc(String(user.nama || 'Peserta').split(' ')[0]);
    const mini = (ico, label, val) => `<div class="px-mini"><span class="ov-stat-ico">${ico}</span><div><strong>${esc(val ?? 0)}</strong><small>${label}</small></div></div>`;

    return `
      <div class="page-body"><div class="ov-grid">
        <section class="px-hero">
          <div class="px-hero-t">
            <h1>Selamat datang, ${first}</h1>
            <p>${run ? `${esc(run.paket.JudulPaket)} masih berjalan. ${run.done} dari ${esc(run.paket.JumlahSoal)} soal sudah terjawab dan waktu ujian terus berjalan.` : `Lanjutkan persiapan ${esc(user.targetSeleksi || 'seleksi hukum')} Anda dengan simulasi CAT.`}</p>
            <div>${run
              ? `<button class="btn px-white" data-action="start-exam" data-paket="${esc(run.paket.PaketID)}">Lanjutkan Ujian${LUC.arrow}</button>`
              : `<button class="btn px-white" data-action="nav" data-route="paket">Pilih Paket Tryout${LUC.arrow}</button>`}</div>
          </div>
          ${ART_SCALES}
        </section>

        <section class="ov-card px-minis">
          ${mini(LUC.history, 'Total sesi', stats.totalSelesai)}${mini(LUC.target, 'Rata-rata skor', stats.rataSkor)}${mini(LUC.award, 'Tingkat lulus', (stats.persenLulus ?? 0) + '%')}
        </section>

        <div class="ov-21">
          <section class="ov-card ov-pad">
            <div class="ov-head"><h2>Perkembangan skor</h2>
              <select class="select px-auto" id="dash-cat-filter" aria-label="Jenis seleksi">${KATEGORI.map(c => `<option value="${c}" ${STATE.chartFilterCat === c ? 'selected' : ''}>${c === 'Semua' ? 'Semua seleksi' : c}</option>`).join('')}</select></div>
            ${chartSource.length ? renderSkorChart(chartSource) : adminEmpty(LUC.target, 'Belum ada skor', 'Selesaikan simulasi CAT pertama untuk melihat perkembangan skor di sini.')}
          </section>
          <section class="ov-card ov-pad px-reko">
            <div><h2>Rekomendasi tryout</h2>
            ${nextPkg ? `<h3 class="ax-h3">${esc(nextPkg.JudulPaket)}</h3><p class="ax-p">${esc(nextPkg.Deskripsi)}</p><p class="ov-note">${paketSpec(nextPkg)}</p>` : '<p class="ax-p">Belum ada paket yang tersedia.</p>'}</div>
            ${nextPkg ? (nextPkg.aksesStatus === 'Aktif'
              ? `<button class="btn btn-primary btn-full" data-action="start-exam" data-paket="${esc(nextPkg.PaketID)}">Mulai Simulasi</button>`
              : `<button class="btn btn-primary btn-full" data-action="open-payment-modal" data-paket="${esc(nextPkg.PaketID)}">Buka Akses</button>`) : ''}
          </section>
        </div>

        <section class="ov-card">
          <div class="ax-toolbar px-sb"><h2>Riwayat ujian</h2><div class="ax-row">
            <button class="btn btn-secondary btn-sm" data-action="export-history-csv">${LUC.download}Ekspor CSV</button>
            <button class="btn btn-secondary btn-sm" data-action="print-dashboard-pdf">${LUC.exam}Laporan PDF</button></div></div>
          ${displayed.length ? adminTable(['Paket', 'Selesai', 'Benar', 'Skor', 'Hasil', ''], displayed.map(r => [
            `<strong>${esc(r.JudulPaket)}</strong>`, esc(fmtDate(r.WaktuSelesai)), esc(r.PersentaseBenar) + '%', `<strong>${esc(r.SkorTotal)}</strong>`, lulusPill(r.StatusLulus),
            `<button class="btn btn-secondary btn-sm" data-action="open-review" data-sesi="${esc(r.SesiID)}">Pembahasan</button>`]))
            + (filteredHistory.length > 5 ? `<div class="ax-pager"><span>${displayed.length} dari ${filteredHistory.length} ujian</span><button class="btn btn-secondary btn-sm" data-action="toggle-history-all">${STATE.historyShowAll ? 'Ringkas' : 'Lihat Semua'}</button></div>` : '')
            : adminEmpty(LUC.history, 'Belum ada riwayat ujian', 'Hasil simulasi yang Anda kumpulkan akan muncul di sini.')}
        </section>
      </div></div>`;
  }

  function renderKatalogPaket() {
    const q = STATE.searchQuery.toLowerCase().trim();
    const isPay = STATE.route === 'pembayaran';
    const filtered = (STATE.boot.paketList || []).filter(p =>
      (STATE.paketFilterCat === 'Semua' || p.KategoriSeleksi === STATE.paketFilterCat)
      && (!q || String(p.JudulPaket).toLowerCase().includes(q) || String(p.Deskripsi).toLowerCase().includes(q))
      && (!isPay || p.IsBerbayar || p.aksesStatus !== 'Aktif'));
    const akses = { Aktif: ['pill-success', LUC.ok, 'Aktif'], Menunggu: ['pill-warning', LUC.clock, 'Menunggu verifikasi'], Ditolak: ['pill-danger', LUC.no, 'Ditolak'] };
    const [title, sub] = isPay ? ['Pembayaran', 'Status akses paket berbayar dan bukti transfer Anda.']
      : (STATE.route === 'latihan' ? ['Latihan Soal', 'Pilih paket untuk berlatih sesuai target seleksi Anda.'] : ['Try Out', 'Pilih paket simulasi CAT sesuai target seleksi Anda.']);

    return `<div class="page-body">
      ${adminHead(title, sub)}
      ${katTabs('filter-paket-cat', STATE.paketFilterCat)}
      ${filtered.length ? `<div class="ax-cards">${filtered.map(p => {
        const a = akses[p.aksesStatus] || ['pill-neutral', LUC.lock, 'Terkunci'];
        const id = esc(p.PaketID);
        return `<article class="ov-card ax-paket">
          <div class="ax-cover ${katClass(p.KategoriSeleksi)}">${esc(p.KategoriSeleksi)}</div>
          <div class="ax-paket-in">
            <div><span class="pill ${a[0]}">${a[1]}${a[2]}</span><h2 style="margin-top:10px">${esc(p.JudulPaket)}</h2><p class="ax-p">${esc(p.Deskripsi)}</p><p class="ov-note" style="margin-top:8px">${paketSpec(p)}</p>
              ${p.catatanAdmin ? `<p class="px-note"><strong>Catatan admin:</strong> ${esc(p.catatanAdmin)}</p>` : ''}</div>
            <div class="ax-between"><strong>${fmtRupiah(p.Harga)}</strong>${p.aksesStatus === 'Aktif'
              ? `<button class="btn btn-primary" data-action="start-exam" data-paket="${id}">Mulai Tes</button>`
              : `<button class="btn btn-secondary" data-action="open-payment-modal" data-paket="${id}">${p.aksesStatus === 'Menunggu' ? 'Perbarui Bukti' : 'Buka Akses'}</button>`}</div>
          </div></article>`;
      }).join('')}</div>` : `<section class="ov-card">${isPay && !q && STATE.paketFilterCat === 'Semua'
        ? adminEmpty(LUC.ok, 'Tidak ada tagihan', 'Semua paket yang tersedia sudah aktif.')
        : adminEmpty(LUC.inbox, 'Tidak ada paket yang cocok', 'Ubah jenis seleksi atau kata kunci pencarian.', '<button class="btn btn-secondary btn-sm" data-action="filter-paket-cat" data-cat="Semua">Tampilkan Semua Paket</button>')}</section>`}
    </div>`;
  }

  // ========================================================================
  // 5. RUANG SIMULASI CAT (ruang_simulasi_cat_lexgo.hukum)
  // ========================================================================
  function saveExamToLS() {
    if (!STATE.exam) return;
    try {
      localStorage.setItem(LS_EXAM_PREFIX + STATE.exam.paket.PaketID, JSON.stringify({
        sesiId: STATE.exam.sesiId,
        answers: STATE.exam.answers,
        flags: STATE.exam.flags,
        endTimeMs: STATE.exam.endTimeMs,
        waktuMulai: STATE.exam.waktuMulai,
        currentIdx: STATE.exam.currentIdx
      }));
    } catch (_) {}
  }

  function clearExamFromLS(paketId) {
    try { localStorage.removeItem(LS_EXAM_PREFIX + paketId); } catch (_) {}
  }

  function stopExamTimer() {
    if (_examInterval) {
      clearInterval(_examInterval);
      _examInterval = null;
    }
  }

  function startExamTimer() {
    stopExamTimer();
    _examInterval = setInterval(() => {
      if (!STATE.exam || STATE.route !== 'cat') return;
      const remSec = Math.max(0, Math.floor((STATE.exam.endTimeMs - Date.now()) / 1000));
      const el = document.getElementById('cat-timer-val');
      if (el) {
        el.textContent = fmtHMS(remSec);
        el.classList.toggle('urgent', remSec <= 300);
      }
      if (remSec <= 0) {
        stopExamTimer();
        toast('Waktu ujian habis! Jawaban Anda sedang dikumpulkan otomatis...', 'warning');
        submitExamNow(true);
      }
    }, 1000);
  }

  function renderCatView() {
    const ex = STATE.exam;
    const qList = ex.questions || [];
    const q = qList[ex.currentIdx] || qList[0];
    const n = ex.currentIdx + 1;
    const last = n >= qList.length;
    const answered = qList.filter(item => !!ex.answers[item.SoalID]).length;
    const remSec = Math.max(0, Math.floor((ex.endTimeMs - Date.now()) / 1000));
    const current = ex.answers[q.SoalID] || '';
    const flagged = !!ex.flags[q.SoalID];
    const submit = cls => `<button class="btn btn-primary ${cls}" data-action="cat-confirm-submit">Kumpulkan</button>`;

    return `<div class="ex" style="--z:${STATE.catZoom}">
      <header class="ex-top">
        <button class="icon-btn" data-action="nav" data-route="paket" aria-label="Kembali ke daftar paket">${LUC.left}</button>
        <div class="ex-title"><h2>${esc(ex.paket.JudulPaket)}</h2><span class="ov-note">${answered} dari ${qList.length} terjawab</span></div>
        <div class="ex-timer" role="timer" aria-label="Sisa waktu">${LUC.clock}<span id="cat-timer-val" class="${remSec <= 300 ? 'urgent' : ''}">${fmtHMS(remSec)}</span></div>
        ${submit('ex-wide')}
      </header>
      <div class="ex-prog"><i style="width:${answered / Math.max(1, qList.length) * 100}%"></i></div>

      <main class="ex-body">
        <section>
          <div class="ax-between">
            <div><h1>Soal ${n}</h1><span class="ov-note">${esc(q.SubMateri)}${q.TingkatKesulitan ? ', ' + esc(String(q.TingkatKesulitan).toLowerCase()) : ''}</span></div>
            <div class="ax-row" style="gap:2px"><button class="icon-btn" data-action="cat-zoom" data-step="-0.1" aria-label="Perkecil teks">${LUC.zout}</button><button class="icon-btn" data-action="cat-zoom" data-step="0.1" aria-label="Perbesar teks">${LUC.zin}</button></div>
          </div>
          <div class="ex-q">${esc(q.Pertanyaan).replace(/\n/g, '<br>')}</div>
          ${q.GambarURL ? `<img class="cat-q-img" src="${esc(q.GambarURL)}" alt="Ilustrasi soal">` : ''}
          <div class="ex-opts" role="radiogroup" aria-label="Pilihan jawaban">
            ${['A', 'B', 'C', 'D', 'E'].map(o => q['Opsi' + o] ? `<button class="ex-opt" role="radio" aria-checked="${current === o}" data-action="cat-select" data-soal="${esc(q.SoalID)}" data-opt="${o}"><b>${o}</b><span>${esc(q['Opsi' + o])}</span></button>` : '').join('')}
          </div>
        </section>

        <aside class="ov-card ex-nums ${STATE.catNumsOpen ? 'open' : ''}">
          <div class="ax-between"><h2>Nomor soal</h2><button class="icon-btn ex-narrow" data-action="cat-nums" aria-label="Tutup daftar nomor">${LUC.x}</button></div>
          <div class="ex-grid">${qList.map((item, i) => {
            const f = !!ex.flags[item.SoalID], a = !!ex.answers[item.SoalID];
            return `<button class="${f ? 'f' : (a ? 'a' : '')}" data-action="cat-jump" data-idx="${i}" ${i === ex.currentIdx ? 'aria-current="true"' : ''} aria-label="Soal ${i + 1}, ${f ? 'ragu-ragu' : (a ? 'dijawab' : 'belum dijawab')}">${i + 1}</button>`;
          }).join('')}</div>
          <div class="ov-key"><span><i style="background:var(--crimson-deep)"></i>Dijawab</span><span><i style="background:#F59E0B"></i>Ragu-ragu</span><span><i style="border:1px solid var(--border-input)"></i>Belum</span></div>
          <span class="ov-note">Passing grade: <strong>${esc(ex.paket.PassingGrade)}</strong></span>
          ${submit('ex-narrow')}
        </aside>
        <button class="ex-scrim ${STATE.catNumsOpen ? 'open' : ''}" data-action="cat-nums" aria-label="Tutup daftar nomor"></button>
      </main>

      <footer class="ex-foot"><div>
        <button class="btn btn-secondary" data-action="cat-prev" ${n === 1 ? 'disabled' : ''} aria-label="Soal sebelumnya">${LUC.left}<span class="ex-lbl">Sebelumnya</span></button>
        <div class="ax-row" style="flex-wrap:nowrap"><button class="btn btn-secondary ex-narrow" data-action="cat-nums" aria-label="Daftar nomor soal">${LUC.grid}</button>
        <button class="btn btn-secondary ${flagged ? 'ex-flag' : ''}" data-action="cat-flag" data-soal="${esc(q.SoalID)}" aria-pressed="${flagged}" aria-label="Ragu-ragu">${LUC.flag}<span class="ex-flag-t">Ragu-ragu</span></button></div>
        <button class="btn btn-primary" data-action="${last ? 'cat-confirm-submit' : 'cat-next'}" aria-label="${last ? 'Kumpulkan ujian' : 'Soal berikutnya'}">${last ? 'Kumpulkan' : `<span class="ex-lbl">Berikutnya</span>${LUC.right}`}</button>
      </div></footer>
    </div>`;
  }

  // ========================================================================
  // 6. HASIL & PEMBAHASAN CAT (hasil_pembahasan_cat_lexgo.hukum)
  // ========================================================================
  function renderReviewView() {
    const rev = STATE.review;
    if (!rev) return `<div class="page-body"><section class="ov-card">${adminEmpty(LUC.inbox, 'Pembahasan belum dimuat', 'Buka kembali dari riwayat ujian di Beranda.')}</section></div>`;
    const sum = rev.summary;
    const subMap = sum.SkorPerSubMateri || {};
    const isPass = sum.StatusLulus === 'Lulus';
    const durMin = Math.max(1, Math.round((sum.DurasiTerpakaiDetik || 0) / 60));
    const gap = Number(sum.SkorTotal) - Number(sum.PassingGrade);
    const q = STATE.reviewSearch.toLowerCase().trim();
    const items = (rev.reviewItems || []).filter(it => {
      if (STATE.reviewFilter === 'salah' && it.status === 'benar') return false;
      if (STATE.reviewFilter === 'ragu' && !it.isFlagged) return false;
      return !q || String(it.Pertanyaan).toLowerCase().includes(q) || String(it.SubMateri).toLowerCase().includes(q);
    });
    const fig = (ico, label, val) => `<div><span class="px-fig">${ico}${label}</span><strong>${esc(val)}</strong></div>`;
    const ans = (it, key, label, cls) => `<div class="px-ans ${cls}"><b>${esc(key || '–')}</b><span><small>${label}</small>${key ? esc(it['Opsi' + key] || '') : 'Tidak dijawab'}</span></div>`;

    return `<div class="page-body"><div class="ov-grid">
      <div class="page-head" style="margin:0"><div><h1>Hasil Tryout</h1><p>${esc(sum.JudulPaket)}, ${esc(fmtDate(sum.WaktuSelesai))}</p></div>
        <div class="page-head-actions"><button class="btn btn-secondary" data-action="nav" data-route="dashboard">${LUC.left}Beranda</button><button class="btn btn-secondary" data-action="export-review-csv">${LUC.download}Ekspor CSV</button><button class="btn btn-primary" data-action="print-review-pdf">${LUC.exam}Unduh Rapor PDF</button></div></div>

      <section class="ov-card px-result">
        <div class="px-score ${isPass ? '' : 'fail'}">
          <div class="px-score-n"><strong>${esc(sum.SkorTotal)}</strong><span>dari ${esc(sum.SkorMaksimal)}<br>passing grade ${esc(sum.PassingGrade)}</span></div>
          <div><h2>${isPass ? 'Anda lulus passing grade' : 'Belum lulus passing grade'}</h2><p>${esc(sum.PersentaseBenar)}% jawaban benar${isNaN(gap) ? '' : (gap >= 0 ? `, ${gap} poin di atas batas` : `, kurang ${-gap} poin dari batas`)}.</p></div>
        </div>
        <div class="px-figs">${fig(LUC.ok, 'Benar', sum.benarCount)}${fig(LUC.no, 'Salah', sum.salahCount)}${fig(LUC.help, 'Kosong', sum.kosongCount)}${fig(LUC.clock, 'Waktu', durMin + ' menit')}</div>
      </section>

      <section class="ov-card ov-pad">
        <div class="ov-head"><h2>Akurasi per sub-materi</h2><div class="ov-key"><span><i style="background:var(--crimson-vivid)"></i>Optimal, 75% ke atas</span><span><i style="background:#F59E0B"></i>Perlu evaluasi</span></div></div>
        <div class="px-subs">${Object.keys(subMap).map(k => {
          const s = subMap[k], pct = Number(s.persen || 0);
          return `<div><div class="ax-between"><span>${esc(k)}</span><span class="nowrap"><strong>${pct}%</strong> <span class="ov-note">${esc(s.benar)}/${esc(s.total)}</span></span></div><div class="ov-track"><i style="width:${Math.min(100, Math.max(0, pct))}%;background:${pct >= 75 ? 'var(--crimson-vivid)' : '#F59E0B'}"></i></div></div>`;
        }).join('')}</div>
      </section>

      <div class="ov-head"><h2 class="px-h2">Tinjauan soal dan pembahasan</h2>
        <div class="ax-tabs">${[['semua', 'Semua soal'], ['salah', 'Jawaban salah'], ['ragu', 'Ragu-ragu']].map(([v, l]) => `<button type="button" data-action="rev-filter" data-val="${v}" aria-pressed="${STATE.reviewFilter === v}">${l}</button>`).join('')}</div>
        <input class="input px-search" id="rev-search-input" value="${esc(STATE.reviewSearch)}" aria-label="Cari soal" placeholder="Cari isi soal atau materi"></div>

      ${items.length ? items.map(it => {
        const ok = it.status === 'benar';
        return `<section class="ov-card ov-pad px-rev">
          <div class="ov-head"><div class="ax-row" style="align-items:center"><h3>Soal ${esc(it.no)}</h3><span class="ov-note">${esc(it.SubMateri)}</span>${it.isFlagged ? `<span class="pill pill-warning">${LUC.flag}Ragu-ragu</span>` : ''}</div>
            ${ok ? `<span class="pill pill-success">${LUC.ok}Benar</span>` : (it.userAnswer ? `<span class="pill pill-danger">${LUC.no}Salah</span>` : `<span class="pill pill-neutral">${LUC.help}Kosong</span>`)}</div>
          <p class="px-q">${esc(it.Pertanyaan).replace(/\n/g, '<br>')}</p>
          <div class="px-anss">${ok ? ans(it, it.kunciJawaban, 'Jawaban Anda dan kunci', 'ok') : ans(it, it.userAnswer, 'Jawaban Anda', '') + ans(it, it.kunciJawaban, 'Kunci jawaban', 'ok')}</div>
          ${it.pembahasan ? `<div><h3>Pembahasan</h3><p class="px-q" style="margin-top:4px">${esc(it.pembahasan).replace(/\n/g, '<br>')}</p></div>` : ''}
        </section>`;
      }).join('') : `<section class="ov-card">${adminEmpty(LUC.inbox, 'Tidak ada soal pada filter ini', 'Ubah filter atau kata kunci pencarian.', '<button class="btn btn-secondary btn-sm" data-action="rev-filter" data-val="semua">Tampilkan Semua Soal</button>')}</section>`}
    </div></div>`;
  }

  // ========================================================================
  // 7. PENGUMUMAN & LEADERBOARD
  // ========================================================================
  function renderPengumumanLeaderboard() {
    const pakets = STATE.boot.paketList || [];
    if (!STATE.lbPaketId && pakets.length) STATE.lbPaketId = pakets[0].PaketID;
    const q = STATE.searchQuery.toLowerCase().trim();
    const anns = (STATE.boot.pengumuman || []).filter(a =>
      (STATE.annFilterCat === 'Semua' || a.Kategori === STATE.annFilterCat || a.Kategori === 'Semua')
      && (!q || String(a.Judul).toLowerCase().includes(q) || String(a.IsiRingkas).toLowerCase().includes(q)));
    return `<div class="page-body">
      ${adminHead('Pengumuman &amp; Papan Peringkat', 'Informasi resmi dan peringkat skor tryout.')}
      ${adminTabs('ann-tab', STATE.annTab, [['pengumuman', 'Pengumuman'], ['leaderboard', 'Papan peringkat']])}
      ${STATE.annTab === 'leaderboard' ? renderLeaderboardPanel(pakets) : `<section class="ov-card">
        <div class="ax-toolbar">${katTabs('ann-cat', STATE.annFilterCat)}</div>
        ${anns.length ? anns.map(a => `<div class="ov-row"><div><span class="pill pill-danger">${esc(a.Kategori)}</span> <span class="ov-note">${esc(a.TanggalTerbit)}</span><h2 style="margin-top:7px">${esc(a.Judul)}</h2><p class="ax-p">${esc(a.IsiRingkas)}</p></div></div>`).join('')
          : adminEmpty(LUC.megaphone, 'Belum ada pengumuman', 'Jadwal seleksi dan pembaruan soal akan tampil di sini.')}
      </section>`}
    </div>`;
  }

  function renderLeaderboardPanel(pakets) {
    const lb = STATE.lbData;
    return `<section class="ov-card">
      <div class="ax-toolbar px-sb">
        <select class="select px-lb" id="lb-paket-select" aria-label="Paket ujian">${pakets.map(p => `<option value="${esc(p.PaketID)}" ${STATE.lbPaketId === p.PaketID ? 'selected' : ''}>${esc(p.JudulPaket)}</option>`).join('')}</select>
        <button class="btn btn-secondary" data-action="load-lb">Muat Ulang</button>
      </div>
      ${!lb ? `<div class="ov-pad" aria-busy="true">${'<span class="sk" style="height:40px"></span>'.repeat(5)}</div>` : (lb.length
        ? adminTable(['Peringkat', 'Peserta', 'Target seleksi', 'Skor', 'Durasi', 'Hasil'], lb.map(row => [
          `<strong>#${esc(row.rank)}</strong>`, `<span><strong>${esc(row.Nama)}</strong>${row.isMe ? ' <span class="pill pill-danger">Anda</span>' : ''}</span>`, esc(row.TargetSeleksi),
          `<span class="nowrap"><strong>${esc(row.SkorTotal)}</strong> (${esc(row.PersentaseBenar)}%)</span>`, `${Math.max(1, Math.round((row.DurasiTerpakaiDetik || 0) / 60))} menit`, lulusPill(row.StatusLulus)]))
        : adminEmpty(LUC.award, 'Belum ada skor tercatat', 'Jadilah peserta pertama yang menyelesaikan paket ini.'))}
    </section>`;
  }

  // ========================================================================
  // 8. BIODATA & AKUN
  // ========================================================================
  function renderBiodata(focusSecurity = false) {
    const u = STATE.boot.user;
    const dis = u.darurat ? 'disabled' : '';
    const bio = `<form class="ov-card ov-pad" id="form-profile">
      <h2>Biodata</h2>
      <div class="ax-fields">
        <div class="field"><label for="bio-nama">Nama lengkap</label><input class="input" id="bio-nama" name="nama" required value="${esc(u.nama)}" ${dis}></div>
        <div class="field"><label for="bio-email">Email</label><input class="input" id="bio-email" value="${esc(u.email)}" disabled></div>
        <div class="field"><label for="bio-target">Target seleksi utama</label><select class="select" id="bio-target" name="targetSeleksi" ${dis}>${[['Calon Hakim', 'Calon Hakim'], ['CPNS Hukum', 'CPNS Hukum'], ['UPA', 'Ujian Profesi Advokat (UPA)']].map(([v, l]) => `<option value="${v}" ${u.targetSeleksi === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label for="bio-instansi">Instansi atau kampus</label><input class="input" id="bio-instansi" name="instansiAsal" value="${esc(u.instansiAsal || '')}" ${dis}></div>
      </div>
      <div><button class="btn btn-primary" type="submit" ${dis}>Simpan Perubahan</button></div>
    </form>`;
    const pass = `<form class="ov-card ov-pad" id="form-password">
      <h2>Ubah kata sandi</h2>
      <div class="ax-fields">
        <div class="field"><label for="pw-old">Kata sandi lama</label><input class="input" id="pw-old" type="password" name="oldPassword" autocomplete="current-password" required></div>
        <div class="field"><label for="pw-new">Kata sandi baru, minimal 6 karakter</label><input class="input" id="pw-new" type="password" name="newPassword" autocomplete="new-password" minlength="6" required></div>
      </div>
      <div><button class="btn btn-secondary" type="submit">Perbarui Kata Sandi</button></div>
    </form>`;
    return `<div class="page-body">
      ${focusSecurity ? adminHead('Akun', 'Keamanan akun dan data profil Anda.') : adminHead('Biodata', 'Data profil dan target seleksi Anda.')}
      <div class="ax-split">
        <section class="ov-card ov-pad ax-start"><div class="ov-who"><span class="avatar-circle px-ava">${esc(initials(u.nama))}</span><span><h2>${esc(u.nama)}</h2><small>${esc(u.email)}</small></span></div>
          <div class="ax-row"><span class="pill pill-danger">${esc(u.targetSeleksi || 'Peserta')}</span>${statusPill(u.statusAkun || 'Aktif')}</div></section>
        <div class="ov-grid">${focusSecurity ? pass + bio : bio + pass}</div>
      </div>
    </div>`;
  }

  // ========================================================================
  // 9. ADMIN PANEL (admin_bank_soal_lexgo.hukum + Verifikasi + Migrasi)
  // ========================================================================
  function renderAdminView() {
    switch (STATE.route) {
      case 'admin-overview': return renderAdminOverview();
      case 'admin-soal': return renderAdminSoal();
      case 'admin-verif': return renderAdminVerif();
      case 'admin-users': return renderAdminUsers();
      case 'admin-pengumuman': return renderAdminPengumuman();
      case 'admin-sistem': return renderAdminSistem();
      default: return renderAdminOverview();
    }
  }

  // Peserta baru per pekan (8 pekan terakhir) dari field tanggalDaftar milik listUsers.
  function pesertaPerPekan(users) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    const weeks = Array.from({ length: 8 }, (_, i) => {
      const from = new Date(start); from.setDate(from.getDate() - (7 - i) * 7);
      const to = new Date(from); to.setDate(to.getDate() + 7);
      return { from, to, n: 0 };
    });
    let valid = 0;
    users.forEach(u => {
      if (u.role === 'Admin' || !u.tanggalDaftar) return;
      const d = new Date(u.tanggalDaftar);
      if (isNaN(d)) return;
      valid++;
      const w = weeks.find(x => d >= x.from && d < x.to);
      if (w) w.n++;
    });
    return valid ? weeks : null;
  }

  function renderChartPeserta() {
    const users = STATE.admin.usersList;
    if (!users) return '<span class="sk" style="height:216px"></span>';
    const weeks = pesertaPerPekan(users);
    if (!weeks) return `<div class="ov-empty">${LUC.inbox}<p style="margin:0">Belum ada tanggal pendaftaran yang dapat ditampilkan.</p></div>`;
    const max = Math.max(1, ...weeks.map(w => w.n));
    const lbl = d => d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
    return `<div>
      <div class="ov-bars" role="img" aria-label="Peserta baru per pekan: ${weeks.map(w => lbl(w.from) + ' ' + w.n).join(', ')}">
        ${weeks.map(w => `<div title="Pekan ${lbl(w.from)}: ${w.n} peserta">${w.n}<i style="height:${w.n / max * 82}%"></i></div>`).join('')}
      </div>
      <div class="ov-axis" aria-hidden="true">${weeks.map(w => `<span>${lbl(w.from)}</span>`).join('')}</div>
    </div>`;
  }

  function renderStatusBayar() {
    const list = STATE.admin.aksesList;
    if (!list) return '<span class="sk" style="height:52px"></span>';
    if (!list.length) return '<p class="ov-note" style="margin:0">Belum ada pengajuan pembayaran.</p>';
    const st = [['Menunggu', '#F59E0B'], ['Disetujui', '#16A34A'], ['Ditolak', '#B91C1C']]
      .map(([l, c]) => ({ l, c, n: list.filter(a => a.StatusVerifikasi === l).length }));
    return `
      <div class="ov-split" aria-hidden="true">${st.filter(s => s.n).map(s => `<i style="flex:${s.n};background:${s.c}" title="${s.l}: ${s.n}"></i>`).join('')}</div>
      <div class="ov-key">${st.map(s => `<span><i style="background:${s.c}"></i>${s.l} ${s.n}</span>`).join('')}</div>`;
  }

  function renderAdminOverview() {
    const ov = STATE.admin.overview;
    if (!ov) {
      const box = h => `<div class="ov-card ov-pad"><span class="sk" style="height:${h}px"></span></div>`;
      return `<div class="page-body" aria-busy="true"><div class="ov-grid"><span class="sk" style="height:48px;max-width:320px"></span><div class="ov-kpi">${box(84).repeat(4)}</div><div class="ov-21">${box(240)}${box(240)}</div></div></div>`;
    }
    const kpi = ov.kpi || {};
    const num = n => Number(n || 0).toLocaleString('id-ID');
    const pending = ov.pendingAkses || [];
    const hasil = ov.recentHasil || [];
    const nLulus = hasil.filter(h => h.StatusLulus === 'Lulus').length;
    const pct = hasil.length ? Math.round(nLulus / hasil.length * 100) : 0;
    const who = (n, s) => `<span class="ov-who"><span class="avatar-circle">${esc(initials(n))}</span><span><strong>${esc(n)}</strong><small>${esc(s)}</small></span></span>`;
    const stat = (ico, label, val, note, route, hot) => {
      const inner = `<span class="ov-stat-top">${label}<span class="ov-stat-ico">${ico}</span></span><strong>${num(val)}</strong><span class="ov-note">${note}</span>`;
      return route
        ? `<button class="ov-card ov-stat ${hot ? 'hot' : ''}" data-action="nav" data-route="${route}">${inner}</button>`
        : `<div class="ov-card ov-stat">${inner}</div>`;
    };
    return `
      <div class="page-body">
        <div class="page-head">
          <div>
            <h1>Dashboard Admin</h1>
            <p>${kpi.pendingVerif ? `Ada ${num(kpi.pendingVerif)} pembayaran yang menunggu diperiksa.` : 'Semua pembayaran sudah diperiksa.'}</p>
          </div>
          <div class="page-head-actions">
            <button class="btn btn-secondary" data-action="reload-admin-ov">Muat Ulang</button>
            <button class="btn btn-primary" data-action="nav" data-route="admin-soal">Kelola Bank Soal</button>
          </div>
        </div>

        <div class="ov-grid">
          <div class="ov-kpi">
            ${stat(LUC.users, 'Total Peserta', kpi.totalPeserta, 'Lihat direktori', 'admin-users')}
            ${stat(LUC.history, 'Total Sesi Tryout', kpi.totalSesi, 'Seluruh peserta', '')}
            ${stat(LUC.exam, 'Total Butir Soal', kpi.totalSoal, 'Buka bank soal', 'admin-soal')}
            ${stat(LUC.clock, 'Menunggu Verifikasi', kpi.pendingVerif, 'Buka antrean', 'admin-verif', !!kpi.pendingVerif)}
          </div>

          <div class="ov-21">
            <section class="ov-card ov-pad">
              <div class="ov-head"><h2>Peserta baru per pekan</h2><span class="ov-note">Delapan pekan terakhir</span></div>
              ${renderChartPeserta()}
            </section>
            <section class="ov-card ov-pad">
              ${hasil.length ? `
                <h2>Kelulusan ${hasil.length} hasil terbaru</h2>
                <div><div class="ov-big">${pct}%</div><span class="ov-note">${nLulus} lulus, ${hasil.length - nLulus} belum lulus</span></div>
                <div class="ov-track"><i style="width:${pct}%"></i></div>
              ` : '<h2>Kelulusan</h2><p class="ov-note" style="margin:0">Belum ada sesi tryout yang diselesaikan.</p>'}
              <div class="ov-sub"><h2>Status pembayaran</h2>${renderStatusBayar()}</div>
            </section>
          </div>

          <div class="ov-2">
            <section class="ov-card">
              <div class="ov-list-head"><h2>Verifikasi Pembayaran Terbaru</h2><button class="btn btn-ghost btn-sm" data-action="nav" data-route="admin-verif">Buka Antrean</button></div>
              ${pending.length ? pending.map(a => `
                <button class="ov-row" data-action="nav" data-route="admin-verif">${who(a.NamaUser, a.JudulPaket)}<span class="ov-end">${fmtRupiah(a.Nominal)}</span></button>
              `).join('') : `<div class="ov-empty">${LUC.ok}<p style="margin:0">Tidak ada pengajuan pembayaran tertunda.</p></div>`}
            </section>
            <section class="ov-card">
              <div class="ov-list-head"><h2>Hasil Tryout Peserta Terbaru</h2></div>
              ${hasil.length ? hasil.map(h => `
                <div class="ov-row">${who(h.NamaUser, h.JudulPaket)}<span class="ov-end">${esc(h.SkorTotal)}<span class="pill ${h.StatusLulus === 'Lulus' ? 'pill-success' : 'pill-danger'}">${esc(h.StatusLulus)}</span></span></div>
              `).join('') : `<div class="ov-empty">${LUC.inbox}<p style="margin:0">Belum ada sesi tryout yang diselesaikan.</p></div>`}
            </section>
          </div>
        </div>
      </div>
    `;
  }

  // --- Komponen bersama halaman admin ---
  function adminHead(title, sub, actions = '') {
    return `<div class="page-head"><div><h1>${title}</h1><p>${sub}</p></div>${actions ? `<div class="page-head-actions">${actions}</div>` : ''}</div>`;
  }
  function adminTabs(action, current, tabs) {
    return `<div class="ax-tabs">${tabs.map(([id, label]) => `<button type="button" data-action="${action}" data-tab="${id}" aria-pressed="${current === id}">${label}</button>`).join('')}</div>`;
  }
  // cells berisi HTML yang sudah di-escape. Judul kolom dipakai sebagai label di HP.
  function adminTable(heads, rows) {
    return `<table class="ax-table"><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(cells => `<tr>${cells.map((c, i) => `<td data-l="${heads[i]}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }
  function adminPager(action, page, total, count, perPage, unit) {
    const from = (page - 1) * perPage + 1;
    return `<div class="ax-pager"><span>${from}–${Math.min(page * perPage, count)} dari ${count} ${unit}</span><div>
      <button class="btn btn-secondary btn-sm" data-action="${action}" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Sebelumnya</button>
      <span>${page} / ${total}</span>
      <button class="btn btn-secondary btn-sm" data-action="${action}" data-page="${page + 1}" ${page >= total ? 'disabled' : ''}>Selanjutnya</button></div></div>`;
  }
  function adminEmpty(ico, title, text, extra = '') {
    return `<div class="ov-empty">${ico}<h3>${title}</h3><p>${text}</p>${extra}</div>`;
  }
  function adminSkeleton(title, sub) {
    return `<div class="page-body" aria-busy="true">${adminHead(title, sub)}<div class="ov-card ov-pad">${'<span class="sk" style="height:44px"></span>'.repeat(6)}</div></div>`;
  }
  function personCell(name, sub) {
    return `<span class="ov-who"><span class="avatar-circle">${esc(initials(name))}</span><span><strong>${esc(name)}</strong><small>${esc(sub || '-')}</small></span></span>`;
  }
  function statusPill(s) {
    const cls = { Menunggu: 'pill-warning', Disetujui: 'pill-success', Ditolak: 'pill-danger', Aktif: 'pill-success', Nonaktif: 'pill-neutral' }[s] || 'pill-neutral';
    return `<span class="pill ${cls}">${esc(s)}</span>`;
  }

  function renderAdminSoal() {
    const A = STATE.admin;
    const pakets = STATE.boot.paketList || [];
    const allSoal = A.soalList;
    const q = (A.soalSearch || STATE.searchQuery || '').toLowerCase().trim();
    const subList = allSoal ? [...new Set(allSoal.map(s => s.SubMateri).filter(Boolean))] : [];
    const filtered = (allSoal || []).filter(s => {
      if (A.soalFilterPaket && s.PaketID !== A.soalFilterPaket) return false;
      if (A.soalFilterSub && s.SubMateri !== A.soalFilterSub) return false;
      if (A.soalFilterDiff && s.TingkatKesulitan !== A.soalFilterDiff) return false;
      if (q && !String(s.Pertanyaan).toLowerCase().includes(q) && !String(s.SoalID).toLowerCase().includes(q)) return false;
      return true;
    });
    const perPage = 15;
    const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
    if (A.soalPage > totalPages) A.soalPage = totalPages;
    const rows = filtered.slice((A.soalPage - 1) * perPage, A.soalPage * perPage);
    const pName = {};
    pakets.forEach(p => { pName[p.PaketID] = p.JudulPaket; });
    const opts = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
    const cut = s => { const x = String(s || ''); return esc(x.length > 110 ? x.slice(0, 110) + '…' : x); };

    const paketView = pakets.length ? `<div class="ax-cards">${pakets.map(p => `
      <article class="ov-card ax-paket">
        <div class="ax-cover ax-cat-${p.KategoriSeleksi === 'CPNS Hukum' ? 'cpns' : (p.KategoriSeleksi === 'UPA' ? 'upa' : 'hakim')}">${esc(p.KategoriSeleksi)}</div>
        <div class="ax-paket-in">
          <div><h2>${esc(p.JudulPaket)}</h2><p class="ov-note">${esc(p.JumlahSoal)} soal, ${esc(p.DurasiMenit)} menit, passing grade ${esc(p.PassingGrade)}</p></div>
          ${p.StatusAktif ? `<div>${statusPill(p.StatusAktif)}</div>` : ''}
          <div class="ax-between"><strong>${fmtRupiah(p.Harga)}</strong><button class="btn btn-secondary btn-sm" data-action="edit-paket" data-paket="${esc(p.PaketID)}">${LUC.edit}Edit</button></div>
        </div>
      </article>`).join('')}</div>`
      : `<section class="ov-card">${adminEmpty(LUC.inbox, 'Belum ada paket', 'Buat paket pertama, lalu tambahkan soal ke dalamnya.')}</section>`;

    const soalView = `<section class="ov-card">
      <div class="ax-toolbar">
        <input class="input ax-grow" id="admin-soal-search" value="${esc(A.soalSearch)}" aria-label="Cari soal" placeholder="Cari ID soal atau isi pertanyaan">
        <select class="select" id="admin-filter-paket" aria-label="Paket"><option value="">Semua paket</option>${opts(pakets.map(p => [p.PaketID, p.JudulPaket]), A.soalFilterPaket)}</select>
        <select class="select" id="admin-filter-sub" aria-label="Sub-materi"><option value="">Semua sub-materi</option>${opts(subList.map(s => [s, s]), A.soalFilterSub)}</select>
        <select class="select" id="admin-filter-diff" aria-label="Kesulitan"><option value="">Semua kesulitan</option>${opts(['Mudah', 'Sedang', 'Sulit'].map(s => [s, s]), A.soalFilterDiff)}</select>
        <button class="btn btn-secondary" data-action="export-soal-csv">${LUC.download}Ekspor CSV</button>
      </div>
      ${!allSoal ? `<div class="ov-pad" aria-busy="true">${'<span class="sk" style="height:44px"></span>'.repeat(6)}</div>` : (rows.length ? `
        ${adminTable(['ID', 'Pertanyaan', 'Paket', 'Sub-materi', 'Kunci', 'Kesulitan', ''], rows.map(s => [
          `<strong class="ax-id">${esc(s.SoalID)}</strong>`,
          `<span class="ax-q">${cut(s.Pertanyaan)}</span>`,
          esc(pName[s.PaketID] || s.PaketID),
          esc(s.SubMateri),
          `<strong>${esc(s.KunciJawaban)}</strong>`,
          `<span class="pill ${s.TingkatKesulitan === 'Mudah' ? 'pill-success' : (s.TingkatKesulitan === 'Sulit' ? 'pill-danger' : 'pill-warning')}">${esc(s.TingkatKesulitan)}</span>`,
          `<span class="ax-acts"><button class="btn btn-secondary btn-sm" data-action="edit-soal" data-soal="${esc(s.SoalID)}">Edit</button><button class="btn btn-secondary btn-sm ax-danger" data-action="delete-soal" data-soal="${esc(s.SoalID)}" data-paket="${esc(s.PaketID)}">Hapus</button></span>`
        ]))}
        ${adminPager('soal-page', A.soalPage, totalPages, filtered.length, perPage, 'soal')}`
        : adminEmpty(LUC.inbox, 'Soal tidak ditemukan', 'Ubah kata kunci atau filter, atau tambahkan soal baru.', '<button class="btn btn-primary btn-sm" data-action="open-soal-modal">Tambah Soal</button>'))}
    </section>`;

    return `<div class="page-body">
      ${adminHead('Paket &amp; Bank Soal', 'Kelola paket tryout, butir soal, tingkat kesulitan, dan kunci jawaban.', `
        <button class="btn btn-secondary" data-action="open-bulk-modal">${LUC.upload}Impor Massal</button>
        <button class="btn btn-secondary" data-action="open-paket-modal">${LUC.plus}Tambah Paket</button>
        <button class="btn btn-primary" data-action="open-soal-modal">${LUC.plus}Tambah Soal</button>`)}
      ${adminTabs('soal-tab', A.soalTab, [['soal', `Bank soal${allSoal ? ' ' + allSoal.length : ''}`], ['paket', `Paket ${pakets.length}`]])}
      ${A.soalTab === 'paket' ? paketView : soalView}
    </div>`;
  }

  function renderAdminVerif() {
    const A = STATE.admin;
    const list = A.aksesList;
    const title = 'Verifikasi Bayar', sub = 'Cocokkan nominal dan tanggal pada bukti transfer, lalu aktifkan akses paket.';
    if (!list) return adminSkeleton(title, sub);
    const count = s => list.filter(a => a.StatusVerifikasi === s).length;
    const shown = A.verifTab === 'Semua' ? list : list.filter(a => a.StatusVerifikasi === A.verifTab);
    const sel = shown.find(a => a.AksesID === A.selectedAksesId) || shown[0];
    const proof = a => {
      if (!a.BuktiURL) return `<div class="ov-empty">${LUC.image}<p>Tidak ada pratinjau gambar.</p></div>`;
      const link = /^https?:\/\//i.test(a.BuktiURL) ? `<a class="btn btn-secondary btn-sm" href="${esc(a.BuktiURL)}" target="_blank" rel="noopener">Buka berkas di tab baru</a>` : '';
      return `<img src="${esc(a.BuktiURL)}" alt="Bukti pembayaran ${esc(a.NamaUser)}" onerror="this.remove()">${link}`;
    };

    return `<div class="page-body">
      ${adminHead(title, sub)}
      ${adminTabs('verif-tab', A.verifTab, [...['Menunggu', 'Disetujui', 'Ditolak'].map(s => [s, `${s} ${count(s)}`]), ['Semua', `Semua ${list.length}`]])}
      ${!sel ? `<section class="ov-card">${A.verifTab === 'Menunggu'
        ? adminEmpty(LUC.ok, 'Antrean sudah kosong', 'Bukti transfer baru akan muncul di sini.')
        : adminEmpty(LUC.inbox, 'Tidak ada pengajuan', 'Belum ada pengajuan dengan status ini.')}</section>` : `
      <div class="ax-split">
        <section class="ov-card ax-queue">${shown.map(a => `
          <button class="ov-row" data-action="select-akses" data-id="${esc(a.AksesID)}" ${a === sel ? 'aria-current="true"' : ''}>${personCell(a.NamaUser, a.JudulPaket)}<span class="ov-end">${A.verifTab === 'Semua' ? statusPill(a.StatusVerifikasi) : fmtRupiah(a.Nominal)}</span></button>`).join('')}</section>
        <section class="ov-card ov-pad" id="verif-detail">
          <div class="ax-between">${personCell(sel.NamaUser, sel.EmailUser)}${statusPill(sel.StatusVerifikasi)}</div>
          <div class="ov-2">
            <div class="ax-proof">${proof(sel)}</div>
            <dl class="ax-dl">
              <dt>Paket</dt><dd>${esc(sel.JudulPaket)}</dd>
              <dt>Nominal</dt><dd class="ax-nominal">${fmtRupiah(sel.Nominal)}</dd>
              <dt>Tanggal pengajuan</dt><dd>${esc(fmtDate(sel.TanggalPengajuan))}</dd>
              <dt>ID pengajuan</dt><dd>${esc(sel.AksesID)}</dd>
            </dl>
          </div>
          <div class="field" style="margin:0"><label for="verif-catatan-input">Catatan verifikasi</label>
            <input class="input" id="verif-catatan-input" value="${esc(sel.CatatanAdmin || '')}" placeholder="Alasan penolakan atau keterangan lain"></div>
          <div class="ax-row">
            <button class="btn btn-primary" data-action="verify-akses" data-id="${esc(sel.AksesID)}" data-status="Disetujui">${LUC.check}Setujui dan Aktifkan Paket</button>
            <button class="btn btn-secondary ax-danger" data-action="verify-akses" data-id="${esc(sel.AksesID)}" data-status="Ditolak">${LUC.x}Tolak</button>
          </div>
        </section>
      </div>`}
    </div>`;
  }

  function renderAdminUsers() {
    const A = STATE.admin;
    const users = A.usersList;
    if (!users) return adminSkeleton('Direktori Peserta', 'Kelola akun dan status akses peserta.');
    const q = (A.userSearch || STATE.searchQuery || '').toLowerCase().trim();
    const filtered = users.filter(u => (A.userFilter === 'Semua' || (A.userFilter === 'Aktif') === (u.statusAkun === 'Aktif'))
      && (!q || [u.nama, u.email, u.targetSeleksi].some(v => String(v).toLowerCase().includes(q))));
    const perPage = 15;
    const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
    if (A.userPage > totalPages) A.userPage = totalPages;
    const rows = filtered.slice((A.userPage - 1) * perPage, A.userPage * perPage);

    return `<div class="page-body">
      ${adminHead('Direktori Peserta', 'Kelola akun dan status akses peserta.', `<button class="btn btn-secondary" data-action="export-users-csv">${LUC.download}Ekspor CSV</button>`)}
      <section class="ov-card">
        <div class="ax-toolbar">
          <input class="input ax-grow" id="admin-user-search" value="${esc(A.userSearch)}" aria-label="Cari peserta" placeholder="Cari nama, email, atau target seleksi">
          ${adminTabs('user-filter', A.userFilter, [['Semua', `Semua ${users.length}`], ['Aktif', 'Aktif'], ['Nonaktif', 'Nonaktif']])}
        </div>
        ${rows.length ? `
          ${adminTable(['Peserta', 'Email', 'Target seleksi', 'Role', 'Status', ''], rows.map(u => {
            const aktif = u.statusAkun === 'Aktif';
            return [personCell(u.nama, u.instansiAsal), `<span class="ax-wrap">${esc(u.email)}</span>`, esc(u.targetSeleksi), esc(u.role), statusPill(u.statusAkun),
              u.role !== 'Admin'
                ? `<button class="btn btn-secondary btn-sm ${aktif ? 'ax-danger' : ''}" data-action="toggle-user-status" data-id="${esc(u.userId)}" data-nama="${esc(u.nama)}" data-next="${aktif ? 'Nonaktif' : 'Aktif'}">${aktif ? 'Nonaktifkan' : 'Aktifkan'}</button>`
                : '<span class="ov-note">Admin utama</span>'];
          }))}
          ${adminPager('user-page', A.userPage, totalPages, filtered.length, perPage, 'akun')}`
          : adminEmpty(LUC.inbox, 'Peserta tidak ditemukan', 'Ubah kata kunci atau filter status.')}
      </section>
    </div>`;
  }

  function renderAdminPengumuman() {
    const anns = STATE.boot.pengumuman || [];
    return `<div class="page-body">
      ${adminHead('Pengumuman', 'Informasi yang diterbitkan tampil di portal peserta.')}
      <div class="ov-21">
        <section class="ov-card ax-start">
          <div class="ov-list-head"><h2>Sudah terbit</h2></div>
          ${anns.length ? anns.map(a => `
            <div class="ov-row"><div><span class="pill pill-danger">${esc(a.Kategori)}</span> <span class="ov-note">${esc(a.TanggalTerbit)}</span>
              <h3 class="ax-h3">${esc(a.Judul)}</h3><p class="ax-p">${esc(a.IsiRingkas)}</p></div>
              <button class="btn btn-secondary btn-sm ax-danger" data-action="delete-ann" data-id="${esc(a.PengumumanID)}">Hapus</button></div>`).join('')
            : adminEmpty(LUC.megaphone, 'Belum ada pengumuman', 'Pengumuman yang Anda terbitkan akan muncul di sini.')}
        </section>
        <form class="ov-card ov-pad ax-start" id="form-save-ann">
          <h2>Buat pengumuman</h2>
          <div class="field"><label for="ann-judul">Judul</label><input class="input" id="ann-judul" name="Judul" required></div>
          <div class="field"><label for="ann-kat">Kategori</label><select class="select" id="ann-kat" name="Kategori">${['Semua', 'Calon Hakim', 'CPNS Hukum', 'UPA'].map(k => `<option value="${k}">${k}</option>`).join('')}</select></div>
          <div class="field"><label for="ann-isi">Isi ringkas</label><textarea class="textarea" id="ann-isi" name="IsiRingkas" rows="5" required></textarea></div>
          <div><button class="btn btn-primary" type="submit">Terbitkan Pengumuman</button></div>
        </form>
      </div>
    </div>`;
  }

  function renderAdminSistem() {
    const cfg = STATE.admin.configData || { rahasia: {}, settings: STATE.boot.settings || {} };
    const s = cfg.settings || {};
    const rah = cfg.rahasia || {};
    const mig = STATE.admin.migrasiRes;
    const notif = s.EMAIL_NOTIF_AKTIF !== 'TIDAK';
    const fld = (name, label) => `<div class="field"><label for="set-${name}">${label}</label><input class="input" id="set-${name}" name="${name}" value="${esc(s[name] || '')}"></div>`;

    return `<div class="page-body">
      ${adminHead('Pengaturan &amp; Migrasi', 'Rekening tujuan, rahasia server, dan pemindahan data spreadsheet.')}
      <div class="ov-grid">
        <div class="ov-2">
          <form class="ov-card ov-pad" id="form-admin-settings">
            <h2>Aplikasi dan pembayaran</h2>
            <div class="ax-fields">${fld('NAMA_BANK_REKENING', 'Nama bank tujuan')}${fld('NOMOR_REKENING', 'Nomor rekening')}${fld('ATAS_NAMA_REKENING', 'Atas nama')}${fld('KONTAK_ADMIN_WA', 'WhatsApp admin')}</div>
            <div class="ax-between"><span>Notifikasi email otomatis</span><span><button type="button" class="ax-switch" role="switch" aria-checked="${notif}" aria-label="Notifikasi email otomatis" data-action="toggle-notif"></button><input type="hidden" name="EMAIL_NOTIF_AKTIF" value="${notif ? 'YA' : 'TIDAK'}"></span></div>
            <div><button class="btn btn-primary" type="submit">Simpan Pengaturan</button></div>
          </form>
          <form class="ov-card ov-pad" id="form-admin-rahasia" autocomplete="off">
            <div><h2>Rahasia Script Properties</h2><p class="ax-p">Nilai hanya tampil tersamar. Biarkan kosong jika tidak ingin mengubah, atau ketik <code>__HAPUS__</code> untuk menghapus.</p></div>
            ${['FONNTE_TOKEN', 'GOOGLE_CLIENT_ID', 'WEBHOOK_SECRET'].map(k => {
              const info = rah[k] || {};
              return `<div class="field"><div class="ax-between"><label for="rah-${k}">${k}</label>${info.ada ? `<span class="pill pill-success">${esc(info.samar)}</span>` : '<span class="pill pill-neutral">Belum diisi</span>'}</div><input class="input" id="rah-${k}" type="password" name="${k}" autocomplete="new-password" placeholder="Isi nilai baru"></div>`;
            }).join('')}
            <div><button class="btn btn-secondary" type="submit">Simpan Rahasia</button></div>
          </form>
        </div>
        <section class="ov-card">
          <div class="ov-pad">
            <div><h2>Migrasi dan delta-sync</h2><p class="ax-p">Pindai dulu untuk melihat perubahan. Spreadsheet sumber tidak diubah.</p></div>
            <div class="ax-row">
              <input class="input ax-grow" id="migrasi-source-id" aria-label="Spreadsheet lama" placeholder="ID atau URL Google Spreadsheet lama">
              <button class="btn btn-secondary" data-action="run-migrasi" data-mode="scan">${LUC.find}Pindai</button>
              <button class="btn btn-primary" data-action="run-migrasi" data-mode="execute">${LUC.db}Jalankan Migrasi</button>
            </div>
          </div>
          ${mig ? adminTable(['Sheet', 'Total sumber', 'Ditambah', 'Diperbarui', 'Dilewati'], Object.keys(mig.summary || {}).map(sh => {
            const r = mig.summary[sh];
            return [`<strong>${esc(sh)}</strong>`, esc(r.sourceTotal ?? '-'), esc(r.inserted || 0), esc(r.updated || 0), esc(r.skipped || 0)];
          })) : ''}
        </section>
      </div>
    </div>`;
  }

  // ========================================================================
  // MODALS & ACTIONS
  // ========================================================================
  function openPaymentModal(paketId) {
    const p = (STATE.boot.paketList || []).find(x => x.PaketID === paketId);
    const s = STATE.boot.settings || {};
    if (!p) return;
    openModal(`
      <div class="modal-head">
        <h3>Buka Akses Paket Tryout</h3>
        <button class="btn btn-ghost btn-sm" data-action="close-modal" aria-label="Tutup">${LUC.x}</button>
      </div>
      <div style="background:var(--bg-canvas);padding:14px;border-radius:10px;border:1px solid var(--border);margin-bottom:16px;">
        <strong style="display:block;font-size:15px;">${esc(p.JudulPaket)}</strong>
        <div style="font-size:13px;color:var(--text-secondary);margin:4px 0 8px;">Biaya Akses: <strong style="color:var(--crimson-vivid);">${fmtRupiah(p.Harga)}</strong></div>
        <div style="font-size:12.5px;border-top:1px solid var(--border);padding-top:8px;">
          Transfer ke: <b>${esc(s.NAMA_BANK_REKENING || 'Bank Mandiri')}</b> — <code>${esc(s.NOMOR_REKENING || '-')}</code><br>
          a.n. <b>${esc(s.ATAS_NAMA_REKENING || 'LexGo.hukum')}</b>
        </div>
      </div>
      <form id="form-payment-upload" data-paket="${esc(p.PaketID)}">
        <div class="field">
          <label>Unggah Bukti Pembayaran (JPG/PNG/PDF, maks 2 MB)</label>
          <input type="file" id="payment-file-input" accept="image/*,.pdf" required class="input" style="padding:7px;">
        </div>
        <div class="modal-foot">
          <button class="btn btn-secondary" type="button" data-action="close-modal">Batal</button>
          <button class="btn btn-primary" type="submit" id="btn-submit-payment">Kirim Bukti Verifikasi</button>
        </div>
      </form>
    `);
  }

  function openPaketModal(paketId = '') {
    const existing = (STATE.boot.paketList || []).find(p => p.PaketID === paketId) || {};
    openModal(`
      <div class="modal-head">
        <h3>${paketId ? 'Edit Paket Ujian' : 'Tambah Paket Ujian Baru'}</h3>
        <button class="btn btn-ghost btn-sm" data-action="close-modal" aria-label="Tutup">${LUC.x}</button>
      </div>
      <form id="form-save-paket">
        <input type="hidden" name="PaketID" value="${esc(existing.PaketID || '')}">
        <div class="field"><label>Judul Paket</label><input class="input" name="JudulPaket" required value="${esc(existing.JudulPaket || '')}"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
          <div class="field">
            <label>Kategori Seleksi</label>
            <select class="select" name="KategoriSeleksi">
              <option value="Calon Hakim" ${existing.KategoriSeleksi === 'Calon Hakim' ? 'selected' : ''}>Calon Hakim</option>
              <option value="CPNS Hukum" ${existing.KategoriSeleksi === 'CPNS Hukum' ? 'selected' : ''}>CPNS Hukum</option>
              <option value="UPA" ${existing.KategoriSeleksi === 'UPA' ? 'selected' : ''}>UPA</option>
            </select>
          </div>
          <div class="field"><label>Durasi (Menit)</label><input class="input" type="number" name="DurasiMenit" value="${esc(existing.DurasiMenit || 90)}"></div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;">
          <div class="field"><label>Passing Grade</label><input class="input" type="number" name="PassingGrade" value="${esc(existing.PassingGrade || 350)}"></div>
          <div class="field"><label>Harga (0 = Gratis)</label><input class="input" type="number" name="Harga" value="${esc(existing.Harga || 0)}"></div>
          <div class="field">
            <label>Status</label>
            <select class="select" name="StatusAktif">
              <option value="Aktif" ${existing.StatusAktif !== 'Nonaktif' ? 'selected' : ''}>Aktif</option>
              <option value="Nonaktif" ${existing.StatusAktif === 'Nonaktif' ? 'selected' : ''}>Nonaktif</option>
            </select>
          </div>
        </div>
        <div class="field"><label>Deskripsi Ringkas</label><textarea class="textarea" name="Deskripsi">${esc(existing.Deskripsi || '')}</textarea></div>
        <div class="modal-foot">
          <button class="btn btn-secondary" type="button" data-action="close-modal">Batal</button>
          <button class="btn btn-primary" type="submit">Simpan Paket</button>
        </div>
      </form>
    `);
  }

  function openSoalModal(soalId = '') {
    const pakets = STATE.boot.paketList || [];
    const s = (STATE.admin.soalList || []).find(x => x.SoalID === soalId) || {};
    openModal(`
      <div class="modal-head">
        <h3>${soalId ? 'Edit Butir Soal CAT' : 'Tambah Soal CAT Baru'}</h3>
        <button class="btn btn-ghost btn-sm" data-action="close-modal" aria-label="Tutup">${LUC.x}</button>
      </div>
      <form id="form-save-soal">
        <input type="hidden" name="SoalID" value="${esc(s.SoalID || '')}">
        <div style="display:grid;grid-template-columns:1.5fr 1fr 1fr;gap:10px;">
          <div class="field">
            <label>Paket Ujian</label>
            <select class="select" name="PaketID" required>
              ${pakets.map(p => `<option value="${esc(p.PaketID)}" ${(s.PaketID || STATE.admin.soalFilterPaket) === p.PaketID ? 'selected' : ''}>${esc(p.JudulPaket)}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label>Sub-Materi Hukum</label><input class="input" name="SubMateri" required value="${esc(s.SubMateri || '')}" placeholder="Hukum Acara Perdata"></div>
          <div class="field">
            <label>Kesulitan</label>
            <select class="select" name="TingkatKesulitan">
              <option value="Mudah" ${s.TingkatKesulitan === 'Mudah' ? 'selected' : ''}>Mudah</option>
              <option value="Sedang" ${(!s.TingkatKesulitan || s.TingkatKesulitan === 'Sedang') ? 'selected' : ''}>Sedang</option>
              <option value="Sulit" ${s.TingkatKesulitan === 'Sulit' ? 'selected' : ''}>Sulit</option>
            </select>
          </div>
        </div>
        <div class="field"><label>Teks Pertanyaan / Kasus Hukum</label><textarea class="textarea" name="Pertanyaan" required>${esc(s.Pertanyaan || '')}</textarea></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="field"><label>Opsi A</label><input class="input" name="OpsiA" required value="${esc(s.OpsiA || '')}"></div>
          <div class="field"><label>Opsi B</label><input class="input" name="OpsiB" required value="${esc(s.OpsiB || '')}"></div>
          <div class="field"><label>Opsi C</label><input class="input" name="OpsiC" required value="${esc(s.OpsiC || '')}"></div>
          <div class="field"><label>Opsi D</label><input class="input" name="OpsiD" required value="${esc(s.OpsiD || '')}"></div>
          <div class="field"><label>Opsi E</label><input class="input" name="OpsiE" value="${esc(s.OpsiE || '')}"></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <div class="field">
              <label>Kunci Benar</label>
              <select class="select" name="KunciJawaban">
                ${['A', 'B', 'C', 'D', 'E'].map(k => `<option value="${k}" ${s.KunciJawaban === k ? 'selected' : ''}>${k}</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Bobot Nilai</label><input class="input" type="number" name="BobotNilai" value="${esc(s.BobotNilai || 10)}"></div>
          </div>
        </div>
        <div class="field"><label>Pembahasan Praktisi</label><textarea class="textarea" name="Pembahasan">${esc(s.Pembahasan || '')}</textarea></div>
        <div class="modal-foot">
          <button class="btn btn-secondary" type="button" data-action="close-modal">Batal</button>
          <button class="btn btn-primary" type="submit">Simpan Soal</button>
        </div>
      </form>
    `, true);
  }

  function openBulkImportModal() {
    const pakets = STATE.boot.paketList || [];
    openModal(`
      <div class="modal-head">
        <h3>Impor Soal Massal (Format Pipe <code>|</code>)</h3>
        <button class="btn btn-ghost btn-sm" data-action="close-modal" aria-label="Tutup">${LUC.x}</button>
      </div>
      <form id="form-bulk-soal">
        <div class="field">
          <label>Paket Tujuan</label>
          <select class="select" name="PaketID" required>
            ${pakets.map(p => `<option value="${esc(p.PaketID)}">${esc(p.JudulPaket)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>Tempel Baris Soal (1 soal per baris)</label>
          <small class="field-hint">Format: <code>SubMateri | Pertanyaan | OpsiA | OpsiB | OpsiC | OpsiD | OpsiE | Kunci(A-E) | Bobot | Kesulitan | Pembahasan</code></small>
          <textarea class="textarea" name="rawText" style="min-height:180px;font-family:var(--font-mono);font-size:12px;" required placeholder="Hukum Acara Perdata | Apa yang dimaksud putusan verstek? | Putusan sela | Putusan tanpa hadirnya tergugat | Putusan gugur | Banding | Kasasi | B | 10 | Mudah | Pasal 125 HIR mengatur putusan verstek."></textarea>
        </div>
        <div class="modal-foot">
          <button class="btn btn-secondary" type="button" data-action="close-modal">Batal</button>
          <button class="btn btn-primary" type="submit">Impor Sekarang</button>
        </div>
      </form>
    `, true);
  }

  // ========================================================================
  // EKSPOR CSV / EXCEL & CETAK RAPOR PDF
  // ========================================================================
  function downloadCSV(filename, headers, rows) {
    const csvEscape = v => '"' + String(v === undefined || v === null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [headers.map(csvEscape).join(',')].concat(rows.map(r => r.map(csvEscape).join(',')));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function printRaporPDF(title, htmlBody) {
    const pr = document.getElementById('print-rapor');
    const u = (STATE.boot && STATE.boot.user) || {};
    pr.innerHTML = `
      <div style="border-bottom:3px solid #991B1B;padding-bottom:12px;margin-bottom:18px;display:flex;justify-content:space-between;align-items:center;">
        <div>
          <h1 style="margin:0;color:#991B1B;font-size:22px;">LexGo.hukum: Rapor Evaluasi CAT</h1>
          <div style="font-size:12px;color:#555;">${esc(title)}</div>
        </div>
        <div style="text-align:right;font-size:12px;">
          <b>${esc(u.nama || '')}</b><br>${esc(u.email || '')}<br>Target: ${esc(u.targetSeleksi || '')}
        </div>
      </div>
      ${htmlBody}
      <div style="margin-top:28px;font-size:11px;color:#666;border-top:1px solid #ddd;padding-top:8px;">
        Dicetak otomatis dari portal LexGo.hukum pada ${new Date().toLocaleString('id-ID')}
      </div>
    `;
    window.print();
  }

  // ========================================================================
  // EXAM LIFECYCLE HANDLERS
  // ========================================================================
  async function startExam(paketId) {
    const savedRaw = localStorage.getItem(LS_EXAM_PREFIX + paketId);
    let savedSesi = '';
    try { savedSesi = (JSON.parse(savedRaw || '{}') || {}).sesiId || ''; } catch (_) {}
    toast('Menyiapkan lembar soal CAT...', 'info');
    const res = await api('startExam', { paketId, sesiId: savedSesi });
    if (!res.success) {
      toast(res.message || 'Gagal memulai ujian.', 'error');
      return;
    }

    const d = res.data;
    let saved = null;
    if (savedRaw) {
      try {
        const parsed = JSON.parse(savedRaw);
        if (parsed.endTimeMs && parsed.endTimeMs > Date.now()) saved = parsed;
      } catch (_) {}
    }
    // Server yang mencatat waktu mengirim sisaDetik. Jawaban tersimpan hanya dipakai bila sesinya sama,
    // supaya ujian peserta lain di perangkat yang sama tidak ikut terbawa.
    const serverTimed = Number(d.sisaDetik) > 0;
    if (serverTimed && saved && saved.sesiId !== d.sesiId) saved = null;

    STATE.exam = {
      sesiId: saved ? saved.sesiId : d.sesiId,
      paket: d.paket,
      questions: d.questions,
      currentIdx: saved ? Math.min(saved.currentIdx || 0, d.questions.length - 1) : 0,
      answers: saved ? (saved.answers || {}) : {},
      flags: saved ? (saved.flags || {}) : {},
      endTimeMs: serverTimed ? Date.now() + Number(d.sisaDetik) * 1000
        : (saved ? saved.endTimeMs : Date.now() + Number(d.paket.DurasiMenit || 90) * 60000),
      waktuMulai: saved ? saved.waktuMulai : d.serverStartTs
    };
    saveExamToLS();
    STATE.route = 'cat';
    render();
    startExamTimer();
  }

  async function submitExamNow(isAuto = false) {
    if (!STATE.exam || _submitting) return;
    _submitting = true;
    const ex = STATE.exam;
    stopExamTimer();
    const totalMs = Number(ex.paket.DurasiMenit || 90) * 60000;
    const elapsedSec = Math.max(1, Math.round((totalMs - Math.max(0, ex.endTimeMs - Date.now())) / 1000));

    if (!isAuto) toast('Mengoreksi jawaban & menyusun pembahasan...', 'info');
    const res = await api('submitExam', {
      sesiId: ex.sesiId,
      paketId: ex.paket.PaketID,
      answers: ex.answers,
      flags: ex.flags,
      durasiDetik: elapsedSec,
      waktuMulai: ex.waktuMulai
    });
    _submitting = false;

    if (!res.success) {
      // Jawaban tetap tersimpan. Timer dilanjutkan, peserta dapat menekan Kumpulkan lagi.
      toast((res.message || 'Gagal mengirim jawaban.') + ' Jawaban Anda masih tersimpan, tekan Kumpulkan untuk mencoba lagi.', 'error');
      if (ex.endTimeMs > Date.now() && STATE.route === 'cat') startExamTimer();
      return;
    }

    clearExamFromLS(ex.paket.PaketID);
    STATE.exam = null;
    STATE.review = res.data;
    STATE.reviewFilter = 'semua';
    STATE.reviewSearch = '';
    STATE.route = 'review';
    render();
    toast('Simulasi selesai! Pembahasan praktisi sudah terbuka.', 'success');
    refreshBoot(true);
  }

  async function openReview(sesiId) {
    toast('Memuat pembahasan soal...', 'info');
    const res = await api('getReview', { sesiId });
    if (!res.success) {
      toast(res.message || 'Gagal membuka pembahasan.', 'error');
      return;
    }
    STATE.review = res.data;
    STATE.reviewFilter = 'semua';
    STATE.reviewSearch = '';
    go('review');
  }

  // ========================================================================
  // PREFETCH ADMIN DATA ON NAV
  // ========================================================================
  async function loadRouteData(route) {
    if (route === 'pengumuman' && STATE.annTab === 'leaderboard') {
      const res = await api('getLeaderboard', { paketId: STATE.lbPaketId });
      if (res.success) { STATE.lbData = res.data; render(); }
    } else if (route === 'admin-overview') {
      const res = await api('adminOverview');
      if (res.success) { STATE.admin.overview = res.data; render(); }
      // Data grafik memakai endpoint baca yang sudah ada
      if (STATE.route === 'admin-overview') {
        if (!STATE.admin.usersList) loadRouteData('admin-users');
        if (!STATE.admin.aksesList) loadRouteData('admin-verif');
      }
    } else if (route === 'admin-soal') {
      const res = await api('listSoal', {});
      if (res.success) { STATE.admin.soalList = res.data; render(); }
      else if (STATE.route === route) toast(res.message || 'Data gagal dimuat.', 'error');
    } else if (route === 'admin-verif') {
      const res = await api('listAkses');
      if (res.success) { STATE.admin.aksesList = res.data; render(); }
      else if (STATE.route === route) toast(res.message || 'Data gagal dimuat.', 'error');
    } else if (route === 'admin-users') {
      const res = await api('listUsers');
      if (res.success) { STATE.admin.usersList = res.data; render(); }
      else if (STATE.route === route) toast(res.message || 'Data gagal dimuat.', 'error');
    } else if (route === 'admin-sistem') {
      const res = await api('getAdminConfig');
      if (res.success) { STATE.admin.configData = res.data; render(); }
      else if (STATE.route === route) toast(res.message || 'Data gagal dimuat.', 'error');
    }
  }

  // ========================================================================
  // EVENT BINDINGS
  // ========================================================================
  function bindEvents() {
    document.querySelectorAll('[data-action]').forEach(el => {
      el.onclick = async function (e) {
        const act = el.getAttribute('data-action');
        if (act === 'toggle-pass') {
          const inp = document.getElementById('au-pass');
          const show = inp.type === 'password';
          inp.type = show ? 'text' : 'password';
          el.setAttribute('aria-pressed', String(show));
          el.setAttribute('aria-label', show ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi');
        } else if (act === 'go') {
          // Keluar dari mode darurat saat berpindah halaman
          if (window.location.hash === '#darurat') history.replaceState(null, '', window.location.pathname + window.location.search);
          go(el.getAttribute('data-route'));
        } else if (act === 'retry-boot') {
          STATE.bootFailed = false;
          render();
          refreshBoot(false);
        } else if (act === 'go-darurat') {
          e.preventDefault();
          window.location.hash = '#darurat';
          go('login');
        } else if (act === 'nav') {
          const r = el.getAttribute('data-route');
          go(r);
          loadRouteData(r);
        } else if (act === 'logout') {
          logout();
        } else if (act === 'toggle-mobile-menu') {
          STATE.mobileMenuOpen = !STATE.mobileMenuOpen;
          render();
        } else if (act === 'toggle-nav-mini') {
          STATE.navMini = !STATE.navMini;
          try { localStorage.setItem(LS_NAV_MINI, STATE.navMini ? '1' : '0'); } catch (_) {}
          render();
        } else if (act === 'close-modal') {
          closeModal();
        } else if (act === 'toggle-history-all') {
          STATE.historyShowAll = !STATE.historyShowAll;
          render();
        } else if (act === 'filter-paket-cat') {
          STATE.paketFilterCat = el.getAttribute('data-cat');
          render();
        } else if (act === 'start-exam') {
          startExam(el.getAttribute('data-paket'));
        } else if (act === 'open-review') {
          openReview(el.getAttribute('data-sesi'));
        } else if (act === 'open-payment-modal') {
          openPaymentModal(el.getAttribute('data-paket')); bindEvents();
        } else if (act === 'cat-jump') {
          STATE.exam.currentIdx = Number(el.getAttribute('data-idx'));
          STATE.catNumsOpen = false;
          saveExamToLS();
          render(); window.scrollTo(0, 0);
        } else if (act === 'cat-prev') {
          if (STATE.exam.currentIdx > 0) { STATE.exam.currentIdx--; saveExamToLS(); render(); window.scrollTo(0, 0); }
        } else if (act === 'cat-next') {
          if (STATE.exam.currentIdx < STATE.exam.questions.length - 1) { STATE.exam.currentIdx++; saveExamToLS(); render(); window.scrollTo(0, 0); }
        } else if (act === 'cat-select') {
          const sid = el.getAttribute('data-soal');
          const opt = el.getAttribute('data-opt');
          STATE.exam.answers[sid] = opt;
          saveExamToLS();
          render();
        } else if (act === 'cat-flag') {
          const sid = el.getAttribute('data-soal');
          STATE.exam.flags[sid] = !STATE.exam.flags[sid];
          saveExamToLS();
          render();
        } else if (act === 'cat-nums') {
          STATE.catNumsOpen = !STATE.catNumsOpen; render();
        } else if (act === 'cat-zoom') {
          STATE.catZoom = Math.min(1.4, Math.max(0.9, Math.round((STATE.catZoom + Number(el.getAttribute('data-step'))) * 10) / 10));
          try { localStorage.setItem(LS_ZOOM, STATE.catZoom); } catch (_) {}
          render();
        } else if (act === 'cat-confirm-submit') {
          const total = STATE.exam.questions.length;
          const ansCount = STATE.exam.questions.filter(q => !!STATE.exam.answers[q.SoalID]).length;
          openModal(`
            <div class="modal-head"><h3>Kumpulkan ujian sekarang?</h3></div>
            <p style="margin:0;"><b>${ansCount}</b> soal terjawab, <b>${total - ansCount}</b> masih kosong, dan <b>${STATE.exam.questions.filter(q => !!STATE.exam.flags[q.SoalID]).length}</b> ditandai ragu-ragu.</p>
            <p style="margin:8px 0 0;color:var(--text-secondary);">Jawaban tidak dapat diubah setelah dikumpulkan. Skor dan pembahasan langsung terbuka.</p>
            <div class="modal-foot">
              <button class="btn btn-secondary" data-action="close-modal">Kembali ke Soal</button>
              <button class="btn btn-primary" id="btn-final-submit-exam">Ya, Kumpulkan Jawaban</button>
            </div>
          `);
          bindEvents();
          const btnF = document.getElementById('btn-final-submit-exam');
          if (btnF) btnF.onclick = () => { closeModal(); submitExamNow(false); };
        } else if (act === 'rev-filter') {
          STATE.reviewFilter = el.getAttribute('data-val');
          render();
        } else if (act === 'ann-tab') {
          STATE.annTab = el.getAttribute('data-tab');
          render();
          if (STATE.annTab === 'leaderboard') loadRouteData('pengumuman');
        } else if (act === 'ann-cat') {
          STATE.annFilterCat = el.getAttribute('data-cat');
          render();
        } else if (act === 'load-lb') {
          STATE.lbData = null;
          render();
          loadRouteData('pengumuman');
        } else if (act === 'export-history-csv') {
          const rows = (STATE.boot.riwayat || []).map(r => [r.SesiID, r.JudulPaket, r.KategoriSeleksi, r.WaktuSelesai, r.SkorTotal, r.PersentaseBenar + '%', r.StatusLulus]);
          downloadCSV('riwayat_cat_lexgo.csv', ['SesiID', 'Paket Ujian', 'Kategori', 'Waktu Selesai', 'Skor', 'Akurasi', 'Status'], rows);
        } else if (act === 'print-dashboard-pdf') {
          const rowsHtml = (STATE.boot.riwayat || []).slice(0, 15).map(r => `<tr><td style="padding:6px;border:1px solid #ddd">${esc(r.JudulPaket)}</td><td style="padding:6px;border:1px solid #ddd">${esc(fmtDate(r.WaktuSelesai))}</td><td style="padding:6px;border:1px solid #ddd">${r.SkorTotal}</td><td style="padding:6px;border:1px solid #ddd">${esc(r.StatusLulus)}</td></tr>`).join('');
          printRaporPDF('Rekap Riwayat Simulasi CAT Peserta', `<table style="width:100%;border-collapse:collapse;font-size:12px;"><thead><tr><th style="padding:6px;border:1px solid #ddd;text-align:left;">Paket</th><th style="padding:6px;border:1px solid #ddd;text-align:left;">Tanggal</th><th style="padding:6px;border:1px solid #ddd;text-align:left;">Skor</th><th style="padding:6px;border:1px solid #ddd;text-align:left;">Status</th></tr></thead><tbody>${rowsHtml}</tbody></table>`);
        } else if (act === 'export-review-csv') {
          const items = (STATE.review && STATE.review.reviewItems) || [];
          downloadCSV('pembahasan_cat_lexgo.csv', ['No', 'SubMateri', 'Pertanyaan', 'Jawaban Peserta', 'Kunci', 'Status', 'Pembahasan'], items.map(i => [i.no, i.SubMateri, i.Pertanyaan, i.userAnswer, i.kunciJawaban, i.status, i.pembahasan]));
        } else if (act === 'print-review-pdf') {
          const s = STATE.review.summary;
          const subRows = Object.keys(s.SkorPerSubMateri || {}).map(k => {
            const it = s.SkorPerSubMateri[k];
            return `<tr><td style="padding:6px;border:1px solid #ddd">${esc(k)}</td><td style="padding:6px;border:1px solid #ddd">${it.benar}/${it.total}</td><td style="padding:6px;border:1px solid #ddd">${it.persen}%</td></tr>`;
          }).join('');
          printRaporPDF(s.JudulPaket, `<p><b>Skor Total:</b> ${s.SkorTotal} / ${s.SkorMaksimal} (Passing Grade: ${s.PassingGrade}) — <b>${esc(s.StatusLulus)}</b></p><table style="width:100%;border-collapse:collapse;font-size:12px;"><thead><tr><th style="padding:6px;border:1px solid #ddd;text-align:left;">Sub-Materi</th><th style="padding:6px;border:1px solid #ddd;text-align:left;">Benar</th><th style="padding:6px;border:1px solid #ddd;text-align:left;">Akurasi</th></tr></thead><tbody>${subRows}</tbody></table>`);
        } else if (act === 'reload-admin-ov') {
          STATE.admin.overview = null; render(); loadRouteData('admin-overview');
        } else if (act === 'open-paket-modal') {
          openPaketModal(); bindEvents();
        } else if (act === 'edit-paket') {
          openPaketModal(el.getAttribute('data-paket')); bindEvents();
        } else if (act === 'open-soal-modal') {
          openSoalModal(); bindEvents();
        } else if (act === 'edit-soal') {
          openSoalModal(el.getAttribute('data-soal')); bindEvents();
        } else if (act === 'open-bulk-modal') {
          openBulkImportModal(); bindEvents();
        } else if (act === 'delete-soal') {
          if (!await confirmModal('Hapus butir soal ini?', 'Soal dihapus permanen dan tidak dapat dikembalikan.', 'Hapus')) return;
          const res = await api('deleteSoal', { soalId: el.getAttribute('data-soal'), paketId: el.getAttribute('data-paket') });
          if (res.success) { toast('Soal dihapus.', 'success'); loadRouteData('admin-soal'); refreshBoot(true); }
          else toast(res.message, 'error');
        } else if (act === 'soal-page') {
          STATE.admin.soalPage = Number(el.getAttribute('data-page')); render();
        } else if (act === 'export-soal-csv') {
          const rows = (STATE.admin.soalList || []).map(s => [s.SoalID, s.PaketID, s.SubMateri, s.Pertanyaan, s.OpsiA, s.OpsiB, s.OpsiC, s.OpsiD, s.OpsiE, s.KunciJawaban, s.BobotNilai, s.TingkatKesulitan, s.Pembahasan]);
          downloadCSV('bank_soal_lexgo.csv', ['SoalID', 'PaketID', 'SubMateri', 'Pertanyaan', 'OpsiA', 'OpsiB', 'OpsiC', 'OpsiD', 'OpsiE', 'Kunci', 'Bobot', 'Kesulitan', 'Pembahasan'], rows);
        } else if (act === 'select-akses') {
          STATE.admin.selectedAksesId = el.getAttribute('data-id'); render();
          const det = document.getElementById('verif-detail');
          if (det && window.innerWidth <= 1024) det.scrollIntoView({ block: 'start' });
        } else if (act === 'verify-akses') {
          const catEl = document.getElementById('verif-catatan-input');
          const btns = document.querySelectorAll('[data-action="verify-akses"]');
          btns.forEach(b => { b.disabled = true; }); // cegah kirim ganda
          const res = await api('verifyAkses', {
            aksesId: el.getAttribute('data-id'),
            status: el.getAttribute('data-status'),
            catatan: catEl ? catEl.value : ''
          });
          if (res.success) { toast('Status verifikasi diperbarui!', 'success'); loadRouteData('admin-verif'); loadRouteData('admin-overview'); }
          else { toast(res.message, 'error'); btns.forEach(b => { b.disabled = false; }); }
        } else if (act === 'export-users-csv') {
          const rows = (STATE.admin.usersList || []).map(u => [u.userId, u.nama, u.email, u.targetSeleksi, u.instansiAsal, u.role, u.statusAkun, u.tanggalDaftar]);
          downloadCSV('peserta_lexgo.csv', ['UserID', 'Nama', 'Email', 'TargetSeleksi', 'Instansi', 'Role', 'Status', 'TanggalDaftar'], rows);
        } else if (act === 'toggle-user-status') {
          if (el.getAttribute('data-next') === 'Nonaktif' && !await confirmModal('Nonaktifkan akun ' + (el.getAttribute('data-nama') || 'ini') + '?', 'Status akun peserta berubah menjadi Nonaktif. Anda dapat mengaktifkannya lagi.', 'Nonaktifkan')) return;
          const res = await api('toggleUserStatus', { userId: el.getAttribute('data-id'), statusAkun: el.getAttribute('data-next') });
          if (res.success) { toast('Status akun diperbarui.', 'success'); loadRouteData('admin-users'); }
          else toast(res.message, 'error');
        } else if (act === 'soal-tab') {
          STATE.admin.soalTab = el.getAttribute('data-tab'); render();
        } else if (act === 'verif-tab') {
          STATE.admin.verifTab = el.getAttribute('data-tab'); STATE.admin.selectedAksesId = ''; render();
        } else if (act === 'user-filter') {
          STATE.admin.userFilter = el.getAttribute('data-tab'); STATE.admin.userPage = 1; render();
        } else if (act === 'user-page') {
          STATE.admin.userPage = Number(el.getAttribute('data-page')); render();
        } else if (act === 'toggle-notif') {
          // Mengisi input tersembunyi EMAIL_NOTIF_AKTIF; tersimpan saat form dikirim.
          const on = el.getAttribute('aria-checked') !== 'true';
          el.setAttribute('aria-checked', String(on));
          el.nextElementSibling.value = on ? 'YA' : 'TIDAK';
        } else if (act === 'delete-ann') {
          if (!await confirmModal('Hapus pengumuman ini?', 'Pengumuman akan hilang dari portal peserta.', 'Hapus')) return;
          const res = await api('deletePengumuman', { pengumumanId: el.getAttribute('data-id') });
          if (res.success) { toast('Pengumuman dihapus.', 'success'); refreshBoot(true); }
          else toast(res.message, 'error');
        } else if (act === 'run-migrasi') {
          const srcEl = document.getElementById('migrasi-source-id');
          const mode = el.getAttribute('data-mode');
          if (!srcEl || !srcEl.value.trim()) { toast('Masukkan ID/URL Spreadsheet sumber terlebih dahulu.', 'warning'); return; }
          const sourceId = srcEl.value.trim();
          if (mode === 'execute' && !await confirmModal('Jalankan migrasi sekarang?', 'Data dari spreadsheet lama ditulis ke database aktif. Pastikan hasil pindai sudah benar.', 'Jalankan')) return;
          toast(mode === 'scan' ? 'Memindai spreadsheet sumber...' : 'Menjalankan migrasi data...', 'info');
          const res = await api('migrasi', { sourceId, mode });
          if (res.success) {
            STATE.admin.migrasiRes = res.data;
            render();
            const again = document.getElementById('migrasi-source-id');
            if (again) again.value = sourceId;
            toast(mode === 'scan' ? 'Pemindaian selesai!' : 'Migrasi selesai!', 'success');
            if (mode === 'execute') refreshBoot(true);
          } else {
            toast(res.message, 'error');
          }
        }
      };
    });

    // Inputs & Filters
    const gs = document.getElementById('global-search-input');
    if (gs) gs.oninput = (e) => { STATE.searchQuery = e.target.value; render(); };

    if (gs) gs.onkeydown = (e) => {
      // Enter dari halaman admin yang tidak punya daftar membuka Direktori Peserta
      const r = STATE.route;
      if (e.key === 'Enter' && r.startsWith('admin-') && r !== 'admin-soal' && r !== 'admin-users') { go('admin-users'); loadRouteData('admin-users'); }
    };

    const dcf = document.getElementById('dash-cat-filter');
    if (dcf) dcf.onchange = (e) => { STATE.chartFilterCat = e.target.value; render(); };

    const rsi = document.getElementById('rev-search-input');
    if (rsi) rsi.oninput = (e) => { STATE.reviewSearch = e.target.value; render(); };

    const lps = document.getElementById('lb-paket-select');
    if (lps) lps.onchange = (e) => { STATE.lbPaketId = e.target.value; STATE.lbData = null; render(); loadRouteData('pengumuman'); };

    const ass = document.getElementById('admin-soal-search');
    if (ass) ass.oninput = (e) => { STATE.admin.soalSearch = e.target.value; STATE.admin.soalPage = 1; render(); };
    const afp = document.getElementById('admin-filter-paket');
    if (afp) afp.onchange = (e) => { STATE.admin.soalFilterPaket = e.target.value; STATE.admin.soalPage = 1; render(); };
    const afs = document.getElementById('admin-filter-sub');
    if (afs) afs.onchange = (e) => { STATE.admin.soalFilterSub = e.target.value; STATE.admin.soalPage = 1; render(); };
    const afd = document.getElementById('admin-filter-diff');
    if (afd) afd.onchange = (e) => { STATE.admin.soalFilterDiff = e.target.value; STATE.admin.soalPage = 1; render(); };
    const aus = document.getElementById('admin-user-search');
    if (aus) aus.oninput = (e) => { STATE.admin.userSearch = e.target.value; STATE.admin.userPage = 1; render(); };

    // Forms
    const fLogin = document.getElementById('form-login');
    if (fLogin) fLogin.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fLogin));
      const btn = document.getElementById('btn-auth-submit');
      btn.disabled = true; btn.textContent = 'Memverifikasi...';
      authError('');
      const res = await api('login', fd);
      btn.disabled = false; btn.textContent = 'Masuk ke Portal';
      if (!res.success) { authError(res.message || 'Gagal terhubung ke server. Coba lagi.'); return; }
      STATE.token = res.data.token;
      localStorage.setItem(LS_TOKEN, STATE.token);
      if (window.location.hash === '#darurat') history.replaceState(null, '', ' ');
      STATE.route = res.data.user.role === 'Admin' ? 'admin-overview' : 'dashboard';
      await refreshBoot(false);
      if (STATE.route === 'admin-overview') loadRouteData('admin-overview');
      toast('Selamat datang, ' + res.data.user.nama + '!', 'success');
    };

    const fReg = document.getElementById('form-register');
    if (fReg) fReg.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fReg));
      const btn = document.getElementById('btn-auth-submit');
      btn.disabled = true; btn.textContent = 'Mendaftarkan...';
      authError('');
      const res = await api('register', fd);
      btn.disabled = false; btn.textContent = 'Buat Akun & Masuk';
      if (!res.success) { authError(res.message || 'Gagal terhubung ke server. Coba lagi.'); return; }
      STATE.token = res.data.token;
      localStorage.setItem(LS_TOKEN, STATE.token);
      STATE.route = 'dashboard';
      await refreshBoot(false);
      toast('Pendaftaran berhasil! Selamat berlatih.', 'success');
    };

    const fProf = document.getElementById('form-profile');
    if (fProf) fProf.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fProf));
      const res = await api('updateProfile', fd);
      if (res.success) { toast('Biodata diperbarui.', 'success'); refreshBoot(true); }
      else toast(res.message, 'error');
    };

    const fPass = document.getElementById('form-password');
    if (fPass) fPass.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fPass));
      const res = await api('changePassword', fd);
      if (res.success) { toast('Kata sandi berhasil diperbarui.', 'success'); fPass.reset(); }
      else toast(res.message, 'error');
    };

    const fPay = document.getElementById('form-payment-upload');
    if (fPay) fPay.onsubmit = async (e) => {
      e.preventDefault();
      const fileInp = document.getElementById('payment-file-input');
      const file = fileInp && fileInp.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) { toast('Ukuran berkas maksimal 2 MB.', 'error'); return; }
      const btn = document.getElementById('btn-submit-payment');
      btn.disabled = true; btn.textContent = 'Mengunggah...';
      const reader = new FileReader();
      reader.onload = async () => {
        const res = await api('submitPayment', {
          paketId: fPay.getAttribute('data-paket'),
          fileBase64: reader.result,
          fileName: file.name,
          mimeType: file.type
        });
        btn.disabled = false; btn.textContent = 'Kirim Bukti Verifikasi';
        if (res.success) {
          closeModal();
          toast(res.data.message || 'Bukti terkirim!', 'success');
          refreshBoot(true);
        } else {
          toast(res.message, 'error');
        }
      };
      reader.readAsDataURL(file);
    };

    const fPkt = document.getElementById('form-save-paket');
    if (fPkt) fPkt.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fPkt));
      fd.IsBerbayar = Number(fd.Harga || 0) > 0;
      const res = await api('savePaket', fd);
      if (res.success) { closeModal(); toast('Paket tersimpan.', 'success'); refreshBoot(true); }
      else toast(res.message, 'error');
    };

    const fSoal = document.getElementById('form-save-soal');
    if (fSoal) fSoal.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fSoal));
      const res = await api('saveSoal', fd);
      if (res.success) { closeModal(); toast('Butir soal tersimpan.', 'success'); loadRouteData('admin-soal'); refreshBoot(true); }
      else toast(res.message, 'error');
    };

    const fBulk = document.getElementById('form-bulk-soal');
    if (fBulk) fBulk.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fBulk));
      const lines = String(fd.rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const items = lines.map(l => {
        const p = l.split('|').map(x => x.trim());
        return {
          SubMateri: p[0] || 'Umum',
          Pertanyaan: p[1] || '',
          OpsiA: p[2] || '',
          OpsiB: p[3] || '',
          OpsiC: p[4] || '',
          OpsiD: p[5] || '',
          OpsiE: p[6] || '',
          KunciJawaban: (p[7] || 'A').toUpperCase(),
          BobotNilai: Number(p[8] || 10),
          TingkatKesulitan: p[9] || 'Sedang',
          Pembahasan: p[10] || ''
        };
      }).filter(x => x.Pertanyaan);
      const res = await api('bulkImportSoal', { paketId: fd.PaketID, items });
      if (res.success) { closeModal(); toast(`Berhasil impor ${res.data.imported} soal!`, 'success'); loadRouteData('admin-soal'); refreshBoot(true); }
      else toast(res.message, 'error');
    };

    const fAnn = document.getElementById('form-save-ann');
    if (fAnn) fAnn.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fAnn));
      const res = await api('savePengumuman', fd);
      if (res.success) { closeModal(); toast('Pengumuman diterbitkan.', 'success'); refreshBoot(true); }
      else toast(res.message, 'error');
    };

    const fSet = document.getElementById('form-admin-settings');
    if (fSet) fSet.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fSet));
      const res = await api('simpanPengaturan', { items: fd });
      if (res.success) { toast('Pengaturan tersimpan.', 'success'); refreshBoot(true); }
      else toast(res.message, 'error');
    };

    const fRah = document.getElementById('form-admin-rahasia');
    if (fRah) fRah.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fRah));
      const res = await api('simpanRahasia', { items: fd });
      if (res.success) { toast('Rahasia tersimpan aman di Script Properties.', 'success'); loadRouteData('admin-sistem'); }
      else toast(res.message, 'error');
    };
  }

  // ========================================================================
  // BOOTSTRAP AWAL (SWR: TAMPIL INSTAN DARI CACHE, REFRESH DIAM-DIAM)
  // ========================================================================
  let _publicLoading = false;
  async function loadPublicData() {
    if (!IS_CONFIGURED || STATE.publicData || _publicLoading) return;
    _publicLoading = true;
    const res = await api('publicLanding', {}, { silent: true });
    _publicLoading = false;
    if (!res.success || !res.data) return;
    STATE.publicData = res.data;
    // Jangan gambar ulang form masuk/daftar yang mungkin sedang diisi
    if (!STATE.token && STATE.route === 'landing') render();
  }

  async function init() {
    if (window.location.hash === '#darurat' && !STATE.token) {
      STATE.route = 'login';
    }

    if (STATE.token) {
      try {
        const cachedBoot = localStorage.getItem(LS_BOOT);
        if (cachedBoot) {
          STATE.boot = JSON.parse(cachedBoot);
          STATE.route = STATE.boot.user && STATE.boot.user.role === 'Admin' ? 'admin-overview' : 'dashboard';
        }
      } catch (_) {}
      render();
      await refreshBoot(!!STATE.boot);
      if (STATE.boot && STATE.boot.user && STATE.boot.user.role === 'Admin' && STATE.route === 'admin-overview') {
        loadRouteData('admin-overview');
      }
    } else {
      render();
      loadPublicData();
    }
  }

  init();
})();
