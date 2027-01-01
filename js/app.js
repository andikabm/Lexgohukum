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
  const LS_EXAM_PREFIX = 'lexgo_exam_v1_';

  const _inflight = {};
  let _writeEpoch = 0;
  let _examInterval = null;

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
      try { localStorage.setItem(LS_BOOT, JSON.stringify(res.data)); } catch (_) {}
      render();
    } else if (!silent && res.message) {
      toast(res.message, 'error');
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

  // ========================================================================
  // RENDER DISPATCHER
  // ========================================================================
  // Kolom pencarian memicu render ulang tiap ketikan: kembalikan fokus dan posisi kursor.
  function render() {
    const act = document.activeElement;
    const keep = act && act.id && act.tagName === 'INPUT' && act.closest('#app')
      ? { id: act.id, start: act.selectionStart, end: act.selectionEnd } : null;
    renderApp();
    if (!keep) return;
    const el = document.getElementById(keep.id);
    if (!el) return;
    el.focus({ preventScroll: true });
    try { el.setSelectionRange(keep.start, keep.end); } catch (_) {}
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
      app.innerHTML = `<div class="boot-splash"><div class="splash-card"><div class="brand-badge">${ICO.scales}</div><h2>LexGo.hukum</h2><p>Menyiapkan ruang belajar Anda...</p></div></div>`;
      return;
    }

    const isAdminRoute = STATE.route.startsWith('admin-');
    if (isAdminRoute && STATE.boot.user.role !== 'Admin') {
      STATE.route = 'dashboard';
    }

    if (STATE.route === 'cat' && STATE.exam) {
      app.innerHTML = renderShell(renderCatView(), false, true);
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
    const totalSoal = pub.totalSoal ? (pub.totalSoal + '+') : '1.240+';
    const pakets = pub.paketPreview || [];

    return `
      <div class="landing-shell">
        <header class="landing-nav">
          <div class="landing-nav-inner">
            <a href="#top" class="brand-lockup">
              <span class="brand-icon-box">${ICO.scales}</span>
              <span>LexGo.hukum</span>
            </a>
            <nav class="landing-links">
              <a href="#top" class="active">Beranda</a>
              <a href="#program-seleksi">Program Seleksi</a>
              <a href="#keunggulan">Keunggulan</a>
              <a href="#paket-preview">Paket Try Out</a>
            </nav>
            <div class="landing-actions">
              <button class="btn btn-secondary" data-action="go" data-route="login">Masuk</button>
              <button class="btn btn-primary" data-action="go" data-route="register">Daftar Peserta</button>
            </div>
          </div>
        </header>

        <main class="landing-main" id="top">
          ${!IS_CONFIGURED ? `<div style="background:#FEF9C3;border:1px solid #F59E0B;color:#854D0E;padding:10px 16px;border-radius:10px;margin-bottom:20px;font-size:13px;">
            ⚠️ <b>Mode Pratinjau Frontend:</b> Isi <code>GAS_URL</code> di <code>js/config.js</code> dengan URL <code>/exec</code> Google Apps Script agar login &amp; penyimpanan data aktif.
          </div>` : ''}

          <div class="hero-pill">✨ Simulasi CAT &amp; Bank Soal Hukum Terkurasi</div>
          <h1 class="hero-title">Taklukkan Seleksi Profesi &amp; Instansi Hukum dengan Simulasi CAT Akurat</h1>
          <p class="hero-sub">
            Persiapan terstruktur untuk seleksi <b>Calon Hakim</b>, <b>CPNS Hukum</b> (Mahkamah Agung &amp; Kejaksaan),
            serta <b>Ujian Profesi Advokat (UPA)</b> berbasis pengalaman nyata praktisi hukum.
          </p>
          <div class="hero-cta-row">
            <button class="btn btn-primary" data-action="go" data-route="register">Mulai Latihan Gratis →</button>
            <button class="btn btn-secondary" data-action="go" data-route="login">Masuk ke Akun</button>
          </div>

          <section class="feature-strip" id="keunggulan">
            <div class="feature-card">
              <div class="feat-ico red">⏱️</div>
              <div>
                <h4>Simulasi CAT Time-Boxed</h4>
                <p>Uji ketahanan waktu sesuai standar ujian resmi dengan auto-save.</p>
              </div>
            </div>
            <div class="feature-card">
              <div class="feat-ico gold">⚖️</div>
              <div>
                <h4>Pembahasan Praktisi Hukum</h4>
                <p>Analisis pasal, doktrin, dan yurisprudensi dari lulusan seleksi resmi.</p>
              </div>
            </div>
            <div class="feature-card">
              <div class="feat-ico green">📊</div>
              <div>
                <h4>Rapor &amp; Grafik Evaluasi</h4>
                <p>Pantau progres skor, akurasi per sub-materi, dan passing grade.</p>
              </div>
            </div>
          </section>

          <div class="kpi-strip">
            <div class="kpi-stat">
              <strong>${esc(totalSoal)}</strong>
              <span>Soal Terkurasi &amp; Pembahasan</span>
            </div>
            <div class="kpi-stat">
              <strong>3</strong>
              <span>Jalur Seleksi Hukum Utama</span>
            </div>
            <div class="kpi-stat">
              <strong>Evaluasi Instan</strong>
              <span>Skor, Passing Grade &amp; Rapor PDF</span>
            </div>
          </div>

          <section id="program-seleksi" style="margin-bottom:44px;">
            <div class="section-eyebrow">JALUR PERSIAPAN</div>
            <div class="section-head-row">
              <h2>Program Seleksi</h2>
              <p>Pilih jalur ujian sesuai target karier hukum Anda.</p>
            </div>
            <div class="program-grid">
              <div class="program-card">
                <div>
                  <div class="feat-ico red">🏛️</div>
                  <h3>Calon Hakim</h3>
                  <p>Simulasi CAT &amp; Latihan Soal Hukum Acara Perdata, Pidana, Kelembagaan MA, dan Kode Etik KEPPH.</p>
                </div>
                <div class="program-foot">
                  <span class="pill pill-warning">Fokus Yudisial</span>
                  <button class="btn btn-ghost" data-action="go" data-route="register">Mulai →</button>
                </div>
              </div>
              <div class="program-card">
                <div>
                  <div class="feat-ico gold">📖</div>
                  <h3>CPNS Hukum</h3>
                  <p>Persiapan Analis Perkara Peradilan Mahkamah Agung, Kejaksaan, serta kementerian/lembaga terkait.</p>
                </div>
                <div class="program-foot">
                  <span class="pill pill-danger">SKB &amp; CAT</span>
                  <button class="btn btn-ghost" data-action="go" data-route="register">Mulai →</button>
                </div>
              </div>
              <div class="program-card">
                <div>
                  <div class="feat-ico red">⚖️</div>
                  <h3>Ujian Profesi Advokat (UPA)</h3>
                  <p>Bank soal intensif Hukum Acara Perdata, Pidana, PTUN, Surat Kuasa Khusus, dan Kode Etik Advokat.</p>
                </div>
                <div class="program-foot">
                  <span class="pill pill-success">Profesi Advokat</span>
                  <button class="btn btn-ghost" data-action="go" data-route="register">Mulai →</button>
                </div>
              </div>
            </div>
          </section>

          ${pakets.length ? `
          <section id="paket-preview">
            <div class="section-eyebrow">KATALOG TRYOUT</div>
            <div class="section-head-row">
              <h2>Paket Simulasi Tersedia</h2>
              <p>Masuk atau daftar untuk langsung mengerjakan paket simulasi CAT.</p>
            </div>
            <div class="packages-grid">
              ${pakets.slice(0, 3).map(p => `
                <div class="package-card">
                  <div>
                    <span class="pill pill-neutral">${esc(p.KategoriSeleksi)}</span>
                    <h3 style="margin:12px 0 6px;font-size:16px;">${esc(p.JudulPaket)}</h3>
                    <p style="font-size:13px;color:var(--text-secondary);margin:0;">${esc(p.Deskripsi)}</p>
                    <div class="package-spec-box">${esc(p.JumlahSoal)} Soal • ${esc(p.DurasiMenit)} Menit • Passing Grade ${esc(p.PassingGrade)}</div>
                  </div>
                  <div style="display:flex;align-items:center;justify-content:space-between;">
                    <strong>${fmtRupiah(p.Harga)}</strong>
                    <button class="btn btn-primary btn-sm" data-action="go" data-route="login">Coba Paket →</button>
                  </div>
                </div>
              `).join('')}
            </div>
          </section>` : ''}
        </main>

        <footer class="landing-footer">
          <div class="landing-footer-inner">
            <span>LexGo.hukum — Platform Simulasi CAT &amp; Bank Soal Hukum Indonesia</span>
            <span><a href="#darurat" data-action="go-darurat">Akses Pengelola</a></span>
          </div>
        </footer>
      </div>
    `;
  }

  // ========================================================================
  // 2. AUTH PAGE (Login / Register / Darurat)
  // ========================================================================
  function renderAuthPage() {
    const isReg = STATE.route === 'register';
    const isDarurat = window.location.hash === '#darurat';

    return `
      <div class="auth-page">
        <div class="auth-card">
          <div class="auth-header">
            <div class="brand-badge">${ICO.scales}</div>
            <h1>${isReg ? 'Daftar Akun LexGo.hukum' : (isDarurat ? 'Masuk Pengelola (Darurat)' : 'Masuk ke Portal LexGo.hukum')}</h1>
            <p>${isReg ? 'Mulai latihan simulasi CAT hukum terkurasi praktisi' : 'Simulasi CAT &amp; Bank Soal Hukum Indonesia'}</p>
          </div>

          ${isReg ? `
            <form id="form-register">
              <div class="field">
                <label>Nama Lengkap</label>
                <input class="input" name="nama" required placeholder="Contoh: Budi Santoso, S.H.">
              </div>
              <div class="field">
                <label>Email Aktif</label>
                <input class="input" type="email" name="email" required placeholder="nama@email.com">
              </div>
              <div class="field">
                <label>Target Seleksi Utama</label>
                <select class="select" name="targetSeleksi">
                  <option value="Calon Hakim">Calon Hakim</option>
                  <option value="CPNS Hukum">CPNS Hukum (MA / Kejaksaan / Kemenkumham)</option>
                  <option value="UPA">Ujian Profesi Advokat (UPA)</option>
                </select>
              </div>
              <div class="field">
                <label>Instansi / Asal Kampus</label>
                <input class="input" name="instansiAsal" placeholder="Opsional: Pengadilan / FH Universitas...">
              </div>
              <div class="field">
                <label>Kata Sandi (min. 6 karakter)</label>
                <input class="input" type="password" name="password" minlength="6" required placeholder="••••••">
              </div>
              <button class="btn btn-primary btn-full" type="submit" id="btn-auth-submit">Buat Akun &amp; Masuk</button>
            </form>
            <div class="auth-divider">Sudah memiliki akun?</div>
            <button class="btn btn-secondary btn-full" data-action="go" data-route="login">Masuk ke Portal</button>
          ` : `
            <form id="form-login">
              <div class="field">
                <label>${isDarurat ? 'Username Pengelola' : 'Email / Username'}</label>
                <input class="input" name="email" required value="${isDarurat ? 'darurat' : ''}" placeholder="nama@email.com">
              </div>
              <div class="field">
                <label>Kata Sandi</label>
                <input class="input" type="password" name="password" required placeholder="••••••">
              </div>
              <button class="btn btn-primary btn-full" type="submit" id="btn-auth-submit">Masuk ke Portal</button>
            </form>
            <div class="auth-divider">Belum punya akun peserta?</div>
            <div style="display:grid;gap:8px;">
              <button class="btn btn-secondary btn-full" data-action="go" data-route="register">Daftar Peserta Baru</button>
              <button class="btn btn-ghost btn-full" data-action="go" data-route="landing">← Kembali ke Beranda Utama</button>
            </div>
          `}
        </div>
      </div>
    `;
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

  function renderDashboard() {
    const boot = STATE.boot;
    const user = boot.user;
    const riwayatAll = boot.riwayat || [];
    const pakets = boot.paketList || [];

    // Filter chart & list by category + search
    const q = STATE.searchQuery.toLowerCase().trim();
    const filteredHistory = riwayatAll.filter(r => {
      const matchCat = STATE.chartFilterCat === 'Semua' || r.KategoriSeleksi === STATE.chartFilterCat;
      const matchQ = !q || String(r.JudulPaket).toLowerCase().includes(q) || String(r.KategoriSeleksi).toLowerCase().includes(q);
      return matchCat && matchQ;
    });

    const chartSource = filteredHistory.slice(0, 8).reverse();
    const maxScore = Math.max(100, ...chartSource.map(r => Math.max(r.SkorTotal, r.PassingGrade || 0)));
    const bestScore = chartSource.length ? Math.max(...chartSource.map(r => r.SkorTotal)) : 0;

    const displayedHistory = STATE.historyShowAll ? filteredHistory : filteredHistory.slice(0, 5);
    const nextPkg = pakets.find(p => p.aksesStatus === 'Aktif') || pakets[0];

    return `
      <div class="page-body">
        <div class="page-head">
          <div>
            <h1>Ringkasan Belajar</h1>
            <p>Pantau perkembangan skor CAT dan kesiapan ujian hukum Anda (${esc(user.targetSeleksi)}).</p>
          </div>
          <div class="page-head-actions">
            <button class="btn btn-secondary" data-action="export-history-csv">${ICO.download} Ekspor Excel/CSV</button>
            <button class="btn btn-primary" data-action="print-dashboard-pdf">${ICO.download} Unduh Laporan PDF</button>
          </div>
        </div>

        <div class="card chart-card">
          <div class="chart-toolbar">
            <div class="chart-filters">
              <span class="pill pill-neutral">Total Sesi: ${boot.stats.totalSelesai} • Rata-rata: ${boot.stats.rataSkor} • Lulus: ${boot.stats.persenLulus}%</span>
              <select class="select" style="width:auto;min-height:34px;padding:4px 12px;" id="dash-cat-filter">
                <option value="Semua" ${STATE.chartFilterCat === 'Semua' ? 'selected' : ''}>Semua Seleksi</option>
                <option value="Calon Hakim" ${STATE.chartFilterCat === 'Calon Hakim' ? 'selected' : ''}>Calon Hakim</option>
                <option value="CPNS Hukum" ${STATE.chartFilterCat === 'CPNS Hukum' ? 'selected' : ''}>CPNS Hukum</option>
                <option value="UPA" ${STATE.chartFilterCat === 'UPA' ? 'selected' : ''}>UPA</option>
              </select>
            </div>
            <div class="chart-legend">
              <span><i class="legend-dot" style="background:var(--rose-bar)"></i>Skor Tryout</span>
              <span><i class="legend-dot" style="background:var(--gold)"></i>Skor Terbaik / Lulus</span>
            </div>
          </div>

          ${chartSource.length ? `
            <div class="bar-chart-wrap">
              <div class="chart-gridlines">
                <div class="chart-gridline"><span>${maxScore}</span></div>
                <div class="chart-gridline"><span>${Math.round(maxScore * 0.66)}</span></div>
                <div class="chart-gridline"><span>${Math.round(maxScore * 0.33)}</span></div>
                <div class="chart-gridline"><span>0</span></div>
              </div>
              ${chartSource.map((r, i) => {
                const pct = Math.max(10, Math.round((r.SkorTotal / maxScore) * 100));
                const isBest = r.SkorTotal === bestScore;
                return `
                  <div class="bar-col ${isBest ? 'highlight' : ''}" data-action="open-review" data-sesi="${esc(r.SesiID)}">
                    <div class="bar-tooltip">Skor: ${r.SkorTotal} | ${esc(r.StatusLulus)}</div>
                    <div class="bar-stick" style="height:${pct}%"></div>
                    <span class="bar-label">S${i + 1}</span>
                  </div>
                `;
              }).join('')}
            </div>
          ` : `
            <div class="empty-state">
              <div class="empty-ico">📊</div>
              <h3>Belum Ada Grafik Perkembangan</h3>
              <p>Selesaikan simulasi CAT pertama Anda untuk melihat statistik skor di sini.</p>
              <button class="btn btn-primary btn-sm" data-action="nav" data-route="paket">Pilih Paket Simulasi</button>
            </div>
          `}
        </div>

        <div class="dashboard-split">
          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
              <h2 style="font-size:17px;">Riwayat Ujian Terbaru</h2>
              ${filteredHistory.length > 5 ? `<button class="btn btn-ghost btn-sm" data-action="toggle-history-all">${STATE.historyShowAll ? 'Ringkas' : 'Lihat Semua (' + filteredHistory.length + ')'}</button>` : ''}
            </div>

            ${displayedHistory.length ? `
              <div class="history-list">
                ${displayedHistory.map(r => {
                  const pillCls = r.StatusLulus === 'Lulus' ? 'pill-success' : 'pill-danger';
                  return `
                    <div class="history-row">
                      <div class="history-main">
                        <strong>${esc(r.JudulPaket)}</strong>
                        <small>${esc(fmtDate(r.WaktuSelesai))} • ${r.PersentaseBenar}% Benar</small>
                      </div>
                      <div class="history-meta">
                        <span class="mono" style="font-weight:700;">Skor: ${r.SkorTotal}</span>
                        <span class="pill ${pillCls}">${esc(r.StatusLulus)}</span>
                        <button class="btn btn-ghost btn-sm" data-action="open-review" data-sesi="${esc(r.SesiID)}">Pembahasan</button>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            ` : `
              <div class="empty-state">
                <div class="empty-ico">⚖️</div>
                <h3>Belum Ada Riwayat Ujian</h3>
                <p>Mulai simulasi CAT untuk mendapatkan evaluasi skor instan.</p>
                <button class="btn btn-primary btn-sm" data-action="nav" data-route="paket">Mulai Simulasi Pertama</button>
              </div>
            `}
          </div>

          <div class="highlight-promo-card">
            <span class="pill pill-danger">📅 Rekomendasi Tryout</span>
            <h3>${nextPkg ? esc(nextPkg.JudulPaket) : 'Simulasi CAT Hukum'}</h3>
            <p>${nextPkg ? esc(nextPkg.Deskripsi) : 'Persiapkan diri menghadapi ujian seleksi profesi dan instansi hukum.'}</p>
            ${nextPkg ? `
              <div class="promo-spec-box">
                <span>Durasi &amp; Soal</span>
                <strong>${nextPkg.DurasiMenit} Menit • ${nextPkg.JumlahSoal} Soal</strong>
              </div>
              <button class="btn btn-primary btn-full" data-action="start-exam" data-paket="${esc(nextPkg.PaketID)}">Mulai Simulasi →</button>
            ` : `
              <button class="btn btn-primary btn-full" data-action="nav" data-route="paket">Jelajahi Paket →</button>
            `}
          </div>
        </div>
      </div>
    `;
  }

  function renderKatalogPaket() {
    const pakets = STATE.boot.paketList || [];
    const q = STATE.searchQuery.toLowerCase().trim();
    const isPaymentFocus = STATE.route === 'pembayaran';

    const filtered = pakets.filter(p => {
      const catMatch = STATE.paketFilterCat === 'Semua' || p.KategoriSeleksi === STATE.paketFilterCat;
      const qMatch = !q || String(p.JudulPaket).toLowerCase().includes(q) || String(p.Deskripsi).toLowerCase().includes(q);
      const payMatch = !isPaymentFocus || p.IsBerbayar || p.aksesStatus !== 'Aktif';
      return catMatch && qMatch && payMatch;
    });

    const cats = ['Semua', 'Calon Hakim', 'CPNS Hukum', 'UPA'];

    return `
      <div class="page-body">
        <div class="page-head">
          <div>
            <h1>${isPaymentFocus ? 'Pembayaran &amp; Akses Paket Tryout' : (STATE.route === 'latihan' ? 'Latihan Soal &amp; Bank Materi' : 'Katalog Simulasi Try Out CAT')}</h1>
            <p>Pilih paket simulasi CAT/CBT hukum sesuai target ujian Anda dan kelola status aksesnya.</p>
          </div>
        </div>

        <div class="filter-pills">
          ${cats.map(c => `
            <button class="filter-pill ${STATE.paketFilterCat === c ? 'active' : ''}" data-action="filter-paket-cat" data-cat="${esc(c)}">${esc(c)}</button>
          `).join('')}
        </div>

        ${filtered.length ? `
          <div class="packages-grid">
            ${filtered.map(p => {
              let badgeCls = 'pill-neutral', badgeTxt = 'Terkunci';
              if (p.aksesStatus === 'Aktif') { badgeCls = 'pill-success'; badgeTxt = '● Aktif'; }
              else if (p.aksesStatus === 'Menunggu') { badgeCls = 'pill-warning'; badgeTxt = '● Menunggu Verifikasi'; }
              else if (p.aksesStatus === 'Ditolak') { badgeCls = 'pill-danger'; badgeTxt = '✕ Ditolak'; }

              return `
                <div class="package-card card-hover">
                  <div>
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                      <span class="pill pill-neutral nowrap">${esc(p.KategoriSeleksi)}</span>
                      <span class="pill ${badgeCls} nowrap">${badgeTxt}</span>
                    </div>
                    <h3 style="font-size:17px;margin:14px 0 6px;">${esc(p.JudulPaket)}</h3>
                    <p style="font-size:13px;color:var(--text-secondary);margin:0;">${esc(p.Deskripsi)}</p>
                    <div class="package-spec-box">
                      📄 ${p.JumlahSoal} Soal • ⏱️ ${p.DurasiMenit} Menit • 🎯 Passing Grade ${p.PassingGrade}
                    </div>
                    ${p.catatanAdmin ? `<div style="font-size:12px;color:var(--danger-text);background:var(--danger-bg);padding:8px 10px;border-radius:8px;margin-bottom:12px;">Catatan Admin: ${esc(p.catatanAdmin)}</div>` : ''}
                  </div>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:12px;border-top:1px solid var(--border);">
                    <div>
                      <small style="display:block;font-size:11px;color:var(--text-secondary);">Biaya Akses</small>
                      <strong style="color:${p.Harga ? 'var(--text-heading)' : 'var(--success-text)'}">${fmtRupiah(p.Harga)}</strong>
                    </div>
                    ${p.aksesStatus === 'Aktif'
                      ? `<button class="btn btn-primary" data-action="start-exam" data-paket="${esc(p.PaketID)}">Mulai Tes →</button>`
                      : (p.aksesStatus === 'Menunggu'
                        ? `<button class="btn btn-secondary" data-action="open-payment-modal" data-paket="${esc(p.PaketID)}">Perbarui Bukti</button>`
                        : `<button class="btn btn-outline-crimson" data-action="open-payment-modal" data-paket="${esc(p.PaketID)}">Buka Akses / Bayar</button>`)
                    }
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        ` : `
          <div class="empty-state">
            <div class="empty-ico">📚</div>
            <h3>Tidak Ada Paket yang Cocok</h3>
            <p>Coba ubah filter kategori atau kata kunci pencarian Anda.</p>
            <button class="btn btn-secondary btn-sm" data-action="filter-paket-cat" data-cat="Semua">Tampilkan Semua Paket</button>
          </div>
        `}
      </div>
    `;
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
    const answeredCount = qList.filter(item => !!ex.answers[item.SoalID]).length;
    const remSec = Math.max(0, Math.floor((ex.endTimeMs - Date.now()) / 1000));
    const currentAns = ex.answers[q.SoalID] || '';
    const isFlagged = !!ex.flags[q.SoalID];

    return `
      <header class="cat-topbar">
        <div class="cat-topbar-left">
          <button class="mobile-menu-btn" data-action="toggle-mobile-menu">${ICO.menu}</button>
          <button class="cat-back-btn" data-action="nav" data-route="paket" title="Kembali ke daftar paket">←</button>
          <div>
            <strong style="font-family:var(--font-display);font-size:15.5px;">${esc(ex.paket.JudulPaket)}</strong>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;">
          <span class="pill pill-danger">● Sesi Aktif</span>
        </div>
      </header>

      <div class="cat-workspace">
        <div class="cat-control-stack">
          <div class="cat-mini-card">
            <div class="cat-mini-label">Test</div>
            <strong style="font-family:var(--font-display);font-size:14.5px;display:block;">${esc(q.SubMateri || ex.paket.KategoriSeleksi)}</strong>
          </div>

          <div class="cat-mini-card">
            <div class="cat-mini-label"><span>Sisa Waktu</span><span>⏱️</span></div>
            <div id="cat-timer-val" class="cat-timer-display ${remSec <= 300 ? 'urgent' : ''}">${fmtHMS(remSec)}</div>
          </div>

          <div class="cat-mini-card">
            <div class="cat-mini-label">
              <span>Soal</span>
              <span style="color:var(--text-secondary);font-weight:500;">${answeredCount}/${qList.length} Terjawab</span>
            </div>
            <div class="cat-num-grid">
              ${qList.map((item, idx) => {
                const ans = !!ex.answers[item.SoalID];
                const flg = !!ex.flags[item.SoalID];
                const act = idx === ex.currentIdx;
                let cls = '';
                if (flg) cls += ' flagged';
                else if (ans) cls += ' answered';
                if (act) cls += ' active';
                return `<button class="q-tile ${cls}" data-action="cat-jump" data-idx="${idx}">${idx + 1}</button>`;
              }).join('')}
            </div>
            <div class="cat-legend">
              <span><i class="leg-dot" style="background:var(--crimson-vivid)"></i>Dijawab</span>
              <span><i class="leg-dot" style="background:var(--gold)"></i>Ragu-ragu</span>
              <span><i class="leg-dot" style="background:#fff;border:1px solid var(--border-input)"></i>Belum</span>
              <span><i class="leg-dot" style="background:#fff;border:2px solid var(--crimson-deep)"></i>Aktif</span>
            </div>
          </div>

          <div class="cat-mini-card">
            <div class="cat-mini-label">Target Passing Grade</div>
            <strong style="font-family:var(--font-display);font-size:14px;">Nilai Ambang Batas: <span style="color:var(--crimson-vivid)">${ex.paket.PassingGrade}</span></strong>
          </div>
        </div>

        <div class="cat-question-card">
          <div class="cat-q-header">
            <button class="btn btn-secondary btn-sm" data-action="cat-prev" ${ex.currentIdx === 0 ? 'disabled' : ''}>← Sebelumnya</button>
            <div class="cat-q-title">
              <strong>Pertanyaan ${ex.currentIdx + 1}</strong>
              <small>${esc(q.SubMateri)} • ${esc(q.TingkatKesulitan)}</small>
            </div>
            <button class="btn btn-secondary btn-sm" data-action="cat-next" ${ex.currentIdx >= qList.length - 1 ? 'disabled' : ''}>Selanjutnya →</button>
          </div>

          <div class="cat-q-body">
            <div>${esc(q.Pertanyaan).replace(/\n/g, '<br>')}</div>
            ${q.GambarURL ? `<img class="cat-q-img" src="${esc(q.GambarURL)}" alt="Ilustrasi soal">` : ''}
          </div>

          <div class="cat-options">
            ${['A', 'B', 'C', 'D', 'E'].map(opt => {
              const text = q['Opsi' + opt];
              if (!text) return '';
              const sel = currentAns === opt;
              return `
                <div class="cat-option ${sel ? 'selected' : ''}" data-action="cat-select" data-soal="${esc(q.SoalID)}" data-opt="${opt}">
                  <span class="cat-radio"></span>
                  <div><b>${opt}.</b> ${esc(text)}</div>
                </div>
              `;
            }).join('')}
          </div>

          <div class="cat-q-footer">
            <button class="btn ${isFlagged ? 'btn-amber-solid' : 'btn-amber'}" data-action="cat-flag" data-soal="${esc(q.SoalID)}">
              🚩 ${isFlagged ? 'Ditandai Ragu-ragu' : 'Tandai Ragu-ragu'}
            </button>
            <button class="btn btn-primary" data-action="cat-confirm-submit">Submit Jawaban ✓</button>
          </div>
        </div>
      </div>
    `;
  }

  // ========================================================================
  // 6. HASIL & PEMBAHASAN CAT (hasil_pembahasan_cat_lexgo.hukum)
  // ========================================================================
  function renderReviewView() {
    const rev = STATE.review;
    if (!rev) return '<div class="page-body"><div class="empty-state"><h3>Data pembahasan belum dimuat.</h3></div></div>';
    const sum = rev.summary;
    const items = rev.reviewItems || [];
    const subMap = sum.SkorPerSubMateri || {};
    const isPass = sum.StatusLulus === 'Lulus';
    const durMin = Math.max(1, Math.round((sum.DurasiTerpakaiDetik || 0) / 60));

    const q = STATE.reviewSearch.toLowerCase().trim();
    const filteredItems = items.filter(it => {
      if (STATE.reviewFilter === 'salah' && it.status === 'benar') return false;
      if (STATE.reviewFilter === 'ragu' && !it.isFlagged) return false;
      if (q && !String(it.Pertanyaan).toLowerCase().includes(q) && !String(it.SubMateri).toLowerCase().includes(q)) return false;
      return true;
    });

    return `
      <div class="page-body">
        <div class="page-head">
          <div>
            <button class="btn btn-ghost btn-sm" style="margin-bottom:6px;padding-left:0;" data-action="nav" data-route="dashboard">← Kembali ke Ringkasan</button>
            <h1>Hasil &amp; Pembahasan Simulasi CAT</h1>
            <p>${esc(sum.JudulPaket)} • Diselesaikan pada ${esc(fmtDate(sum.WaktuSelesai))}</p>
          </div>
          <div class="page-head-actions">
            <button class="btn btn-secondary" data-action="export-review-csv">${ICO.download} Ekspor CSV/Excel</button>
            <button class="btn btn-primary" data-action="print-review-pdf">${ICO.download} Unduh Rapor PDF</button>
          </div>
        </div>

        <div class="metrics-3col">
          <div class="metric-card">
            <div class="metric-card-top"><span>Skor Total</span><span>📊</span></div>
            <div class="metric-big">${sum.SkorTotal} / ${sum.SkorMaksimal}</div>
            <small style="color:var(--text-secondary);">Ambang batas kelulusan: ${sum.PassingGrade} poin</small>
          </div>
          <div class="metric-card">
            <div class="metric-card-top"><span>Status Kelulusan</span><span>🛡️</span></div>
            <div style="margin:6px 0 10px;">
              <span class="pill ${isPass ? 'pill-success' : 'pill-danger'}" style="font-size:13px;padding:7px 14px;">
                ${isPass ? '✓ LULUS PASSING GRADE' : '✕ BELUM LULUS PASSING GRADE'}
              </span>
            </div>
            <small style="color:var(--text-secondary);">Kategori: ${esc(sum.KategoriSeleksi)}</small>
          </div>
          <div class="metric-card">
            <div class="metric-card-top"><span>Durasi &amp; Akurasi</span><span>⏱️</span></div>
            <div class="metric-big" style="font-size:21px;">${durMin} Menit | ${sum.PersentaseBenar}% Benar</div>
            <div class="progress-track"><div class="progress-fill red" style="width:${sum.PersentaseBenar}%"></div></div>
            <small style="color:var(--text-secondary);">${sum.benarCount} benar, ${sum.salahCount} salah, ${sum.kosongCount} kosong</small>
          </div>
        </div>

        <div class="card" style="margin-bottom:22px;">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin-bottom:16px;">
            <div>
              <h2 style="font-size:17px;">Akurasi per Sub-Materi Hukum</h2>
              <small style="color:var(--text-secondary);">Persentase ketepatan jawaban berdasarkan bidang kompetensi hukum</small>
            </div>
            <div class="chart-legend">
              <span><i class="legend-dot" style="background:var(--crimson-vivid)"></i>Optimal (&ge;75%)</span>
              <span><i class="legend-dot" style="background:var(--gold)"></i>Perlu Evaluasi (&lt;75%)</span>
            </div>
          </div>
          ${Object.keys(subMap).map(sub => {
            const s = subMap[sub];
            const pct = Number(s.persen || 0);
            return `
              <div class="submateri-row">
                <div class="submateri-head">
                  <span>${esc(sub)} (${s.benar}/${s.total})</span>
                  <span class="mono nowrap">${pct}%</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill ${pct >= 75 ? 'red' : 'amber'}" style="width:${pct}%"></div>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px;">
          <h2 style="font-size:18px;">Tinjauan Soal &amp; Pembahasan Praktisi</h2>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <input class="input" style="width:210px;min-height:34px;padding:4px 10px;" id="rev-search-input" value="${esc(STATE.reviewSearch)}" placeholder="Cari isi soal/materi...">
            <button class="filter-pill ${STATE.reviewFilter === 'semua' ? 'active' : ''}" data-action="rev-filter" data-val="semua">Semua Soal</button>
            <button class="filter-pill ${STATE.reviewFilter === 'salah' ? 'active' : ''}" data-action="rev-filter" data-val="salah">Jawaban Salah</button>
            <button class="filter-pill ${STATE.reviewFilter === 'ragu' ? 'active' : ''}" data-action="rev-filter" data-val="ragu">Ragu-ragu</button>
          </div>
        </div>

        ${filteredItems.length ? filteredItems.map(it => {
          const isOk = it.status === 'benar';
          const userText = it.userAnswer ? (it.userAnswer + '. ' + (it['Opsi' + it.userAnswer] || '')) : 'Tidak dijawab';
          const keyText = it.kunciJawaban + '. ' + (it['Opsi' + it.kunciJawaban] || '');
          return `
            <div class="review-card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px;">
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                  <span class="pill pill-neutral mono">Soal #${String(it.no).padStart(2, '0')}</span>
                  <span style="font-weight:600;color:var(--text-secondary);">${esc(it.SubMateri)}</span>
                  ${it.isFlagged ? '<span class="pill pill-warning">🚩 Ragu-ragu</span>' : ''}
                </div>
                <span class="pill ${isOk ? 'pill-success' : 'pill-danger'}">${isOk ? '✓ Benar' : '✕ Salah'}</span>
              </div>
              <p style="margin:0 0 12px;line-height:1.6;">${esc(it.Pertanyaan)}</p>
              <div class="review-answers-grid">
                <div class="ans-box ${isOk ? 'ok' : 'bad'}">
                  <small style="display:block;color:var(--text-secondary);margin-bottom:3px;">Jawaban Peserta</small>
                  <strong>${esc(userText)}</strong>
                </div>
                <div class="ans-box neutral">
                  <small style="display:block;color:var(--text-secondary);margin-bottom:3px;">Kunci Jawaban</small>
                  <strong>${esc(keyText)}</strong>
                </div>
              </div>
              <div class="pembahasan-box">
                <strong>⚖️ Pembahasan Praktisi</strong>
                <div>${esc(it.pembahasan)}</div>
              </div>
            </div>
          `;
        }).join('') : `
          <div class="empty-state">
            <div class="empty-ico">🔍</div>
            <h3>Tidak Ada Soal pada Filter Ini</h3>
            <p>Ubah filter untuk melihat seluruh daftar pertanyaan dan pembahasan.</p>
            <button class="btn btn-secondary btn-sm" data-action="rev-filter" data-val="semua">Tampilkan Semua Soal</button>
          </div>
        `}
      </div>
    `;
  }

  // ========================================================================
  // 7. PENGUMUMAN & LEADERBOARD
  // ========================================================================
  function renderPengumumanLeaderboard() {
    const anns = STATE.boot.pengumuman || [];
    const pakets = STATE.boot.paketList || [];
    if (!STATE.lbPaketId && pakets.length) STATE.lbPaketId = pakets[0].PaketID;

    const q = STATE.searchQuery.toLowerCase().trim();
    const filteredAnn = anns.filter(a => {
      const catOk = STATE.annFilterCat === 'Semua' || a.Kategori === STATE.annFilterCat || a.Kategori === 'Semua';
      const qOk = !q || String(a.Judul).toLowerCase().includes(q) || String(a.IsiRingkas).toLowerCase().includes(q);
      return catOk && qOk;
    });

    return `
      <div class="page-body">
        <div class="page-head">
          <div>
            <h1>Pengumuman &amp; Papan Peringkat</h1>
            <p>Informasi resmi pembaruan bank soal serta peringkat skor tryout peserta.</p>
          </div>
        </div>

        <div class="filter-pills">
          <button class="filter-pill ${STATE.annTab === 'pengumuman' ? 'active' : ''}" data-action="ann-tab" data-tab="pengumuman">📢 Pengumuman Seleksi</button>
          <button class="filter-pill ${STATE.annTab === 'leaderboard' ? 'active' : ''}" data-action="ann-tab" data-tab="leaderboard">🏆 Papan Peringkat (Leaderboard)</button>
        </div>

        ${STATE.annTab === 'pengumuman' ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;">
            ${['Semua', 'Calon Hakim', 'CPNS Hukum', 'UPA'].map(c => `
              <button class="btn btn-sm ${STATE.annFilterCat === c ? 'btn-primary' : 'btn-secondary'}" data-action="ann-cat" data-cat="${esc(c)}">${esc(c)}</button>
            `).join('')}
          </div>
          ${filteredAnn.length ? filteredAnn.map(a => `
            <div class="card card-hover" style="margin-bottom:14px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px;">
                <span class="pill pill-danger">${esc(a.Kategori)}</span>
                <small style="color:var(--text-secondary);">${esc(a.TanggalTerbit)}</small>
              </div>
              <h3 style="font-size:16px;margin-bottom:6px;">${esc(a.Judul)}</h3>
              <p style="margin:0;color:var(--text-secondary);line-height:1.6;">${esc(a.IsiRingkas)}</p>
            </div>
          `).join('') : `
            <div class="empty-state">
              <div class="empty-ico">📢</div>
              <h3>Belum Ada Pengumuman Terbaru</h3>
              <p>Informasi jadwal seleksi dan update soal akan tampil di halaman ini.</p>
            </div>
          `}
        ` : renderLeaderboardPanel(pakets)}
      </div>
    `;
  }

  function renderLeaderboardPanel(pakets) {
    const lb = STATE.lbData;
    return `
      <div class="card">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:18px;">
          <div style="display:flex;align-items:center;gap:10px;">
            <label style="font-weight:600;">Paket Ujian:</label>
            <select class="select" style="width:auto;min-width:260px;" id="lb-paket-select">
              ${pakets.map(p => `<option value="${esc(p.PaketID)}" ${STATE.lbPaketId === p.PaketID ? 'selected' : ''}>${esc(p.JudulPaket)}</option>`).join('')}
            </select>
          </div>
          <button class="btn btn-secondary btn-sm" data-action="load-lb">Muat Ulang Peringkat</button>
        </div>

        ${!lb ? `<div class="empty-state"><p>Memuat data papan peringkat...</p></div>` : (
          lb.length ? `
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Peringkat</th>
                    <th>Nama Peserta</th>
                    <th>Target Seleksi</th>
                    <th>Skor Total</th>
                    <th>Durasi</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  ${lb.map(row => `
                    <tr style="${row.isMe ? 'background:var(--crimson-soft);' : ''}">
                      <td class="mono" style="font-weight:700;">#${row.rank}</td>
                      <td><strong>${esc(row.Nama)}</strong> ${row.isMe ? '<span class="pill pill-info">Anda</span>' : ''}</td>
                      <td>${esc(row.TargetSeleksi)}</td>
                      <td class="mono" style="font-weight:700;">${row.SkorTotal} (${row.PersentaseBenar}%)</td>
                      <td class="mono">${Math.max(1, Math.round(row.DurasiTerpakaiDetik / 60))} mnt</td>
                      <td><span class="pill ${row.StatusLulus === 'Lulus' ? 'pill-success' : 'pill-danger'}">${esc(row.StatusLulus)}</span></td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : `<div class="empty-state"><div class="empty-ico">🏆</div><h3>Belum Ada Skor Tercatat</h3><p>Jadilah peserta pertama yang mencetak skor pada paket ini!</p></div>`
        )}
      </div>
    `;
  }

  // ========================================================================
  // 8. BIODATA & AKUN
  // ========================================================================
  function renderBiodata(focusSecurity = false) {
    const u = STATE.boot.user;
    return `
      <div class="page-body">
        <div class="page-head">
          <div>
            <h1>${focusSecurity ? 'Pengaturan Akun &amp; Keamanan' : 'Biodata &amp; Target Seleksi'}</h1>
            <p>Kelola informasi profil peserta dan keamanan kata sandi akun LexGo.hukum Anda.</p>
          </div>
        </div>

        <div class="split-review">
          <div class="card" style="text-align:center;">
            <div class="avatar-circle" style="width:72px;height:72px;font-size:24px;margin:0 auto 14px;border-width:2px;">${esc(initials(u.nama))}</div>
            <h2 style="font-size:19px;margin-bottom:6px;">${esc(u.nama)}</h2>
            <p style="margin:0 0 12px;color:var(--text-secondary);">${esc(u.email)}</p>
            <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
              <span class="pill pill-danger">${esc(u.targetSeleksi || 'Peserta')}</span>
              <span class="pill pill-success">● ${esc(u.statusAkun || 'Aktif')}</span>
            </div>
          </div>

          <div style="display:grid;gap:18px;">
            <form class="card" id="form-profile">
              <h3 style="font-size:16px;margin-bottom:14px;">Informasi Biodata</h3>
              <div class="field">
                <label>Nama Lengkap</label>
                <input class="input" name="nama" required value="${esc(u.nama)}" ${u.darurat ? 'disabled' : ''}>
              </div>
              <div class="field">
                <label>Email</label>
                <input class="input" value="${esc(u.email)}" disabled>
              </div>
              <div class="field">
                <label>Target Seleksi Utama</label>
                <select class="select" name="targetSeleksi" ${u.darurat ? 'disabled' : ''}>
                  <option value="Calon Hakim" ${u.targetSeleksi === 'Calon Hakim' ? 'selected' : ''}>Calon Hakim</option>
                  <option value="CPNS Hukum" ${u.targetSeleksi === 'CPNS Hukum' ? 'selected' : ''}>CPNS Hukum</option>
                  <option value="UPA" ${u.targetSeleksi === 'UPA' ? 'selected' : ''}>Ujian Profesi Advokat (UPA)</option>
                </select>
              </div>
              <div class="field">
                <label>Instansi / Asal Kampus</label>
                <input class="input" name="instansiAsal" value="${esc(u.instansiAsal || '')}" ${u.darurat ? 'disabled' : ''}>
              </div>
              <button class="btn btn-primary" type="submit" ${u.darurat ? 'disabled' : ''}>Simpan Perubahan</button>
            </form>

            <form class="card" id="form-password">
              <h3 style="font-size:16px;margin-bottom:14px;">Ubah Kata Sandi</h3>
              <div class="field">
                <label>Kata Sandi Lama</label>
                <input class="input" type="password" name="oldPassword" required>
              </div>
              <div class="field">
                <label>Kata Sandi Baru (min. 6 karakter)</label>
                <input class="input" type="password" name="newPassword" minlength="6" required>
              </div>
              <button class="btn btn-secondary" type="submit">Perbarui Kata Sandi</button>
            </form>
          </div>
        </div>
      </div>
    `;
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
        <button class="btn btn-ghost btn-sm" data-action="close-modal">✕</button>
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
        <button class="btn btn-ghost btn-sm" data-action="close-modal">✕</button>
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
        <button class="btn btn-ghost btn-sm" data-action="close-modal">✕</button>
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
        <button class="btn btn-ghost btn-sm" data-action="close-modal">✕</button>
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
          <h1 style="margin:0;color:#991B1B;font-size:22px;">⚖️ LexGo.hukum — Rapor Evaluasi CAT</h1>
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
    toast('Menyiapkan lembar soal CAT...', 'info');
    const res = await api('startExam', { paketId });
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

    STATE.exam = {
      sesiId: saved ? saved.sesiId : d.sesiId,
      paket: d.paket,
      questions: d.questions,
      currentIdx: saved ? Math.min(saved.currentIdx || 0, d.questions.length - 1) : 0,
      answers: saved ? (saved.answers || {}) : {},
      flags: saved ? (saved.flags || {}) : {},
      endTimeMs: saved ? saved.endTimeMs : (Date.now() + Number(d.paket.DurasiMenit || 90) * 60000),
      waktuMulai: saved ? saved.waktuMulai : d.serverStartTs
    };
    saveExamToLS();
    STATE.route = 'cat';
    render();
    startExamTimer();
  }

  async function submitExamNow(isAuto = false) {
    if (!STATE.exam) return;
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

    if (!res.success) {
      toast(res.message || 'Gagal mengirim jawaban.', 'error');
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
        if (act === 'go') {
          go(el.getAttribute('data-route'));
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
          saveExamToLS();
          render();
        } else if (act === 'cat-prev') {
          if (STATE.exam.currentIdx > 0) { STATE.exam.currentIdx--; saveExamToLS(); render(); }
        } else if (act === 'cat-next') {
          if (STATE.exam.currentIdx < STATE.exam.questions.length - 1) { STATE.exam.currentIdx++; saveExamToLS(); render(); }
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
        } else if (act === 'cat-confirm-submit') {
          const total = STATE.exam.questions.length;
          const ansCount = STATE.exam.questions.filter(q => !!STATE.exam.answers[q.SoalID]).length;
          openModal(`
            <div class="modal-head"><h3>Akhiri Simulasi CAT?</h3><button class="btn btn-ghost btn-sm" data-action="close-modal">✕</button></div>
            <p style="margin:0 0 10px;">Anda telah menjawab <b>${ansCount} dari ${total}</b> soal.</p>
            <p style="margin:0;font-size:13px;color:var(--text-secondary);">Setelah dikumpulkan, skor akan dihitung otomatis dan pembahasan praktisi langsung terbuka.</p>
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
      const res = await api('login', fd);
      btn.disabled = false; btn.textContent = 'Masuk ke Portal';
      if (!res.success) { toast(res.message, 'error'); return; }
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
      const res = await api('register', fd);
      btn.disabled = false; btn.textContent = 'Buat Akun & Masuk';
      if (!res.success) { toast(res.message, 'error'); return; }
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
      if (IS_CONFIGURED) {
        const res = await api('publicLanding', {}, { silent: true });
        if (res.success && res.data) {
          STATE.publicData = res.data;
          render();
        }
      }
    }
  }

  init();
})();
