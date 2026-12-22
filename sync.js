/* Ekip senkronizasyonu (Firebase Auth + Cloud Firestore).
 *
 * cases/{1..3}              -> { current, prev, ... }  açık çizelgenin kimliği
 * cases/{n}/charts/{id}     -> çizelgenin kendisi; hücre hücre güncellenir
 * members/{e-posta}         -> ekip listesi (yalnızca yönetici)
 *
 * "Temizle" yeni bir çizelge açar. Böylece çevrimdışı kalmış bir cihazın
 * önceki hastaya ait bekleyen girişleri yeni hastanın çizelgesine düşmez.
 *
 * index.html'deki genel değişken ve işlevleri kullanır: appState, activeCase,
 * CASE_COUNT, getInitialState, fillForm, renderTable, calculateAll, saveState.
 */
window.TeamSync = (() => {
    const cfg = window.SIVI_FIREBASE_CONFIG;
    const TEAM_KEY = 'siviTakipEkip';        // '1' güvenilir cihaz, 'oturum' geçici
    const WIPE_KEY = 'siviTakipEkipSil';     // önbellek silme yarım kaldı
    const REDIRECT_KEY = 'siviTakipGiris';   // Google'a gidip dönerken doğrulama bilgisi
    const $ = (id) => document.getElementById(id);

    let on = false;          // ekip modu açık mı
    let auth, db, user = null, isOwner = false;
    let baseline = null;     // açık vakanın son bilinen ortak hali
    let timer = null;        // bekleyen yerel değişiklik
    let applying = false;
    let leaving = false;
    let unsubs = [];
    const cases = {};        // n -> { pointer, chart, meta, unsub }

    /* ---------- Çizelge <-> belge dönüşümü ---------- */
    const str = (v) => (v === null || v === undefined ? '' : String(v));
    const num = (v) => (/^-?[\d.]+(e[+-]?\d+)?$/i.test(str(v)) ? str(v) : '');
    const newId = () => 'r' + crypto.getRandomValues(new Uint32Array(2)).reduce((s, x) => s + x.toString(36), '');

    function toChart(state) {
        const rows = {}, order = { pos: [], neg: [] };
        [['pos', state.rowsPos], ['neg', state.rowsNeg]].forEach(([type, list]) => list.forEach(r => {
            if (!r.id || rows[r.id]) r.id = r.key && !rows[r.key] ? r.key : newId();
            const values = {};
            for (let h = 1; h <= state.hours; h++) {
                // Otomatik hesaplanan hücreler gönderilmez; her cihaz kendisi hesaplar
                if (r.isAuto && !(r.manualOverrides && r.manualOverrides[h])) continue;
                const v = num(r.values[h]);
                if (v !== '') values[h] = v;
            }
            rows[r.id] = { type, key: r.key || null, name: str(r.name), isAuto: !!r.isAuto, isDefault: !!r.isDefault, values };
            order[type].push(r.id);
        }));
        return {
            startTime: str(state.startTime), kilo: num(state.kilo), aclikSuresi: num(state.aclikSuresi), sinif: num(state.sinif),
            hours: state.hours,
            calc: { factor: num(state.calc.factor), start: num(state.calc.start), current: num(state.calc.current), target: num(state.calc.target) },
            orderPos: order.pos, orderNeg: order.neg, rows
        };
    }

    function fromChart(c) {
        const rows = c.rows || {};
        const build = (type, order) => {
            const valid = (id) => rows[id] && rows[id].type === type;
            const ids = [...new Set((Array.isArray(order) ? order : []).filter(valid))];
            // Aynı anda eklenmiş, sıraya girmemiş satırlar da gösterilir
            Object.keys(rows).sort().forEach(id => { if (valid(id) && !ids.includes(id)) ids.push(id); });
            return ids.map(id => {
                const r = rows[id], values = {}, manualOverrides = {};
                Object.keys(r.values || {}).forEach(h => {
                    const v = num(r.values[h]);
                    if (v !== '' && /^\d+$/.test(h)) { values[h] = v; if (r.isAuto) manualOverrides[h] = true; }
                });
                return { id, key: r.key || null, name: str(r.name), isAuto: !!r.isAuto, isDefault: !!r.isDefault, values, manualOverrides };
            });
        };
        const calc = c.calc || {};
        return {
            ...getInitialState(),
            startTime: str(c.startTime), kilo: num(c.kilo), aclikSuresi: num(c.aclikSuresi), sinif: num(c.sinif),
            hours: Math.min(96, Math.max(1, parseInt(c.hours, 10) || 5)),
            showUrineRate: appState.showUrineRate,
            calc: { factor: num(calc.factor) || '70', start: num(calc.start), current: num(calc.current), target: num(calc.target) },
            rowsPos: build('pos', c.orderPos), rowsNeg: build('neg', c.orderNeg)
        };
    }

    /* Yalnızca değişen alanlar: { 'rows.idrar.values.2': '100', ... } */
    function diff(from, to) {
        const out = {};
        const del = FB.deleteField();
        ['startTime', 'kilo', 'aclikSuresi', 'sinif', 'hours'].forEach(k => { if (from[k] !== to[k]) out[k] = to[k]; });
        Object.keys(to.calc).forEach(k => { if (from.calc[k] !== to.calc[k]) out[`calc.${k}`] = to.calc[k]; });
        ['orderPos', 'orderNeg'].forEach(k => { if (from[k].join() !== to[k].join()) out[k] = to[k]; });
        Object.keys(from.rows).forEach(id => { if (!to.rows[id]) out[`rows.${id}`] = del; });
        Object.keys(to.rows).forEach(id => {
            const a = from.rows[id], b = to.rows[id];
            if (!a) { out[`rows.${id}`] = b; return; }
            if (a.name !== b.name) out[`rows.${id}.name`] = b.name;
            new Set([...Object.keys(a.values), ...Object.keys(b.values)]).forEach(h => {
                if (a.values[h] !== b.values[h]) out[`rows.${id}.values.${h}`] = b.values[h] === undefined ? del : b.values[h];
            });
        });
        return out;
    }

    /* ---------- Yerel değişiklik -> bulut ---------- */
    const caseRef = (n) => FB.doc(db, 'cases', String(n));
    const chartRef = (n, id) => FB.doc(db, 'cases', String(n), 'charts', id);
    const stamp = () => ({ updatedEmail: user.email, updatedBy: user.displayName || user.email, updatedAt: Date.now() });

    function changed() {
        if (applying || !baseline) return;
        clearTimeout(timer);
        timer = setTimeout(flush, 400);
    }

    function flush() {
        clearTimeout(timer);
        timer = null;
        const c = cases[activeCase];
        if (!baseline || !user || !c || !c.pointer) return;
        const now = toChart(appState);
        const changes = diff(baseline, now);
        if (!Object.keys(changes).length) {
            // Beklerken gelen uzak değişiklik varsa şimdi göster
            if (c.chart) show(c.chart);
            return;
        }
        baseline = now;
        FB.updateDoc(chartRef(activeCase, c.pointer.current), { ...changes, ...stamp() }).catch(onError);
    }

    /* ---------- Bulut -> ekran ---------- */
    const signature = (s) => [s.hours, ...s.rowsPos.map(r => r.id), '|', ...s.rowsNeg.map(r => r.id)].join();

    function show(chart) {
        const next = fromChart(chart);
        const sameShape = baseline && signature(appState) === signature(next);
        applying = true;
        try {
            const el = document.activeElement;
            const inTable = el && el.closest && el.closest('#main-table');
            let focus = null;
            if (!sameShape && inTable && el.dataset.row !== undefined) {
                const row = (el.dataset.type === 'pos' ? appState.rowsPos : appState.rowsNeg)[el.dataset.row];
                focus = { id: row && row.id, type: el.dataset.type, hour: el.dataset.hour, text: el.value };
            }
            appState = next;
            fillForm();
            if (sameShape) {
                updateCells();
                updateHourHeaderRanges();
            } else {
                renderTable();
            }
            calculateAll();
            if (focus) restoreFocus(focus);
        } finally {
            applying = false;
        }
        baseline = toChart(appState);
        setLoading(false);
    }

    function updateCells() {
        [['pos', appState.rowsPos], ['neg', appState.rowsNeg]].forEach(([type, list]) => list.forEach((row, i) => {
            for (let h = 1; h <= appState.hours; h++) {
                const cell = $(`cell-${type}-${i}-${h}`);
                const manual = !!row.manualOverrides[h];
                if (cell && (!row.isAuto || manual)) {
                    const v = str(row.values[h]);
                    if (cell.value !== v) cell.value = v;
                }
                if (cell && row.isAuto) {
                    cell.classList.toggle('is-manual-override', manual);
                    if (manual) cell.classList.remove('is-auto-val');
                }
            }
            const name = document.querySelector(`.row-name-input[data-type="${type}"][data-row="${i}"]`);
            const text = displayRowName(row.name, row.key);
            if (name && name !== document.activeElement && name.value !== text) { name.value = text; autoSizeName(name); }
        }));
    }

    function restoreFocus(f) {
        const i = (f.type === 'pos' ? appState.rowsPos : appState.rowsNeg).findIndex(r => r.id === f.id);
        if (i < 0) return;
        const el = f.hour ? $(`cell-${f.type}-${i}-${f.hour}`)
            : document.querySelector(`.row-name-input[data-type="${f.type}"][data-row="${i}"]`);
        if (!el) return;
        if (!f.hour) el.value = f.text;   // henüz onaylanmamış satır adı kaybolmasın
        el.focus({ preventScroll: true });
        // İmleç başa düşerse "25"in ardından yazılan 0 "025" olur; değeri yeniden yazmak imleci sona alır
        const v = el.value;
        el.value = '';
        el.value = v;
    }

    /* index.html loadCase() ekip modunda bunu çağırır */
    function openCase() {
        baseline = null;
        const c = cases[activeCase];
        if (c && c.chart) {
            show(c.chart);
        } else {
            applying = true;
            try { appState = getInitialState(); fillForm(); renderTable(); calculateAll(); } finally { applying = false; }
            setLoading(true);
        }
        renderStatus();
    }

    function setLoading(state) {
        document.querySelectorAll('.sheet-container, .calc-drawer, .tb-add, #btn-export-png, .btn-print, .btn-clear')
            .forEach(el => { el.inert = state; el.classList.toggle('team-loading', state); });
    }

    function watchCase(n) {
        const c = cases[n] = { pointer: null, chart: null, meta: null, unsub: null };
        unsubs.push(() => c.unsub && c.unsub());
        unsubs.push(FB.onSnapshot(caseRef(n), (snap) => {
            if (!snap.exists()) {
                if (!snap.metadata.fromCache) createCase(n).catch(onError);
                return;
            }
            const old = c.pointer;
            const next = snap.data();
            if (old && old.current === next.current) { c.pointer = next; renderStatus(); return; }
            if (n === activeCase && old) flush();       // yazılmakta olan giriş eski çizelgeye ait
            c.pointer = next;
            c.chart = null;
            if (c.unsub) c.unsub();
            if (n === activeCase) openCase();
            if (old && next.updatedEmail !== user.email) toast(`${n}. VAKA, ${next.updatedBy} tarafından ${next.action === 'undo' ? 'önceki kayda döndürüldü' : 'yeniden başlatıldı'}.`);
            c.unsub = FB.onSnapshot(chartRef(n, next.current), { includeMetadataChanges: true }, (s) => {
                c.meta = s.metadata;
                if (s.exists()) {
                    c.chart = s.data();
                    // Yazılmakta olan giriş varsa önce o gönderilir; ardından yeni hal gelir
                    if (n === activeCase && !timer) show(c.chart);
                }
                renderStatus();
            }, onError);
        }, onError));
    }

    /* ---------- Vaka açma / temizleme / geri alma ---------- */
    const blankChart = () => toChart(getInitialState());

    function createCase(n) {
        const id = newId();
        return FB.runTransaction(db, async (tx) => {
            if ((await tx.get(caseRef(n))).exists()) return;
            tx.set(chartRef(n, id), { ...blankChart(), ...stamp() });
            tx.set(caseRef(n), { current: id, prev: null, action: 'create', ...stamp() });
        });
    }

    function requireOnline() {
        const c = cases[activeCase];
        if (navigator.onLine && c && c.pointer && c.meta && !c.meta.fromCache) return true;
        alert('Bu işlem bütün ekibi etkiler ve internet bağlantısı gerektirir. Bağlantı gelince tekrar deneyin.');
        return false;
    }

    async function replaceChart(n, chart, action) {
        const id = newId();
        const seen = cases[n].pointer.current;
        try {
            await FB.runTransaction(db, async (tx) => {
                const p = (await tx.get(caseRef(n))).data();
                if (p.current !== seen) throw new Error('Vaka bu sırada başka biri tarafından değiştirildi. Kontrol edip tekrar deneyin.');
                tx.set(chartRef(n, id), { ...chart, ...stamp() });
                tx.set(caseRef(n), { current: id, prev: p.current, action, ...stamp() });
                if (p.prev) tx.delete(chartRef(n, p.prev));   // yalnızca bir önceki kayıt saklanır
            });
        } catch (e) { alert('İşlem yapılamadı: ' + (e.message || e)); }
    }

    function clearCase() {
        if (!requireOnline()) return;
        const n = activeCase;
        if (!confirm(`${n}. VAKA BÜTÜN EKİP İÇİN temizlenecek. Satır yapısı ve diğer vakalar korunur; silinen kayda Ekip penceresinden bir kez dönülebilir. Onaylıyor musunuz?`)) return;
        flush();
        const chart = toChart(appState), blank = blankChart();
        Object.values(chart.rows).forEach(r => { r.values = {}; });
        ['startTime', 'kilo', 'aclikSuresi', 'sinif', 'calc'].forEach(k => { chart[k] = blank[k]; });
        return replaceChart(n, chart, 'clear');
    }

    async function undoClear() {
        if (!requireOnline()) return;
        const n = activeCase, seen = cases[n].pointer;
        if (!seen.prev || !confirm(`${n}. VAKA bütün ekip için bir önceki kayda döndürülecek; şu an ekranda olan kayıt onun yerine saklanacak. Onaylıyor musunuz?`)) return;
        flush();
        try {
            await FB.runTransaction(db, async (tx) => {
                const p = (await tx.get(caseRef(n))).data();
                if (p.current !== seen.current || p.prev !== seen.prev) throw new Error('Vaka bu sırada değişti.');
                tx.set(caseRef(n), { current: p.prev, prev: p.current, action: 'undo', ...stamp() });
            });
            closePanel();
        } catch (e) { alert('İşlem yapılamadı: ' + (e.message || e)); }
    }

    async function importLocal() {
        if (!requireOnline()) return;
        const n = activeCase;
        const saved = localStorage.getItem(caseStorageKey(n));
        if (!saved) { alert(`Bu cihazda kayıtlı bir ${n}. VAKA yok.`); return; }
        const local = migrateState(JSON.parse(saved));
        if (!confirm(`Bu cihazdaki ${n}. VAKA (kilo: ${local.kilo || '—'}, başlangıç: ${local.startTime || '—'}) ekipteki ${n}. VAKA'nın yerine geçecek. Onaylıyor musunuz?`)) return;
        flush();
        await replaceChart(n, toChart(local), 'import');
        closePanel();
    }

    /* ---------- Oturum ---------- */
    function loadSdk() {
        if (window.FB) return Promise.resolve();
        return new Promise((ok, fail) => {
            const s = document.createElement('script');
            s.src = 'firebase-sdk.min.js';
            s.onload = ok;
            s.onerror = () => fail(new Error('Firebase dosyası yüklenemedi.'));
            document.head.appendChild(s);
        });
    }

    /* Giriş penceresi dokunuşla aynı anda açılmalı, yoksa Safari engelleyebilir.
       Bu yüzden Firebase, düğmeye basılmadan önce (Ekip penceresi açılınca) hazırlanır. */
    let authReady = null;
    function startAuth(sessionOnly) {
        authReady = authReady || loadSdk().then(() => {
            auth = FB.initializeAuth(FB.initializeApp(cfg), {
                persistence: sessionOnly ? FB.browserSessionPersistence : [FB.indexedDBLocalPersistence, FB.browserLocalPersistence],
                popupRedirectResolver: FB.browserPopupRedirectResolver
            });
            if (cfg.emulator) FB.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
        }).catch(e => { authReady = null; throw e; });
        return authReady;
    }

    function startDb(trusted) {
        if (db) return;
        db = FB.initializeFirestore(auth.app, {
            localCache: trusted ? FB.persistentLocalCache({ tabManager: FB.persistentMultipleTabManager() }) : FB.memoryLocalCache()
        });
        if (cfg.emulator) FB.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    }

    function enter(u) {
        user = u;
        on = true;
        loadCase(activeCase);
        for (let n = 1; n <= CASE_COUNT; n++) watchCase(n);
        // Üye listesini yalnızca yönetici okuyabilir
        unsubs.push(FB.onSnapshot(FB.collection(db, 'members'), (s) => {
            isOwner = true;
            members = s.docs.map(d => d.id).sort();
            renderPanel();
        }, () => { isOwner = false; renderPanel(); }));
        FB.onAuthStateChanged(auth, (now) => { if (!now && !leaving) leave('Oturum kapandı.'); });
        renderStatus();
    }

    function finishSignIn(u, trusted) {
        startDb(trusted);
        saveState();   // cihazdaki vakanın son hali yerelde kalsın
        localStorage.setItem(TEAM_KEY, trusted ? '1' : 'oturum');
        enter(u);
        closePanel();
    }

    /* iPhone ana ekran uygulaması: SDK'nın açılır penceresi burada sessizce takılıyor.
       Bunun yerine aynı ekranda Google'a gidilir, kimlik belirteci adresin # kısmında döner. */
    const isIOSApp = () => navigator.standalone === true;
    const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

    async function redirectToGoogle(trusted) {
        const state = randomHex(), rawNonce = randomHex();
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawNonce));
        const nonce = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem(REDIRECT_KEY, JSON.stringify({ state, nonce, rawNonce, trusted, at: Date.now() }));
        saveState();
        location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
            client_id: cfg.googleClientId, redirect_uri: cfg.redirectUri, response_type: 'id_token',
            scope: 'openid email profile', prompt: 'select_account', state, nonce
        }));
    }

    /* Google'dan dönüldüyse yanıtı al ve belirteci adresten hemen sil */
    function takeRedirectResult() {
        const params = new URLSearchParams(location.hash.slice(1));
        if (!params.has('state') || !(params.has('id_token') || params.has('error'))) return null;
        history.replaceState(null, '', location.pathname + location.search);
        let sent = null;
        try { sent = JSON.parse(localStorage.getItem(REDIRECT_KEY)); } catch (e) {}
        localStorage.removeItem(REDIRECT_KEY);
        return { idToken: params.get('id_token'), error: params.get('error'), state: params.get('state'), sent };
    }

    async function completeRedirect(r) {
        if (r.error === 'access_denied') return;
        if (r.error) throw new Error(r.error);
        const { sent } = r;
        if (!sent || sent.state !== r.state || Date.now() - sent.at > 15 * 60 * 1000) throw new Error('Giriş isteği eşleşmedi veya süresi doldu. Tekrar deneyin.');
        const claims = JSON.parse(atob(r.idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (claims.nonce !== sent.nonce) throw new Error('Giriş yanıtı doğrulanamadı. Tekrar deneyin.');
        await startAuth(!sent.trusted);
        const credential = new FB.OAuthProvider('google.com').credential({ idToken: r.idToken, rawNonce: sent.rawNonce });
        const cred = await FB.signInWithCredential(auth, credential);
        finishSignIn(cred.user, sent.trusted);
    }

    async function signIn() {
        const trusted = $('team-trusted').checked;
        const btn = $('team-signin');
        if (isIOSApp() && cfg.googleClientId) {
            try { await redirectToGoogle(trusted); } catch (e) { alert('Giriş başlatılamadı: ' + (e.message || e)); }
            return;
        }
        btn.disabled = true;
        try {
            const provider = new FB.GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });
            // Beklenmez: SDK sıraya alır, araya giren bekleme pencereyi engelletebilir
            const persisted = FB.setPersistence(auth, trusted ? FB.indexedDBLocalPersistence : FB.browserSessionPersistence);
            const cred = await FB.signInWithPopup(auth, provider);
            await persisted;
            finishSignIn(cred.user, trusted);
        } catch (e) {
            if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') {
                alert('Giriş yapılamadı: ' + (e.code === 'auth/popup-blocked' ? 'tarayıcı giriş penceresini engelledi; açılır pencerelere izin verin.' : (e.message || e)));
            }
        } finally { btn.disabled = false; }
    }

    /* Ekip verisini cihazdan sil ve yerel moda dön */
    async function leave(message) {
        if (leaving) return;
        leaving = true;
        baseline = null;
        clearTimeout(timer);
        unsubs.forEach(f => f());
        localStorage.removeItem(TEAM_KEY);
        localStorage.setItem(WIPE_KEY, '1');
        try { await FB.signOut(auth); } catch (e) {}
        await wipe();
        if (message) alert(message);
        location.reload();
    }

    async function wipe() {
        try {
            await FB.terminate(db);
            await FB.clearIndexedDbPersistence(db);
            localStorage.removeItem(WIPE_KEY);
        } catch (e) { /* başka sekme açık: sonraki açılışta yeniden denenir */ }
    }

    function signOutClick() {
        flush();
        const pending = Object.values(cases).some(c => c.meta && c.meta.hasPendingWrites);
        const text = pending || !navigator.onLine
            ? 'DİKKAT: Henüz gönderilmemiş girişler olabilir; çıkarsanız kaybolur. Yine de çıkılsın mı?'
            : 'Ekipten çıkılsın mı? Ekip verileri bu cihazdan silinir, buluttaki kayıtlar kalır.';
        if (confirm(text)) leave();
    }

    function onError(e) {
        if (leaving) return;
        console.error(e);
        if (e.code === 'permission-denied') {
            leave(`${user.email} ekip listesinde değil veya yetkisi kaldırılmış. Yöneticiden e-postanızı eklemesini isteyin.`);
        } else if (e.code !== 'unavailable') {
            toast('Eşitleme hatası: ' + (e.message || e.code));
        }
    }

    /* ---------- Ekip penceresi ---------- */
    let members = [];

    async function addMember(ev) {
        ev.preventDefault();
        const input = $('team-email');
        const email = input.value.trim().toLowerCase();
        if (!email || email.includes('/')) return;
        try {
            await FB.setDoc(FB.doc(db, 'members', email), { addedAt: Date.now() });
            input.value = '';
        } catch (e) { alert('Eklenemedi: ' + (e.message || e)); }
    }

    async function removeMember(email) {
        if (!confirm(`${email} ekipten çıkarılsın mı?`)) return;
        try { await FB.deleteDoc(FB.doc(db, 'members', email)); } catch (e) { alert('Çıkarılamadı: ' + (e.message || e)); }
    }

    function renderPanel() {
        $('team-out').hidden = on;
        $('team-in').hidden = !on;
        $('team-owner').hidden = !isOwner;
        if (!on) return;
        const c = cases[activeCase];
        $('team-user').textContent = user.email;
        $('team-undo').hidden = !(c && c.pointer && c.pointer.prev);
        $('team-undo').textContent = `${activeCase}. VAKA: önceki kayda dön`;
        $('team-import').textContent = `Bu cihazdaki ${activeCase}. VAKA'yı ekibe aktar`;
        const list = $('team-members');
        list.replaceChildren(...members.map(m => {
            const li = document.createElement('li');
            const b = document.createElement('button');
            li.textContent = m;
            b.type = 'button';
            b.textContent = 'Çıkar';
            b.onclick = () => removeMember(m);
            li.appendChild(b);
            return li;
        }));
    }

    function openPanel() {
        renderPanel();
        $('team-modal').classList.add('open');
        if (on) return;
        const btn = $('team-signin');
        btn.disabled = !auth;
        startAuth(false).then(() => { btn.disabled = false; })
            .catch(() => { closePanel(); alert('Giriş hazırlanamadı. İnternet bağlantısını kontrol edip tekrar deneyin.'); });
    }
    const closePanel = () => $('team-modal').classList.remove('open');

    function renderStatus() {
        const btn = $('btn-team');
        const c = cases[activeCase];
        let cls = 'off', text = 'Ekip senkronizasyonu kapalı · Giriş yap';
        if (on) {
            const m = c && c.meta;
            const pending = Boolean(timer) || (m && m.hasPendingWrites);
            if (!m || !c.chart) {
                cls = 'busy';
                text = navigator.onLine ? 'Ekip verisi yükleniyor…' : 'Ekip verisi için internet bekleniyor…';
            } else if (!navigator.onLine || m.fromCache) {
                cls = 'offline';
                text = pending ? 'Çevrimdışı · bekleyen giriş var' : 'Çevrimdışı · ekibin yeni girişleri görünmez';
            } else if (pending) { cls = 'busy'; text = 'Gönderiliyor…'; }
            else { cls = 'ok'; text = 'Eşitlendi'; }
            if (c && c.chart && c.chart.updatedAt) {
                const d = new Date(c.chart.updatedAt);
                const today = d.toDateString() === new Date().toDateString();
                const t = d.toLocaleString('tr-TR', { ...(today ? {} : { day: '2-digit', month: '2-digit' }), hour: '2-digit', minute: '2-digit' });
                text += ` · Son: ${c.chart.updatedBy} ${t}`;
            }
        }
        btn.dataset.state = cls;
        $('team-status').textContent = text;
        if ($('team-modal').classList.contains('open')) renderPanel();
    }

    let toastTimer;
    function toast(text) {
        const el = $('team-toast');
        el.textContent = text;
        el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.hidden = true; }, 8000);
    }

    /* ---------- Açılış ---------- */
    async function init() {
        if (!cfg) return;
        $('btn-team').hidden = false;
        window.addEventListener('online', renderStatus);
        window.addEventListener('offline', renderStatus);
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
        renderStatus();
        const mode = localStorage.getItem(TEAM_KEY);
        if (redirectResult && !mode) {
            try { await completeRedirect(redirectResult); } catch (e) { alert('Giriş yapılamadı: ' + (e.message || e)); }
            return;
        }
        try {
            if (mode) {
                await startAuth(mode !== '1');
                startDb(mode === '1');
                await auth.authStateReady();
                if (auth.currentUser) enter(auth.currentUser);
                else {
                    on = false;
                    localStorage.removeItem(TEAM_KEY);
                    setLoading(false);
                    loadCase(activeCase);
                    renderStatus();
                    toast('Ekip oturumu kapalı. Şu an yalnızca bu cihazdaki vakaları görüyorsunuz.');
                }
            } else if (localStorage.getItem(WIPE_KEY)) {
                await startAuth(false);
                startDb(true);
                await wipe();
                db = null;
                location.reload();
            }
        } catch (e) {
            alert('Ekip senkronizasyonu başlatılamadı: ' + (e.message || e));
        }
    }

    const redirectResult = cfg ? takeRedirectResult() : null;
    // Oturum doğrulanana kadar cihazdaki vaka gösterilmesin
    if (cfg && localStorage.getItem(TEAM_KEY)) on = true;
    document.addEventListener('DOMContentLoaded', init);

    return {
        get on() { return on; },
        changed, flush, openCase, clearCase, undoClear, importLocal,
        openPanel, closePanel, signIn, signOutClick, addMember
    };
})();
