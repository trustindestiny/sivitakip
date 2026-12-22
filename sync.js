/* Oda senkronizasyonu (Cloud Firestore). Giriş yoktur: aynı odayı seçen herkes
 * aynı üç vakayı görür ve değiştirir.
 *
 * rooms/{oda}/cases/{1..3}          -> { current, prev, ... }  açık çizelgenin kimliği
 * rooms/{oda}/cases/{n}/charts/{id} -> çizelgenin kendisi; hücre hücre güncellenir
 *
 * "Temizle" yeni bir çizelge açar. Böylece çevrimdışı kalmış bir cihazın
 * önceki hastaya ait bekleyen girişleri yeni hastanın çizelgesine düşmez.
 *
 * index.html'deki genel değişken ve işlevleri kullanır: appState, activeCase,
 * CASE_COUNT, getInitialState, fillForm, renderTable, calculateAll, saveState.
 */
window.TeamSync = (() => {
    const cfg = window.SIVI_FIREBASE_CONFIG;
    const ROOM_KEY = 'siviTakipOda';
    const WIPE_KEY = 'siviTakipEkipSil';     // önbellek silme yarım kaldı
    const OLD_LOGIN_KEY = 'siviTakipEkip';   // kaldırılan Google girişinden kalan kayıt
    const BLOCKS = {
        A: { name: 'A BLOK', rooms: ['1', '2', '3', '4', '5', '6', '7', '13.1', '13.2'] },
        C: { name: 'C BLOK', rooms: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '15', '16', '17', '19', '20'] },
        D: { name: 'DİĞER', rooms: ['1', '2', '3'] }
    };
    const $ = (id) => document.getElementById(id);

    let on = false;          // oda modu açık mı
    let db;
    let room = null;         // 'A-13_1' gibi
    let baseline = null;     // açık vakanın son bilinen ortak hali
    let timer = null;        // bekleyen yerel değişiklik
    let applying = false;
    let leaving = false;
    let denied = false;
    let unsubs = [];
    let cases = {};          // n -> { pointer, chart, meta, unsub }

    const roomId = (block, no) => `${block}-${no.replace('.', '_')}`;
    const validRoom = (id) => Object.keys(BLOCKS).some(b => BLOCKS[b].rooms.some(no => roomId(b, no) === id));
    function roomName(id) {
        const no = id.slice(2).replace('_', '.');
        return id[0] === 'D' ? `DİĞER ${no}` : `${BLOCKS[id[0]].name} · ODA ${no}`;
    }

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
    const caseRef = (n) => FB.doc(db, 'rooms', room, 'cases', String(n));
    const chartRef = (n, id) => FB.doc(db, 'rooms', room, 'cases', String(n), 'charts', id);
    const device = newId();   // değişikliği bu ekranın mı yaptığını anlamak için
    const stamp = () => ({ device, updatedAt: Date.now() });

    function changed() {
        if (applying || !baseline) return;
        clearTimeout(timer);
        timer = setTimeout(flush, 400);
    }

    function flush() {
        clearTimeout(timer);
        timer = null;
        const c = cases[activeCase];
        if (!baseline || !c || !c.pointer) return;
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

    /* index.html loadCase() oda modunda bunu çağırır */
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
            if (old && next.device !== device) toast(`${n}. VAKA başka bir cihazdan ${next.action === 'undo' ? 'önceki kayda döndürüldü' : 'yeniden başlatıldı'}.`);
            c.unsub = FB.onSnapshot(chartRef(n, next.current), { includeMetadataChanges: true }, (s) => {
                c.meta = s.metadata;
                if (s.exists()) {
                    c.chart = s.data();
                    denied = false;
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
        // Referanslar baştan alınır; işlem sürerken oda değişirse yanlış odaya yazılmasın
        const id = newId(), pointer = caseRef(n), chart = chartRef(n, id);
        return FB.runTransaction(db, async (tx) => {
            if ((await tx.get(pointer)).exists()) return;
            tx.set(chart, { ...blankChart(), ...stamp() });
            tx.set(pointer, { current: id, prev: null, action: 'create', ...stamp() });
        });
    }

    function requireOnline() {
        const c = cases[activeCase];
        if (navigator.onLine && c && c.pointer && c.meta && !c.meta.fromCache) return true;
        alert('Bu işlem odadaki herkesi etkiler ve internet bağlantısı gerektirir. Bağlantı gelince tekrar deneyin.');
        return false;
    }

    async function replaceChart(n, chart, action) {
        const id = newId();
        const seen = cases[n].pointer, pointer = caseRef(n), next = chartRef(n, id);
        const oldest = seen.prev ? chartRef(n, seen.prev) : null;
        try {
            await FB.runTransaction(db, async (tx) => {
                const p = (await tx.get(pointer)).data();
                if (p.current !== seen.current || p.prev !== seen.prev) throw new Error('Vaka bu sırada başka biri tarafından değiştirildi. Kontrol edip tekrar deneyin.');
                tx.set(next, { ...chart, ...stamp() });
                tx.set(pointer, { current: id, prev: p.current, action, ...stamp() });
                if (oldest) tx.delete(oldest);   // yalnızca bir önceki kayıt saklanır
            });
        } catch (e) { alert('İşlem yapılamadı: ' + (e.message || e)); }
    }

    function clearCase() {
        if (!requireOnline()) return;
        const n = activeCase;
        if (!confirm(`${roomName(room)} — ${n}. VAKA HERKES İÇİN temizlenecek. Satır yapısı ve diğer vakalar korunur; silinen kayda Oda penceresinden bir kez dönülebilir. Onaylıyor musunuz?`)) return;
        flush();
        const chart = toChart(appState), blank = blankChart();
        Object.values(chart.rows).forEach(r => { r.values = {}; });
        ['startTime', 'kilo', 'aclikSuresi', 'sinif', 'calc'].forEach(k => { chart[k] = blank[k]; });
        return replaceChart(n, chart, 'clear');
    }

    async function undoClear() {
        if (!requireOnline()) return;
        const n = activeCase, seen = cases[n].pointer, pointer = caseRef(n);
        if (!seen.prev || !confirm(`${roomName(room)} — ${n}. VAKA herkes için bir önceki kayda döndürülecek; şu an ekranda olan kayıt onun yerine saklanacak. Onaylıyor musunuz?`)) return;
        flush();
        try {
            await FB.runTransaction(db, async (tx) => {
                const p = (await tx.get(pointer)).data();
                if (p.current !== seen.current || p.prev !== seen.prev) throw new Error('Vaka bu sırada değişti.');
                tx.set(pointer, { current: p.prev, prev: p.current, action: 'undo', ...stamp() });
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
        if (!confirm(`Bu cihazdaki ${n}. VAKA (kilo: ${local.kilo || '—'}, başlangıç: ${local.startTime || '—'}) ${roomName(room)} — ${n}. VAKA'nın yerine geçecek. Onaylıyor musunuz?`)) return;
        flush();
        await replaceChart(n, toChart(local), 'import');
        closePanel();
    }

    /* ---------- Oturum ---------- */
    /* Tek yükleme paylaşılır: ikinci kopya window.FB'yi değiştirip açık bağlantıyı bozar */
    let sdk = null;
    function loadSdk() {
        sdk = sdk || new Promise((ok, fail) => {
            const el = document.createElement('script');
            el.src = 'firebase-sdk.min.js';
            el.onload = ok;
            el.onerror = () => { sdk = null; fail(new Error('Firebase dosyası yüklenemedi.')); };
            document.head.appendChild(el);
        });
        return sdk;
    }

    function startDb() {
        if (db) return;
        db = FB.initializeFirestore(FB.initializeApp(cfg), {
            localCache: FB.persistentLocalCache({ tabManager: FB.persistentMultipleTabManager() })
        });
        if (cfg.emulator) FB.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    }

    function unwatch() {
        unsubs.forEach(f => f());
        unsubs = [];
        cases = {};
        baseline = null;
    }

    async function enterRoom(id) {
        try {
            await loadSdk();
            startDb();
        } catch (e) {
            alert('Oda açılamadı: ' + (e.message || e));
            return;
        }
        if (document.activeElement) document.activeElement.blur();
        if (on) flush(); else saveState();   // önceki odanın / cihazın son hali kaydedilsin
        unwatch();
        room = id;
        on = true;
        localStorage.setItem(ROOM_KEY, id);
        loadCase(activeCase);
        for (let n = 1; n <= CASE_COUNT; n++) watchCase(n);
        renderStatus();
    }

    function pickRoom(id) {
        closePanel();
        if (id !== room && !$('btn-export-png').disabled) enterRoom(id);
    }

    /* Oda verisini cihazdan sil ve yerel moda dön */
    async function leave(message) {
        if (leaving) return;
        leaving = true;
        clearTimeout(timer);
        unwatch();
        localStorage.removeItem(ROOM_KEY);
        localStorage.setItem(WIPE_KEY, '1');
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

    function leaveClick() {
        flush();
        const pending = Object.values(cases).some(c => c.meta && c.meta.hasPendingWrites);
        const text = pending || !navigator.onLine
            ? 'DİKKAT: Henüz gönderilmemiş girişler olabilir; çıkarsanız kaybolur. Yine de çıkılsın mı?'
            : 'Odadan çıkılsın mı? Oda verileri bu cihazdan silinir, ortak kayıt kalır.';
        if (confirm(text)) leave();
    }

    function onError(e) {
        if (leaving) return;
        console.error(e);
        if (e.code === 'permission-denied') {
            toast('Firebase bu işleme izin vermedi; değişiklik ortak kayda yazılmadı.');
            denied = true;
            renderStatus();
        } else if (e.code !== 'unavailable') {
            toast('Eşitleme hatası: ' + (e.message || e.code));
        }
    }

    /* ---------- Oda penceresi ---------- */
    let block = null;

    function showBlock(b) { block = b; renderPanel(); }

    function renderPanel() {
        const button = (text, active, onclick) => {
            const el = document.createElement('button');
            el.type = 'button';
            el.textContent = text;
            el.classList.toggle('active', active);
            el.setAttribute('aria-pressed', String(active));
            el.onclick = onclick;
            return el;
        };
        $('room-blocks').replaceChildren(...Object.keys(BLOCKS).map(b => button(BLOCKS[b].name, b === block, () => showBlock(b))));
        $('room-list').replaceChildren(...(block ? BLOCKS[block].rooms : []).map(no => {
            const id = roomId(block, no);
            return button(block === 'D' ? `DİĞER ${no}` : no, id === room, () => pickRoom(id));
        }));
        $('team-in').hidden = !on;
        if (!on) return;
        const c = cases[activeCase];
        $('team-undo').hidden = !(c && c.pointer && c.pointer.prev);
        $('team-undo').textContent = `${activeCase}. VAKA: önceki kayda dön`;
        $('team-import').textContent = `Bu cihazdaki ${activeCase}. VAKA'yı odaya aktar`;
    }

    function openPanel() {
        block = room ? room[0] : block;
        renderPanel();
        $('team-modal').classList.add('open');
        loadSdk().catch(() => {});
    }
    const closePanel = () => $('team-modal').classList.remove('open');

    function renderStatus() {
        const btn = $('btn-team');
        const c = cases[activeCase];
        let cls = 'off', text = 'Oda seçilmedi · yalnızca bu cihazda';
        if (on) {
            const m = c && c.meta;
            const pending = Boolean(timer) || (m && m.hasPendingWrites);
            if (denied) {
                cls = 'offline';
                text = 'Ortak kayda erişilemiyor';
            } else if (!m || !c.chart) {
                cls = 'busy';
                text = navigator.onLine ? 'Oda verisi yükleniyor…' : 'Oda verisi için internet bekleniyor…';
            } else if (!navigator.onLine || m.fromCache) {
                cls = 'offline';
                text = pending ? 'Çevrimdışı · bekleyen giriş var' : 'Çevrimdışı · yeni girişler görünmez';
            } else if (pending) { cls = 'busy'; text = 'Gönderiliyor…'; }
            else { cls = 'ok'; text = 'Eşitlendi'; }
            if (c && c.chart && c.chart.updatedAt) {
                const d = new Date(c.chart.updatedAt);
                const today = d.toDateString() === new Date().toDateString();
                const t = d.toLocaleString('tr-TR', { ...(today ? {} : { day: '2-digit', month: '2-digit' }), hour: '2-digit', minute: '2-digit' });
                text += ` · Son: ${t}`;
            }
            text = `${roomName(room)} · ${text}`;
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
        const saved = localStorage.getItem(ROOM_KEY);
        try {
            if (on) {
                await enterRoom(saved);
            } else if ((localStorage.getItem(WIPE_KEY) || localStorage.getItem(OLD_LOGIN_KEY)) && !sessionStorage.getItem(WIPE_KEY)) {
                // Eski Google oturumundan veya yarım kalmış çıkıştan kalan verileri temizle
                sessionStorage.setItem(WIPE_KEY, '1');   // sekme başına bir kez; başka sekme engellerse döngüye girmesin
                localStorage.removeItem(OLD_LOGIN_KEY);
                localStorage.setItem(WIPE_KEY, '1');
                indexedDB.deleteDatabase('firebaseLocalStorageDb');
                await loadSdk();
                startDb();
                await wipe();
                location.reload();   // kapatılan bağlantı aynı sayfada yeniden kullanılamaz
            }
        } catch (e) {
            alert('Oda senkronizasyonu başlatılamadı: ' + (e.message || e));
        }
    }

    // Oda yüklenene kadar cihazdaki vaka gösterilmesin
    if (cfg && validRoom(localStorage.getItem(ROOM_KEY) || '')) { on = true; room = localStorage.getItem(ROOM_KEY); }
    document.addEventListener('DOMContentLoaded', init);

    return {
        get on() { return on; },
        get roomName() { return on ? roomName(room) : ''; },
        get fileTag() { return on ? room.replace('_', '.') + '-' : ''; },
        changed, flush, openCase, clearCase, undoClear, importLocal, openPanel, closePanel, leaveClick
    };
})();
