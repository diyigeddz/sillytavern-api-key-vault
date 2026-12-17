(() => {
    'use strict';

    const EXTENSION_ID = 'api-key-vault';
    const STORAGE_KEY = 'sillytavern-api-key-vault-v1';
    const THEME_KEY = 'sillytavern-api-key-vault-theme';
    const BACKUP_TYPE = 'sillytavern-api-key-vault';
    const URL_SELECTORS = [
        '#custom_api_url_text',
        '#custom_api_url',
        'input[name="custom_api_url"]',
        'input[data-setting="custom_url"]',
    ];
    const KEY_SELECTORS = [
        '#api_key_custom',
        '#custom_api_key',
        'input[name="api_key_custom"]',
        'input[data-secret-key="api_key_custom"]',
    ];

    let storedSnapshot;
    let state = loadState();
    let supplement = null;
    const marked = new Set();
    let ui = {};
    let expandedChannelId = null;
    let editingChannelId = null;
    let editingKeyId = null;
    let editingKeyChannelId = null;
    let launcherObserver = null;
    let launcherTimer = null;
    let searchTimer = null;
    let undoTimer = null;

    function makeId(prefix) {
        if (globalThis.crypto?.randomUUID) return `${prefix}-${globalThis.crypto.randomUUID()}`;
        return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }

    function loadState() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            const data = raw === null ? { channels: [] } : JSON.parse(raw);
            const validKey = k => k && typeof k.value === 'string';
            if (!Array.isArray(data.channels) || Number(data.version) > 3 ||
                !data.channels.every(c => c && Array.isArray(c.keys) && c.keys.every(validKey)) ||
                (data.pending !== undefined && !(Array.isArray(data.pending) && data.pending.every(validKey)))) {
                throw new Error('Unknown vault format');
            }
            const result = {
                ...data, version: 3, channels: data.channels.map(normalizeChannel),
                pending: (data.pending || []).map(normalizeKey),
            };
            storedSnapshot = raw;
            return result;
        } catch {
            storedSnapshot = undefined;
            return { version: 3, channels: [], pending: [] };
        }
    }

    function cycleOf(raw, day) {
        if (['daily', 'once', 'none', 'monthly'].includes(raw?.cycle)) return raw.cycle;
        return day ? 'monthly' : 'none';
    }

    function settingsOf(raw) {
        const n = Number(raw?.refreshDay);
        const day = Number.isInteger(n) && n >= 1 && n <= 31 ? n : null;
        const cycle = cycleOf(raw, day);
        return {
            cycle,
            refreshDay: cycle === 'monthly' ? day || 1 : null,
            grant: String(raw?.grant ?? '').slice(0, 80),
        };
    }

    function normalizeChannel(raw) {
        const now = new Date().toISOString();
        const keys = Array.isArray(raw?.keys) ? raw.keys.map(normalizeKey) : [];
        const legacyBalance = normalizeBalance(raw?.balance);
        if (keys.length && legacyBalance.status !== 'idle' && keys.every(key => key.balance.status === 'idle')) {
            keys[0].balance = legacyBalance;
        }
        return {
            ...raw,
            pinned: raw?.pinned === true,
            lastAdded: raw?.lastAdded || keys.reduce((time, k) => k.createdAt > time ? k.createdAt : time, '') || raw?.createdAt || now,
            defaults: settingsOf(raw?.defaults),
            id: typeof raw?.id === 'string' ? raw.id : makeId('channel'),
            name: String(raw?.name || '未命名渠道').slice(0, 100),
            url: String(raw?.url || '').trim(),
            source: String(raw?.source || '').slice(0, 80),
            tags: Array.isArray(raw?.tags) ? raw.tags.map(tag => String(tag).trim()).filter(Boolean).slice(0, 30) : [],
            notes: String(raw?.notes || '').slice(0, 3000),
            status: raw?.status === 'invalid' ? 'invalid' : 'active',
            keys,
            createdAt: raw?.createdAt || now,
            updatedAt: raw?.updatedAt || now,
        };
    }

    function normalizeKey(raw) {
        const now = new Date().toISOString();
        return {
            ...raw,
            id: typeof raw?.id === 'string' ? raw.id : makeId('key'),
            name: String(raw?.name || '未命名 Key').slice(0, 100),
            value: String(raw?.value || ''),
            status: raw?.status === 'invalid' ? 'invalid' : 'active',
            ...settingsOf(raw),
            expiresAt: /^\d{4}-\d{2}-\d{2}$/.test(String(raw?.expiresAt || '')) ? String(raw.expiresAt) : '',
            notes: String(raw?.notes || '').slice(0, 1000),
            balance: normalizeBalance(raw?.balance),
            createdAt: raw?.createdAt || now,
            updatedAt: raw?.updatedAt || now,
        };
    }

    function normalizeBalance(raw) {
        return {
            status: ['ok', 'loading', 'unsupported', 'error'].includes(raw?.status) ? raw.status : 'idle',
            text: String(raw?.text || ''),
            detail: String(raw?.detail || ''),
            checkedAt: raw?.checkedAt || '',
        };
    }

    function saveState() {
        let error = '保存失败，请检查浏览器本地存储空间';
        try {
            if (storedSnapshot === undefined || localStorage.getItem(STORAGE_KEY) !== storedSnapshot) {
                error = '本地数据已变化或无法读取，已停止写入，请重新打开仓库';
            } else {
                const next = JSON.stringify(state);
                localStorage.setItem(STORAGE_KEY, next);
                storedSnapshot = next;
                return true;
            }
        } catch {
            // Keep the last successful local snapshot intact.
        }
        state = loadState();
        if (ui.list) showView('list');
        toast(error, 'error');
        return false;
    }

    function loadTheme() {
        try {
            return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
        } catch {
            return 'light';
        }
    }

    function applyTheme(sheet, button, theme) {
        const isDark = theme === 'dark';
        sheet.dataset.akvTheme = isDark ? 'dark' : 'light';
        button.textContent = isDark ? '☀' : '☾';
        button.title = isDark ? '切换到日间模式' : '切换到夜间模式';
        button.setAttribute('aria-label', button.title);
    }

    function createElement(tag, className, text) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    }

    function makeButton(text, label, className, type = 'button') {
        const button = createElement('button', className, text);
        button.type = type;
        button.title = label;
        button.setAttribute('aria-label', label);
        return button;
    }

    function toast(message, kind = 'ok') {
        const node = createElement('div', `akv-toast akv-toast-${kind}`, message);
        (ui.overlay?.open ? ui.overlay : document.body).appendChild(node);
        requestAnimationFrame(() => node.classList.add('is-visible'));
        setTimeout(() => {
            node.classList.remove('is-visible');
            setTimeout(() => node.remove(), 220);
        }, 2100);
    }

    // Match whole endpoints, keeping path case, non-default ports and query parameters.
    function endpoint(value) {
        if (!/^https?:\/\/[^\s\\]+$/i.test(value)) return '';
        try {
            const url = new URL(value);
            if (url.username || url.password || value.includes('#')) return '';
            return url.origin + url.pathname.replace(/\/$/, '') + url.search;
        } catch {
            return '';
        }
    }

    function usableKey(value) {
        return value && !/[\s\u0000-\u001f]/.test(value) &&
            !/[*•●…]|\.{3}|^x{6,}$|^\[?redacted\]?$|^undefined$|^null$/i.test(value);
    }

    function parseEntry(raw) {
        const values = [];
        let url = '';
        // Accept plain lines and common URL / Key labels. Never discard an unparsed line.
        for (let line of raw.split(/\r?\n/)) {
            line = line.trim();
            if (!line) continue;
            line = line.replace(/^(?:base[ _-]?url|url|接口地址|地址|api[ _-]?key|key|密钥|authorization)\s*[:：=]\s*/i, '')
                .replace(/^Bearer\s+/i, '');
            const match = line.match(/^https?:\/\/\S+/i);
            if (match) {
                if (!endpoint(match[0])) throw Error('请检查 URL，需以 http:// 或 https:// 开头');
                if (url && endpoint(url) !== endpoint(match[0])) throw Error('一次只收一个地址，请把不同站点分开保存');
                url = match[0];
                line = line.slice(url.length).trim().replace(/^(?:api[ _-]?key|key|密钥)\s*[:：=]\s*/i, '');
                if (!line) continue;
            }
            if (!usableKey(line) || line.includes('://') || /^https?:/i.test(line)) {
                throw Error('请检查内容，每行放一把完整 Key，URL 可单独一行');
            }
            values.push(line);
        }
        if (!url && !values.length) throw Error('先粘贴 URL 或 Key');
        return { url, values };
    }

    function resolveTarget(url, fixed) {
        if (fixed) {
            const target = findChannel(fixed);
            if (!target) throw Error('找不到这个渠道，请重新选择');
            if (url && endpoint(url) !== endpoint(target.url)) throw Error('地址和所选渠道不同，请检查后再存');
            return target;
        }
        if (!url) return null;
        const id = endpoint(url);
        if (!id) throw Error('请检查 URL，需以 http:// 或 https:// 开头');
        const matches = state.channels.filter(c => endpoint(c.url) === id);
        if (matches.length > 1) throw Error('有多个同地址渠道，请点目标渠道旁的 ＋ 或直接选择渠道');
        return matches[0] || normalizeChannel({ url, name: new URL(url).host });
    }

    function nextNumber(keys) {
        return keys.reduce((max, k) => {
            const n = Number(/^Key (\d+)$/.exec(k.name)?.[1]);
            return Number.isSafeInteger(n) && n < 1e9 ? Math.max(max, n) : max;
        }, keys.length) + 1;
    }

    function collect({ url, values }, fixed = '', moving = false) {
        const target = resolveTarget(url, fixed);
        if (fixed && !values.length) throw Error('请粘贴要补充的 Key');
        if (moving && !target) throw Error('请选择渠道或输入 URL');
        const isNew = target && !state.channels.includes(target);
        const keys = target ? target.keys : state.pending;
        const seen = new Set(keys.map(k => k.value));
        let number = nextNumber(keys);
        const now = new Date().toISOString();
        const additions = [];
        for (const value of values) {
            if (seen.has(value)) continue;
            seen.add(value);
            additions.push(normalizeKey({
                ...target?.defaults, name: 'Key ' + number++, value, createdAt: now, updatedAt: now,
            }));
        }
        if (isNew) state.channels.push(target);
        if (additions.length) {
            for (const item of additions) keys.push(item);
            if (target) target.lastAdded = target.updatedAt = now;
        }
        if (moving) {
            // Remove only explicitly selected entries already represented at the destination.
            state.pending = state.pending.filter(k => !marked.has(k.id) || !seen.has(k.value));
        }
        if ((isNew || additions.length || moving) && !saveState()) return false;
        const skipped = values.length - additions.length;
        const label = target?.name || '待整理';
        const result = values.length ? '新增 ' + additions.length + ' 把' : isNew ? '渠道已创建' : '渠道已存在';
        toast(label + ' · ' + result + (skipped ? ' · 跳过 ' + skipped + ' 把重复' : ''));
        return true;
    }

    function saveEntry(entry, fixed) {
        try {
            if (!collect(entry, fixed)) return false;
            if (!fixed) {
                ui.search.value = '';
                ui.filter.value = 'all';
            }
            renderList();
            return true;
        } catch (error) {
            toast(error.message, 'error');
            return false;
        }
    }

    function buildCapture(channel = null) {
        const box = createElement('section', 'akv-capture');
        const input = createElement('textarea', 'akv-textarea akv-paste');
        input.placeholder = channel ? '粘贴新 Key，每行一把' : '粘贴 URL 或 Key，可分行批量保存';
        input.setAttribute('aria-label', input.placeholder);
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.autocapitalize = 'off';
        input.setAttribute('autocorrect', 'off');
        input.rows = 2;
        const row = createElement('div', 'akv-row');
        const hint = createElement('span', 'akv-hint');
        const save = makeButton('保存', '保存粘贴内容', 'akv-button akv-accent');
        const fixed = channel?.id || '';
        function update() {
            const raw = input.value.trim();
            save.disabled = !raw;
            hint.classList.remove('akv-alert');
            hint.textContent = channel ? '补充至 ' + channel.name : '';
            if (!raw) return;
            try {
                const entry = parseEntry(raw);
                const target = resolveTarget(entry.url, fixed);
                hint.textContent = (target?.name || '待整理') + ' · ' +
                    (entry.values.length ? entry.values.length + ' 把' : '仅地址');
            } catch (error) {
                hint.classList.add('akv-alert');
                hint.textContent = error.message;
            }
        }
        if (channel) {
            const close = makeButton('完成', '收起补充栏', 'akv-button');
            close.onclick = () => dismissSupplement();
            row.append(close);
        } else {
            const current = makeButton('收藏当前', '读取酒馆自定义 URL 和明文 Key 并保存', 'akv-button akv-url-fill');
            current.onclick = () => {
                const url = readPageValue(URL_SELECTORS).trim();
                const value = readPageValue(KEY_SELECTORS).trim();
                if (!url || !usableKey(value) || !endpoint(url)) {
                    if (!input.value.trim() && endpoint(url)) {
                        input.value = url + '\n';
                        update();
                    }
                    toast(!endpoint(url) ? '没读到有效的自定义 URL，请手动粘贴' : '只读到地址，请补上完整 Key 再保存', 'info');
                    return;
                }
                saveEntry({ url, values: [value] }, '');
            };
            row.append(current);
        }
        row.append(hint, save);
        box.append(input, row);
        input.addEventListener('input', update);
        save.onclick = () => {
            try {
                if (!saveEntry(parseEntry(input.value), fixed)) return;
                input.value = '';
                update();
                if (fixed) box.scrollIntoView({ block: 'nearest' });
            } catch (error) {
                toast(error.message, 'error');
            }
        };
        update();
        return { box, input, update, fixed };
    }

    function dismissSupplement() {
        if (!supplement) return true;
        if (supplement.input.value.trim() && !window.confirm('放弃这次还没保存的 Key？')) return false;
        supplement.box.remove();
        supplement = null;
        return true;
    }

    function openSupplement(channel, card) {
        if (supplement?.fixed !== channel.id) {
            if (!dismissSupplement()) return;
            supplement = buildCapture(channel);
        }
        card.querySelector('.akv-channel-head').after(supplement.box);
        supplement.box.scrollIntoView({ block: 'nearest' });
        supplement.input.focus({ preventScroll: true });
    }

    function sortedChannels() {
        return [...state.channels].sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
            Number(a.status === 'invalid') - Number(b.status === 'invalid') ||
            String(b.lastAdded).localeCompare(String(a.lastAdded)));
    }

    function buildPending() {
        const panel = createElement('section', 'akv-pending');
        const bar = createElement('div', 'akv-row');
        const back = makeButton('‹ 返回', '返回密钥仓库', 'akv-button');
        const count = createElement('strong', 'akv-hint');
        const all = makeButton('全选', '全选或取消全选', 'akv-button');
        const remove = makeButton('删除', '删除选中的暂存 Key', 'akv-button akv-danger');
        bar.append(back, count, all, remove);
        const rows = createElement('div', 'akv-pending-list');
        const controls = createElement('div', 'akv-pending-controls');
        const destination = createElement('select', 'akv-input');
        destination.setAttribute('aria-label', '移入渠道');
        const url = makeInput('输入新站或已有渠道的 URL', 10000);
        url.type = 'url';
        url.hidden = true;
        const move = makeButton('移入', '将选中的 Key 移入渠道', 'akv-button akv-accent');
        controls.append(destination, move, url);
        panel.append(bar, rows, controls);
        back.onclick = () => showView('list');
        destination.onchange = () => {
            url.hidden = destination.value !== 'new';
            if (!url.hidden) url.focus();
        };
        function sync() {
            count.textContent = '待整理 ' + marked.size + '/' + state.pending.length;
            all.textContent = marked.size === state.pending.length ? '取消全选' : '全选';
            move.disabled = remove.disabled = !marked.size;
            for (const row of rows.children) {
                const checked = marked.has(row.dataset.keyId);
                row.setAttribute('aria-pressed', String(checked));
                row.firstChild.textContent = checked ? '✓' : '○';
            }
        }
        function item(key) {
            const row = makeButton('', '选择 ' + key.name, 'akv-pending-item');
            row.dataset.keyId = key.id;
            const stamp = createElement('span', 'akv-stamp', key.name + ' · ' + formatShortDate(key.createdAt));
            const value = createElement('span', 'akv-plain', key.value);
            row.append(createElement('span', 'akv-check'), stamp, value);
            let timer, x, y, held = false;
            const cancel = () => clearTimeout(timer);
            row.onpointerdown = e => {
                if (!e.isPrimary || e.button !== 0) return;
                held = false;
                x = e.clientX;
                y = e.clientY;
                cancel();
                timer = setTimeout(() => {
                    held = true;
                    marked.add(key.id);
                    sync();
                }, 320);
            };
            row.onpointermove = e => {
                if (Math.hypot(e.clientX - x, e.clientY - y) > 9) cancel();
            };
            row.onpointerup = row.onpointerleave = row.onpointercancel = cancel;
            row.oncontextmenu = e => e.preventDefault();
            row.onclick = e => {
                if (held && e.detail) { held = false; return; }
                if (marked.has(key.id)) marked.delete(key.id);
                else marked.add(key.id);
                sync();
            };
            return row;
        }
        function refresh() {
            marked.clear();
            destination.replaceChildren(new Option('选择已有渠道…', ''), new Option('＋ 输入 URL', 'new'));
            for (const channel of sortedChannels()) {
                destination.append(new Option(channel.name + ' · ' + channel.url, 'id:' + channel.id));
            }
            destination.value = state.channels.length ? '' : 'new';
            url.hidden = !!state.channels.length;
            url.value = '';
            rows.replaceChildren(...state.pending.slice().reverse().map(item));
            rows.scrollTop = 0;
            sync();
        }
        all.onclick = () => {
            if (marked.size === state.pending.length) marked.clear();
            else for (const k of state.pending) marked.add(k.id);
            sync();
        };
        remove.onclick = () => {
            if (!marked.size || !window.confirm('确定删除选中的 ' + marked.size + ' 把暂存 Key？')) return;
            state.pending = state.pending.filter(k => !marked.has(k.id));
            const saved = saveState();
            if (!saved || !state.pending.length) showView('list');
            else refresh();
        };
        move.onclick = () => {
            const values = state.pending.filter(k => marked.has(k.id)).map(k => k.value);
            if (!values.length) return;
            const fixed = destination.value.startsWith('id:') ? destination.value.slice(3) : '';
            const address = destination.value === 'new' ? url.value.trim() : '';
            try {
                if (!collect({ url: address, values }, fixed, true)) return;
                ui.search.value = '';
                ui.filter.value = 'all';
                if (!state.pending.length) showView('list');
                else refresh();
            } catch (error) {
                toast(error.message, 'error');
            }
        };
        return { panel, refresh };
    }

    function buildDefaults() {
        const wrap = createElement('div', 'akv-defaults');
        const cycle = createElement('select', 'akv-input');
        cycle.append(new Option('不设置', 'none'), new Option('每日', 'daily'),
            new Option('每月', 'monthly'), new Option('一次性', 'once'));
        const day = makeInput('1–31', 2);
        day.type = 'number';
        day.min = '1';
        day.max = '31';
        const dayField = makeField('每月几号', day);
        function sync() {
            day.disabled = dayField.hidden = cycle.value !== 'monthly';
            day.required = !day.disabled;
            if (!day.disabled && !day.value) day.value = '1';
        }
        cycle.onchange = sync;
        const grant = makeInput('如 50 credits', 80);
        wrap.append(makeField('刷新周期', cycle), dayField, makeField('赠送额度', grant));
        return {
            wrap,
            set(data) {
                const config = settingsOf(data);
                cycle.value = config.cycle;
                day.value = config.refreshDay || '';
                grant.value = config.grant;
                sync();
            },
            get() {
                return settingsOf({ cycle: cycle.value, refreshDay: day.value, grant: grant.value.trim() });
            },
        };
    }

    function tagChooser(input) {
        const group = createElement('div', 'akv-choices');
        function refresh() {
            const active = parseTags(input.value);
            const options = new Set(['4C', 'Gemini', 'Claude', 'GPT', 'DeepSeek', 'Kimi',
                ...active, ...state.channels.flatMap(c => c.tags)]);
            group.replaceChildren();
            for (const tag of [...options].slice(0, 18)) {
                const button = makeButton(tag, tag, 'akv-button');
                button.setAttribute('aria-pressed', String(active.includes(tag)));
                button.onclick = () => {
                    const next = active.includes(tag) ? active.filter(t => t !== tag) : [...active, tag];
                    if (next.length > 30) return toast('最多 30 个标签', 'info');
                    input.value = next.join(', ');
                    refresh();
                };
                group.append(button);
            }
        }
        input.oninput = refresh;
        return { group, refresh };
    }

    function buildUi() {
        if (document.querySelector('#akv-overlay')) return;

        const overlay = createElement('dialog', 'akv-overlay');
        overlay.id = 'akv-overlay';
        overlay.setAttribute('aria-hidden', 'true');

        const sheet = createElement('section', 'akv-sheet');
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-label', 'API 密钥仓库');

        const handle = createElement('div', 'akv-drag-handle');
        const header = createElement('header', 'akv-header');
        const titleWrap = createElement('div', 'akv-title-wrap');
        const title = createElement('h2', 'akv-title', '密钥仓库');
        const count = createElement('span', 'akv-count', '0 个渠道');
        const undo = makeButton('↶ 撤销', '撤销状态修改', 'akv-button akv-undo');
        undo.hidden = true;
        titleWrap.append(title, count, undo);

        const headerActions = createElement('div', 'akv-header-actions');
        const home = buildCapture();
        const inbox = buildPending();
        const pendingButton = makeButton('待整理', '整理暂存的 Key', 'akv-button akv-inbox');
        const channelDefaults = buildDefaults();
        const keyDefaults = buildDefaults();
        const themeButton = makeButton('☾', '切换到夜间模式', 'akv-icon-button akv-theme-button');
        applyTheme(sheet, themeButton, loadTheme());
        const menuWrap = createElement('div', 'akv-menu-wrap');
        const menuButton = makeButton('⋯', '更多操作', 'akv-icon-button akv-more-button');
        const menu = createElement('div', 'akv-menu');
        menu.hidden = true;
        const refreshAllButton = makeButton('刷新全部额度', '刷新全部额度', 'akv-menu-item');
        const importButton = makeButton('导入备份', '导入备份', 'akv-menu-item');
        const exportButton = makeButton('导出明文备份', '导出明文备份', 'akv-menu-item');
        menu.append(refreshAllButton, importButton, exportButton);
        menuWrap.append(menuButton, menu);
        const closeButton = makeButton('×', '关闭', 'akv-icon-button');
        headerActions.append(themeButton, menuWrap, closeButton);
        header.append(titleWrap, headerActions);

        const toolbar = createElement('div', 'akv-toolbar');
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'akv-search';
        search.placeholder = '搜索渠道、来源、模型或备注…';
        search.setAttribute('aria-label', '搜索密钥仓库');
        const filter = document.createElement('select');
        filter.className = 'akv-filter';
        filter.setAttribute('aria-label', '状态筛选');
        filter.append(new Option('全部', 'all'), new Option('正常', 'active'), new Option('失效', 'invalid'), new Option('有到期', 'expiring'));
        toolbar.append(search, filter);

        const main = createElement('main', 'akv-main');
        const list = createElement('div', 'akv-list');
        const cards = createElement('div', 'akv-cards');
        list.append(home.box, pendingButton, cards);

        const channelEditor = createElement('form', 'akv-editor');
        channelEditor.hidden = true;
        const channelEditorTitle = createElement('div', 'akv-editor-title', '编辑渠道');
        const channelName = makeInput('渠道名称，例如：Vaaya', 100);
        const channelUrl = makeInput('基础 URL，例如：https://example.com/v1', 10000);
        channelUrl.type = 'url';
        const channelSource = makeInput('来源分类，例如：小克、自建、打野', 80);
        const channelTags = makeInput('模型标签，用逗号分隔：Gemini, Claude', 500);
        const tags = tagChooser(channelTags);
        const channelStatus = document.createElement('select');
        channelStatus.className = 'akv-input';
        channelStatus.append(new Option('正常', 'active'), new Option('暂时失效', 'invalid'));
        const channelNotes = document.createElement('textarea');
        channelNotes.className = 'akv-textarea akv-notes';
        channelNotes.placeholder = '备注：能吃什么模型、价格、速度、限制、是否容易截断……';
        const channelEditorActions = createElement('div', 'akv-editor-actions');
        const cancelChannel = makeButton('取消', '取消编辑渠道', 'akv-button akv-muted');
        const saveChannel = makeButton('保存渠道', '保存渠道', 'akv-button akv-accent', 'submit');
        const removeChannel = makeButton('删除渠道', '删除整个渠道及其 Key', 'akv-button akv-danger');
        removeChannel.onclick = () => {
            const channel = findChannel(editingChannelId);
            if (channel) deleteChannel(channel);
        };
        channelEditorActions.append(removeChannel, cancelChannel, saveChannel);
        channelEditor.append(
            channelEditorTitle,
            makeField('渠道名称', channelName),
            makeField('基础 URL', channelUrl),
            makeField('来源分类', channelSource),
            makeField('模型标签', channelTags),
            tags.group,
            createElement('span', 'akv-field-label', '新加入的 Key 默认使用以下设置，已有 Key 保持原样'),
            channelDefaults.wrap,
            makeField('渠道状态', channelStatus),
            makeField('备注', channelNotes),
            channelEditorActions,
        );

        const keyEditor = createElement('form', 'akv-editor');
        keyEditor.hidden = true;
        const keyEditorTitle = createElement('div', 'akv-editor-title', '添加 Key');
        const keyName = makeInput('Key 名称，例如：主账号、备用 1', 100);
        const keyValue = makeInput('直接粘贴完整 Key，不会隐藏', 10000);
        keyValue.autocomplete = 'off';
        keyValue.spellcheck = false;
        const keyStatus = document.createElement('select');
        keyStatus.className = 'akv-input';
        keyStatus.append(new Option('正常', 'active'), new Option('暂时失效', 'invalid'));
        const keyExpiresAt = makeInput('', 10);
        keyExpiresAt.type = 'date';
        const keyNotes = document.createElement('textarea');
        keyNotes.className = 'akv-textarea akv-notes';
        keyNotes.placeholder = '可选备注';
        const keyEditorActions = createElement('div', 'akv-editor-actions');
        const cancelKey = makeButton('取消', '取消编辑 Key', 'akv-button akv-muted');
        const saveKey = makeButton('保存 Key', '保存 Key', 'akv-button akv-accent', 'submit');
        const removeKey = makeButton('删除 Key', '删除这把 Key', 'akv-button akv-danger');
        removeKey.onclick = () => {
            const channel = findChannel(editingKeyChannelId);
            const key = channel?.keys.find(k => k.id === editingKeyId);
            if (key) deleteKey(channel, key);
        };
        keyEditorActions.append(removeKey, cancelKey, saveKey);
        keyEditor.append(
            keyEditorTitle,
            makeField('Key 名称', keyName),
            makeField('Key 明文', keyValue),
            makeField('Key 状态', keyStatus),
            keyDefaults.wrap,
            makeField('到期日期', keyExpiresAt),
            makeField('备注', keyNotes),
            keyEditorActions,
        );

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.json,application/json';
        fileInput.hidden = true;

        main.append(list, inbox.panel, channelEditor, keyEditor);
        sheet.append(handle, header, toolbar, main, fileInput);
        overlay.appendChild(sheet);
        document.body.appendChild(overlay);

        ui = {
            overlay,
            sheet,
            count, undo,
            home, inbox, pendingButton, cards, tags, channelDefaults, keyDefaults,
            menu,
            toolbar,
            search,
            filter,
            list,
            channelEditor,
            channelEditorTitle,
            channelName,
            channelUrl,
            channelSource,
            channelTags,
            channelStatus,
            channelNotes,
            keyEditor,
            keyEditorTitle,
            keyName,
            keyValue,
            keyStatus,
            keyExpiresAt,
            keyNotes,
            fileInput,
        };

        closeButton.addEventListener('click', closeVault);
        overlay.addEventListener('cancel', event => {
            event.preventDefault();
            handleBackOrClose();
        });
        overlay.addEventListener('click', event => {
            if (event.target === overlay) closeVault();
        });
        sheet.addEventListener('click', event => {
            event.stopPropagation();
            if (!event.target.closest('.akv-menu-wrap')) menu.hidden = true;
        });
        pendingButton.onclick = () => showView('pending');
        themeButton.addEventListener('click', () => {
            const theme = sheet.dataset.akvTheme === 'dark' ? 'light' : 'dark';
            try {
                localStorage.setItem(THEME_KEY, theme);
            } catch {
                // 仍然允许当前会话切换主题。
            }
            applyTheme(sheet, themeButton, theme);
        });
        menuButton.addEventListener('click', event => {
            event.stopPropagation();
            menu.hidden = !menu.hidden;
        });
        refreshAllButton.addEventListener('click', () => {
            menu.hidden = true;
            void refreshAllBalances();
        });
        importButton.addEventListener('click', () => {
            menu.hidden = true;
            fileInput.click();
        });
        exportButton.addEventListener('click', () => {
            menu.hidden = true;
            exportBackup();
        });
        fileInput.addEventListener('change', importBackup);
        cancelChannel.addEventListener('click', () => showView('list'));
        cancelKey.addEventListener('click', () => showView('list'));
        channelEditor.addEventListener('submit', saveChannelEditor);
        keyEditor.addEventListener('submit', saveKeyEditor);
        search.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(renderList, 150);
        });
        filter.addEventListener('change', renderList);
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || !overlay.classList.contains('is-open')) return;
            event.preventDefault();
            handleBackOrClose();
        });
    }

    function makeInput(placeholder, maxLength) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'akv-input';
        input.placeholder = placeholder;
        input.maxLength = maxLength;
        return input;
    }

    function makeField(labelText, control) {
        const label = createElement('label', 'akv-field');
        const text = createElement('span', 'akv-field-label', labelText);
        label.append(text, control);
        return label;
    }

    function handleBackOrClose() {
        if (!ui.menu.hidden) {
            ui.menu.hidden = true;
            return;
        }
        if (!ui.inbox.panel.hidden || !ui.channelEditor.hidden || !ui.keyEditor.hidden) {
            showView('list');
            return;
        }
        closeVault();
    }

    function setVaultOpen(open) {
        if (open) {
            if (!ui.overlay.open) {
                try {
                    ui.overlay.showModal();
                } catch (error) {
                    console.warn(`[${EXTENSION_ID}] showModal fallback`, error);
                    ui.overlay.setAttribute('open', '');
                }
            }
            ui.overlay.classList.add('is-open');
            ui.overlay.setAttribute('aria-hidden', 'false');
            ui.sheet.style.opacity = '1';
            ui.sheet.style.transform = 'translateY(0) scale(1)';
        } else {
            ui.overlay.classList.remove('is-open');
            ui.overlay.setAttribute('aria-hidden', 'true');
            ui.sheet.style.removeProperty('opacity');
            ui.sheet.style.removeProperty('transform');
            if (ui.overlay.open) ui.overlay.close();
        }
    }

    function openVault() {
        buildUi();
        state = loadState();
        if (storedSnapshot === undefined) {
            window.alert('无法读取原密钥仓库，已停止写入。请保留浏览器数据并检查站点存储权限。');
            return;
        }
        showView('list');
        setVaultOpen(true);
    }

    function closeVault() {
        if (!ui.overlay) return;
        ui.menu.hidden = true;
        showView('list');
        setVaultOpen(false);
    }

    function showView(view) {
        if (!ui.list) return;
        clearUndo();
        ui.toolbar.hidden = view !== 'list';
        ui.list.hidden = view !== 'list';
        ui.channelEditor.hidden = view !== 'channel';
        ui.keyEditor.hidden = view !== 'key';
        ui.inbox.panel.hidden = view !== 'pending';
        if (view === 'pending') ui.inbox.refresh();
        else marked.clear();
        if (view === 'list') renderList();
    }

    function openChannelEditor(channel) {
        editingChannelId = channel?.id || null;
        ui.channelEditorTitle.textContent = '编辑渠道';
        ui.channelName.value = channel?.name || '';
        ui.channelUrl.value = channel.url;
        ui.channelSource.value = channel?.source || '';
        ui.channelTags.value = channel?.tags?.join(', ') || '';
        ui.tags.refresh();
        ui.channelDefaults.set(channel?.defaults);
        ui.channelStatus.value = channel?.status || 'active';
        ui.channelNotes.value = channel?.notes || '';
        showView('channel');
        ui.channelEditor.scrollTop = 0;
    }

    function saveChannelEditor(event) {
        event.preventDefault();
        const name = ui.channelName.value.trim();
        const url = ui.channelUrl.value.trim();
        if (!name || (!endpoint(url) && url !== findChannel(editingChannelId)?.url)) {
            toast('请填写名称和有效的 HTTP(S) 地址', 'error');
            (!name ? ui.channelName : ui.channelUrl).focus();
            return;
        }

        const now = new Date().toISOString();
        const old = findChannel(editingChannelId);
        if (!old) return toast('渠道已改变，请重新打开', 'error');
        if (old.keys.length && url !== old.url && endpoint(old.url) !== endpoint(url) &&
            !window.confirm('修改地址后，该渠道所有 Key 的额度查询都会使用新地址。确定修改？')) return;
        const channel = normalizeChannel({
            ...old,
            id: old?.id || makeId('channel'),
            name,
            url,
            defaults: ui.channelDefaults.get(),
            source: ui.channelSource.value.trim(),
            tags: parseTags(ui.channelTags.value),
            status: ui.channelStatus.value,
            notes: ui.channelNotes.value.trim(),
            keys: old?.keys || [],
            createdAt: old?.createdAt || now,
            updatedAt: now,
        });

        state.channels[state.channels.indexOf(old)] = channel;
        if (!saveState()) return;
        expandedChannelId = channel.id;
        editingChannelId = null;
        showView('list');
        toast('渠道已更新');
    }

    function openKeyEditor(channel, key) {
        editingKeyChannelId = channel.id;
        editingKeyId = key?.id || null;
        ui.keyEditorTitle.textContent = `编辑 ${key.name}`;
        ui.keyName.value = key.name;
        ui.keyValue.value = key.value;
        ui.keyStatus.value = key?.status || 'active';
        ui.keyDefaults.set(key);
        ui.keyExpiresAt.value = key?.expiresAt || '';
        ui.keyNotes.value = key?.notes || '';
        showView('key');
        ui.keyEditor.scrollTop = 0;
    }

    function saveKeyEditor(event) {
        event.preventDefault();
        const channel = findChannel(editingKeyChannelId);
        if (!channel) {
            toast('没有找到对应渠道', 'error');
            showView('list');
            return;
        }
        const value = ui.keyValue.value.trim();
        if (!value) {
            toast('Key 还是空的呀', 'error');
            ui.keyValue.focus();
            return;
        }

        const now = new Date().toISOString();
        const old = channel.keys.find(entry => entry.id === editingKeyId);
        if (!old) return toast('Key 已改变，请重新打开', 'error');
        if (old?.value !== value && channel.keys.some(k => k.id !== old?.id && k.value === value)) {
            return toast('这个渠道已有相同的 Key', 'info');
        }
        const key = normalizeKey({
            ...old,
            id: old?.id || makeId('key'),
            name: ui.keyName.value.trim() || old.name,
            value,
            status: ui.keyStatus.value,
            ...ui.keyDefaults.get(),
            balance: old?.value === value ? old.balance : undefined,
            expiresAt: ui.keyExpiresAt.value,
            notes: ui.keyNotes.value.trim(),
            createdAt: old?.createdAt || now,
            updatedAt: now,
        });

        channel.keys[channel.keys.indexOf(old)] = key;
        channel.updatedAt = now;
        if (!saveState()) return;
        expandedChannelId = channel.id;
        editingKeyId = null;
        editingKeyChannelId = null;
        showView('list');
        toast('Key 已更新');
    }

    function parseTags(value) {
        return [...new Set(String(value).split(/[,，、\n]/).map(tag => tag.trim()).filter(Boolean))].slice(0, 30);
    }

    function findChannel(id) {
        return state.channels.find(channel => channel.id === id) || null;
    }

    function renderList() {
        if (!ui.list) return;
        const query = ui.search.value.trim().toLocaleLowerCase('zh-CN');
        const filter = ui.filter.value;
        const channels = sortedChannels()
            .filter(channel => matchesChannelFilter(channel, filter))
            .filter(channel => !query || channelSearchText(channel).includes(query));

        ui.count.textContent = state.channels.length + ' 个渠道';
        ui.pendingButton.hidden = !state.pending.length;
        ui.pendingButton.textContent = '待整理 · ' + state.pending.length + ' 把 Key     ›';
        ui.cards.replaceChildren();
        ui.home.update();
        if (supplement && !findChannel(supplement.fixed)) supplement = null;
        if (!channels.length) {
            const empty = createElement('div', 'akv-empty');
            empty.append(
                createElement('div', 'akv-empty-icon', '🔐'),
                createElement('div', 'akv-empty-text', state.channels.length ? '没有找到匹配的渠道' : '仓库还是空的，先存一个渠道吧'),
            );
            ui.cards.appendChild(empty);
            return;
        }
        for (const channel of channels) ui.cards.appendChild(buildChannelCard(channel));
    }

    function matchesChannelFilter(channel, filter) {
        if (filter === 'active') return channel.status === 'active';
        if (filter === 'invalid') return channel.status === 'invalid';
        if (filter === 'expiring') return channel.keys.some(key => Boolean(key.expiresAt));
        return true;
    }

    function channelSearchText(channel) {
        return [
            channel.name,
            channel.url,
            channel.source,
            channel.tags.join(' '),
            channel.notes,
            ...channel.keys.flatMap(key => [key.name, key.notes]),
        ].join('\n').toLocaleLowerCase('zh-CN');
    }

    function buildChannelCard(channel) {
        const card = createElement('article', 'akv-channel');
        card.dataset.id = channel.id;
        const isExpanded = expandedChannelId === channel.id;
        if (isExpanded) card.classList.add('is-expanded');

        const summary = makeButton('', channel.name, 'akv-channel-summary');
        summary.setAttribute('aria-expanded', String(isExpanded));
        const summaryText = createElement('span', 'akv-channel-summary-text');
        const titleLine = createElement('span', 'akv-channel-title-line');
        const name = createElement('span', 'akv-channel-name', channel.name);
        if (channel.pinned) titleLine.appendChild(createElement('span', 'akv-pin', '置顶'));
        titleLine.appendChild(name);
        const tags = createElement('span', 'akv-channel-tags');
        if (channel.source) tags.appendChild(makeTag(channel.source, 'source'));
        for (const tag of channel.tags.slice(0, 4)) tags.appendChild(makeTag(tag, 'model'));
        if (channel.tags.length > 4) tags.appendChild(createElement('span', 'akv-more-tags', '+' + (channel.tags.length - 4)));

        const url = createElement('span', 'akv-channel-url', channel.url);
        const meta = createElement('span', 'akv-channel-meta', keyCountSummary(channel));
        summaryText.append(titleLine, tags, url, meta);
        summary.append(summaryText);
        const fold = makeButton('', '展开或收起 ' + channel.name, 'akv-fold');
        fold.setAttribute('aria-expanded', String(isExpanded));
        const chevron = createElement('span', 'akv-chevron');
        chevron.setAttribute('aria-hidden', 'true');
        fold.appendChild(chevron);

        const body = createElement('div', 'akv-channel-body');
        body.hidden = !isExpanded;
        const urlValue = document.createElement('input');
        urlValue.type = 'text';
        urlValue.className = 'akv-channel-url-value';
        urlValue.value = channel.url;
        urlValue.readOnly = true;
        urlValue.spellcheck = false;
        urlValue.setAttribute('aria-label', `${channel.name} URL`);
        const fillUrlButton = makeButton('仅填 URL', '只填入酒馆 URL 输入框', 'akv-button akv-url-fill');
        const notes = channel.notes ? createElement('div', 'akv-channel-notes', channel.notes) : null;
        const channelActions = createElement('div', 'akv-channel-actions');
        const editButton = makeButton('编辑渠道', '编辑渠道', 'akv-button akv-soft');
        const pin = makeButton(channel.pinned ? '取消置顶' : '置顶', '切换置顶', 'akv-button');
        pin.onclick = () => {
            channel.pinned = !channel.pinned;
            if (saveState()) renderList();
        };
        channelActions.append(fillUrlButton, pin, editButton);

        const addKeyButton = makeButton('＋', '给 ' + channel.name + ' 添加 Key', 'akv-icon-button akv-add');
        const keyList = createElement('div', 'akv-key-list');
        function showKeys() {
            if (keyList.childElementCount) return;
            if (channel.keys.length) {
                for (const key of [...channel.keys].sort(sortKeys)) keyList.appendChild(buildKeyCard(channel, key));
            } else {
                keyList.appendChild(createElement('div', 'akv-no-keys', '这个渠道还没有 Key'));
            }
        }
        if (isExpanded) showKeys();

        body.append(urlValue, channelActions);
        if (notes) body.appendChild(notes);
        body.appendChild(keyList);
        const head = createElement('div', 'akv-channel-head');
        head.append(summary, makeStatusButton(channel, null, card), addKeyButton, fold);
        card.append(head, body);
        if (supplement?.fixed === channel.id) {
            head.after(supplement.box);
            supplement.update();
        }

        const toggle = () => {
            showKeys();
            toggleChannel(card, channel.id);
        };
        summary.addEventListener('click', toggle);
        fold.addEventListener('click', toggle);
        urlValue.addEventListener('click', () => urlValue.select());
        fillUrlButton.addEventListener('click', () => fillUrlIntoSillyTavern(channel));
        editButton.addEventListener('click', () => openChannelEditor(channel));
        addKeyButton.onclick = () => {
            if (supplement?.fixed === channel.id) dismissSupplement();
            else openSupplement(channel, card);
        };
        return card;
    }

    function sortKeys(left, right) {
        const leftRank = getKeyDisplayStatus(left) === 'active' ? 0 : 1;
        const rightRank = getKeyDisplayStatus(right) === 'active' ? 0 : 1;
        if (leftRank !== rightRank) return leftRank - rightRank;
        return String(right.updatedAt).localeCompare(String(left.updatedAt));
    }

    function makeTag(text, kind) {
        const tag = createElement('span', `akv-tag akv-tag-${kind}`, text);
        tag.style.setProperty('--akv-tag-h', String(textHash(text) % 360));
        return tag;
    }

    function textHash(text) {
        let hash = 2166136261;
        for (const char of String(text)) {
            hash ^= char.codePointAt(0);
            hash = Math.imul(hash, 16777619);
        }
        return Math.abs(hash >>> 0);
    }

    function keyCountSummary(channel) {
        const checked = channel.keys.filter(key => key.balance.status !== 'idle').length;
        return `${channel.keys.length} 把 Key${checked ? ` · ${checked} 把有额度记录` : ''}`;
    }

    function buildBalanceLine(key) {
        const balance = key.balance;
        const line = createElement('div', `akv-balance akv-balance-${balance.status}`);
        const label = createElement('span', 'akv-balance-label', '额度');
        let text = '尚未读取';
        if (balance.status === 'loading') text = '正在尝试读取…';
        else if (balance.status === 'ok') text = balance.text || '已读取';
        else if (balance.status === 'unsupported') text = balance.text || '该渠道暂不支持读取';
        else if (balance.status === 'error') text = balance.text || '读取失败';
        const value = createElement('span', 'akv-balance-value', text);
        if (balance.detail) value.title = balance.detail;
        const time = balance.checkedAt ? createElement('span', 'akv-balance-time', `更新 ${formatShortDate(balance.checkedAt)}`) : null;
        line.append(label, value);
        if (time) line.appendChild(time);
        return line;
    }

    function buildKeyCard(channel, key) {
        const card = createElement('div', 'akv-key-card');
        const top = createElement('div', 'akv-key-top');
        const name = createElement('strong', 'akv-key-name', key.name);
        const cycle = key.refreshDay ? nextRefreshLabel(key.refreshDay)
            : key.cycle === 'daily' ? '每日刷新' : key.cycle === 'once' ? '一次性' : '';
        const edit = makeButton('编辑', '编辑 ' + key.name, 'akv-key-action akv-edit-key');
        top.append(name, makeStatusButton(channel, key, card), edit);

        const value = document.createElement('input');
        value.type = 'text';
        value.className = 'akv-key-value';
        value.value = key.value;
        value.readOnly = true;
        value.spellcheck = false;
        value.setAttribute('aria-label', `${key.name} 明文`);

        const notes = key.notes ? createElement('div', 'akv-key-notes', key.notes) : null;
        const actions = createElement('div', 'akv-key-actions');
        const readBalanceButton = makeButton('查额度', '读取这把 Key 的额度', 'akv-key-action akv-key-balance');
        const pair = makeButton('整套填入', '同时填入此渠道 URL 和这把 Key', 'akv-key-action akv-fill');
        const fill = makeButton('仅 Key', '只填入酒馆密钥输入框', 'akv-key-action');
        const copy = makeButton('复制', '复制到系统剪贴板', 'akv-key-action');
        actions.append(pair, fill, copy, readBalanceButton);
        pair.addEventListener('click', () => fillPair(channel, key));

        card.append(top, value);
        const policy = [cycle, key.grant && '赠送 ' + key.grant, key.expiresAt && expiryLabel(key.expiresAt)].filter(Boolean);
        if (policy.length) card.appendChild(createElement('div', 'akv-policy', policy.join(' · ')));
        if (notes) card.appendChild(notes);
        if (key.balance.status !== 'idle') card.appendChild(buildBalanceLine(key));
        card.appendChild(actions);
        value.addEventListener('click', () => value.select());
        readBalanceButton.addEventListener('click', () => void readBalance(channel.id, key.id));
        fill.addEventListener('click', () => fillKeyIntoSillyTavern(channel, key));
        copy.addEventListener('click', () => void copyText(key.value));
        edit.addEventListener('click', () => openKeyEditor(channel, key));
        return card;
    }

    function getKeyDisplayStatus(key) {
        if (key.status === 'invalid') return 'invalid';
        if (key.expiresAt && endOfLocalDay(key.expiresAt).getTime() < Date.now()) return 'expired';
        return 'active';
    }

    function statusLabel(status) {
        if (status === 'invalid') return '失效';
        if (status === 'expired') return '已过期';
        return '正常';
    }

    function endOfLocalDay(dateString) {
        const [year, month, day] = dateString.split('-').map(Number);
        return new Date(year, month - 1, day, 23, 59, 59, 999);
    }

    function expiryLabel(dateString) {
        const end = endOfLocalDay(dateString);
        const days = Math.ceil((end.getTime() - Date.now()) / 86400000);
        if (days < 0) return `${dateString} 已过期`;
        if (days === 0) return '今天到期';
        return `${dateString} 到期 · ${days} 天`;
    }

    function nextRefreshLabel(day) {
        const now = new Date();
        let target = new Date(now.getFullYear(), now.getMonth(), Math.min(day, daysInMonth(now.getFullYear(), now.getMonth())), 0, 0, 0, 0);
        if (target.getTime() < now.getTime()) {
            const nextMonth = now.getMonth() + 1;
            const year = now.getFullYear() + Math.floor(nextMonth / 12);
            const month = nextMonth % 12;
            target = new Date(year, month, Math.min(day, daysInMonth(year, month)), 0, 0, 0, 0);
        }
        return `下次 ${String(target.getMonth() + 1).padStart(2, '0')}/${String(target.getDate()).padStart(2, '0')} 刷新`;
    }

    function daysInMonth(year, zeroBasedMonth) {
        return new Date(year, zeroBasedMonth + 1, 0).getDate();
    }

    function setChannelExpanded(card, expanded) {
        card.classList.toggle('is-expanded', expanded);
        for (const button of card.querySelectorAll('.akv-channel-summary, .akv-fold')) {
            button.setAttribute('aria-expanded', String(expanded));
        }
        const body = card.querySelector('.akv-channel-body');
        if (body) body.hidden = !expanded;
    }

    function toggleChannel(card, id) {
        const expand = !card.classList.contains('is-expanded');
        const listTop = ui.list.getBoundingClientRect().top;
        const head = card.querySelector('.akv-channel-head');
        const offset = Math.max(0, head.getBoundingClientRect().top - listTop);
        const previous = ui.list.querySelector('.akv-channel.is-expanded');
        if (previous && previous !== card) setChannelExpanded(previous, false);
        setChannelExpanded(card, expand);
        expandedChannelId = expand ? id : null;
        // Keep the same header in reach after collapsing a tall channel.
        const target = expand ? Math.min(offset, Math.max(0, ui.list.clientHeight - head.offsetHeight - 180)) : offset;
        ui.list.scrollTop += card.getBoundingClientRect().top - listTop - target;
    }

    // Keep the user's place while marking several rows in succession.
    function clearUndo() {
        clearTimeout(undoTimer);
        ui.undo.hidden = true;
        ui.undo.onclick = null;
        ui.count.hidden = false;
    }

    function makeStatusButton(channel, key, card) {
        const item = key || channel;
        const button = makeButton('', '', 'akv-switch');
        function paint() {
            const status = key ? getKeyDisplayStatus(key) : channel.status;
            const action = status === 'expired' ? '修改到期日期' : status === 'invalid' ? '恢复' : '标为失效';
            button.textContent = statusLabel(status);
            button.dataset.status = status;
            button.title = item.name + ' · ' + action;
            button.setAttribute('aria-label', item.name + '，' + statusLabel(status) + '，点击' + action);
            card.classList.toggle('is-invalid', status === 'invalid');
            card.classList.toggle('is-expired', status === 'expired');
            card.classList.toggle('is-active', status === 'active');
        }
        function refresh() {
            if (!card.isConnected || !matchesChannelFilter(channel, ui.filter.value)) renderList();
            else paint();
        }
        button.onclick = () => {
            if (key && getKeyDisplayStatus(key) === 'expired') {
                openKeyEditor(channel, key);
                ui.keyExpiresAt.focus();
                return;
            }
            const before = item.status;
            const after = before === 'invalid' ? 'active' : 'invalid';
            item.status = after;
            if (!saveState()) return;
            refresh();
            clearUndo();
            ui.count.hidden = true;
            ui.undo.hidden = false;
            ui.undo.title = '撤销对 ' + item.name + ' 的状态修改';
            ui.undo.setAttribute('aria-label', ui.undo.title);
            ui.undo.onclick = () => {
                clearUndo();
                if (findChannel(channel.id) !== channel || (key && !channel.keys.includes(key)) || item.status !== after) return;
                item.status = before;
                if (saveState()) refresh();
            };
            undoTimer = setTimeout(clearUndo, 6000);
        };
        paint();
        return button;
    }

    function deleteChannel(channel) {
        const count = channel.keys.length;
        const message = `确定删除“${channel.name}”吗？\n该渠道的 URL、备注和 ${count} 把 Key 会一并删除。`;
        if (!window.confirm(message)) return;
        if (supplement?.fixed === channel.id && !dismissSupplement()) return;
        state.channels = state.channels.filter(entry => entry.id !== channel.id);
        if (expandedChannelId === channel.id) expandedChannelId = null;
        if (!saveState()) return;
        editingChannelId = null;
        showView('list');
        toast('整个渠道已删除');
    }

    function deleteKey(channel, key) {
        if (!window.confirm(`确定删除“${key.name}”吗？`)) return;
        channel.keys = channel.keys.filter(entry => entry.id !== key.id);
        channel.updatedAt = new Date().toISOString();
        if (!saveState()) return;
        editingKeyId = editingKeyChannelId = null;
        showView('list');
        toast('Key 已删除');
    }

    function fillUrlIntoSillyTavern(channel) {
        const urlInput = findPageInput(URL_SELECTORS, /自定义端点|Custom Endpoint|Base URL/i);
        if (!urlInput) {
            toast('没有找到酒馆的 URL 输入框', 'error');
            return;
        }
        setInputValue(urlInput, channel.url);
        toast(`已插入 ${channel.name} 的 URL`);
    }

    function fillKeyIntoSillyTavern(channel, key) {
        const keyInput = findPageInput(KEY_SELECTORS, /自定义 API 密钥|Custom API Key/i);
        if (!keyInput) {
            toast('没有找到酒馆的密钥输入框', 'error');
            return;
        }
        setInputValue(keyInput, key.value);
        toast(`已插入 ${channel.name} · ${key.name}`);
    }

    function fillPair(channel, key) {
        // Only accept known custom-provider fields. Never infer a secret field from nearby labels.
        const urlInput = findPageInput(URL_SELECTORS, null);
        const keyInput = findPageInput(KEY_SELECTORS, null);
        const fields = [urlInput, keyInput];
        if (urlInput === keyInput || fields.some(input => !input || input.disabled || input.readOnly ||
            input.closest('#akv-overlay') || !['text', 'url', 'password', 'textarea'].includes(input.type))) {
            toast('请先打开酒馆的自定义接口配置，两个输入框都需要可用', 'error');
            return;
        }
        if (!channel.url || !key.value || !endpoint(channel.url)) {
            toast('请先检查渠道地址和 Key', 'error');
            return;
        }
        const originals = fields.map(field => field.value);
        try {
            // Write both values before firing either field's listeners.
            writeValue(urlInput, channel.url);
            writeValue(keyInput, key.value);
            if (urlInput.value !== channel.url || keyInput.value !== key.value) throw Error();
        } catch {
            fields.forEach((field, i) => { field.value = originals[i]; });
            toast('无法完整填入，已保留原配置', 'error');
            return;
        }
        notifyInput(urlInput);
        notifyInput(keyInput);
        toast('已填入 URL 和 Key · ' + channel.name + ' / ' + key.name);
    }

    function setInputValue(input, value) {
        writeValue(input, value);
        notifyInput(input);
    }

    function writeValue(input, value) {
        const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(input, value);
        else input.value = value;
    }

    function notifyInput(input) {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    async function copyText(text) {
        try {
            if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
            await navigator.clipboard.writeText(text);
            toast('已复制到系统剪贴板');
            return;
        } catch {
            const textarea = document.createElement('textarea');
            textarea.value = text;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            const copied = document.execCommand('copy');
            textarea.remove();
            toast(copied ? '已复制到系统剪贴板' : '复制失败，请长按明文复制', copied ? 'ok' : 'error');
        }
    }

    function findPageInput(selectors, labelPattern) {
        for (const selector of selectors) {
            const element = document.querySelector(selector);
            if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element;
        }
        if (!labelPattern) return null;
        const candidates = [...document.querySelectorAll('label, h4, h5, .title_restorable, .settings-section-title, div, span')]
            .filter(element => labelPattern.test((element.textContent || '').trim()) && (element.textContent || '').trim().length < 80);
        for (const label of candidates) {
            const labelledId = label.getAttribute('for');
            const labelled = labelledId ? document.getElementById(labelledId) : null;
            if (labelled instanceof HTMLInputElement || labelled instanceof HTMLTextAreaElement) return labelled;
            const container = label.closest('.flex-container, .range-block, .settings-section, .inline-drawer-content, div');
            const input = container?.querySelector('input:not([type="hidden"]), textarea');
            if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) return input;
        }
        return null;
    }

    function readPageValue(selectors) {
        for (const selector of selectors) {
            const node = document.querySelector(selector);
            if ((node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && node.value.trim()) {
                return node.value;
            }
        }
        return '';
    }

    function ensureLauncher() {
        const existing = document.querySelector('#akv-launcher');
        const keyInput = findPageInput(KEY_SELECTORS, /自定义 API 密钥|Custom API Key/i);
        if (!keyInput) return false;

        const row = keyInput.closest('.flex-container') || keyInput.parentElement;
        if (!row) return false;
        if (existing) {
            if (existing.parentElement !== row) row.appendChild(existing);
            return true;
        }

        const launcher = makeButton('🔐', '打开 API 密钥仓库', 'akv-launcher');
        launcher.id = 'akv-launcher';
        launcher.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            openVault();
        });
        row.appendChild(launcher);
        return true;
    }

    async function readBalance(channelId, keyId) {
        const channel = findChannel(channelId);
        if (!channel || !endpoint(channel.url)) return;
        const key = channel.keys.find(entry => entry.id === keyId);
        if (!key?.value) {
            toast('没有找到这把 Key', 'error');
            return;
        }

        key.balance = { status: 'loading', text: '正在尝试读取…', detail: '', checkedAt: '' };
        if (!saveState()) return;
        renderList();

        const candidates = buildBalanceCandidates(channel.url);
        let sawAuthError = false;
        let sawNetworkError = false;
        let lastDetail = '';
        for (const candidate of candidates) {
            try {
                const response = await fetchWithTimeout(candidate, key.value, 6500);
                if (response.status === 401 || response.status === 403) {
                    sawAuthError = true;
                    lastDetail = `${response.status} ${response.statusText}`;
                    continue;
                }
                if (!response.ok) {
                    lastDetail = `${response.status} ${response.statusText}`;
                    continue;
                }
                const data = await response.json();
                const parsed = parseBalance(data, candidate);
                if (parsed) {
                    setBalance(channel, key, 'ok', parsed, candidate);
                    return;
                }
                lastDetail = '接口返回成功，但没有识别到余额字段';
            } catch (error) {
                sawNetworkError = true;
                lastDetail = String(error?.message || error);
            }
        }

        if (sawAuthError) setBalance(channel, key, 'error', '认证失败（401/403）', lastDetail);
        else if (sawNetworkError) setBalance(channel, key, 'unsupported', '浏览器未能读取余额', '可能是渠道未提供余额接口，或没有允许浏览器跨域访问');
        else setBalance(channel, key, 'unsupported', '未找到可读取的余额接口', lastDetail);
    }

    function setBalance(channel, key, status, text, detail) {
        if (findChannel(channel.id) !== channel || !channel.keys.includes(key)) return;
        key.balance = {
            status,
            text,
            detail,
            checkedAt: new Date().toISOString(),
        };
        if (!saveState()) return;
        expandedChannelId = channel.id;
        renderList();
        if (status === 'ok') toast(`${key.name}：${text}`);
        else toast(`${key.name}：${text}`, status === 'error' ? 'error' : 'info');
    }

    async function refreshAllBalances() {
        const targets = state.channels.flatMap(channel => channel.status === 'active'
            ? channel.keys.filter(key => getKeyDisplayStatus(key) === 'active').map(key => ({ channel, key }))
            : []);
        if (!targets.length) {
            toast('没有可刷新的 Key', 'info');
            return;
        }
        toast(`开始尝试读取 ${targets.length} 把 Key`);
        for (const { channel, key } of targets) await readBalance(channel.id, key.id);
        toast('额度读取完成');
    }

    function buildBalanceCandidates(url) {
        const clean = String(url).trim().replace(/\/+$/, '');
        const root = clean.replace(/\/v1$/i, '');
        const host = safeHost(clean);
        const candidates = [];
        if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) candidates.push('https://openrouter.ai/api/v1/auth/key');
        candidates.push(
            `${root}/dashboard/billing/credit_grants`,
            `${clean}/balance`,
            `${clean}/credits`,
            `${root}/api/v1/balance`,
        );
        return [...new Set(candidates)].slice(0, 5);
    }

    function safeHost(url) {
        try {
            return new URL(url).hostname.toLowerCase();
        } catch {
            return '';
        }
    }

    async function fetchWithTimeout(url, key, timeoutMs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetch(url, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${key}`,
                    Accept: 'application/json',
                },
                credentials: 'omit',
                redirect: 'error',
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timer);
        }
    }

    function parseBalance(data, endpoint) {
        const source = data?.data && typeof data.data === 'object' ? data.data : data;
        if (!source || typeof source !== 'object') return null;

        const limitRemaining = findNumber(source, ['limit_remaining', 'remaining', 'credit_balance', 'balance', 'credits', 'available', 'total_available']);
        if (limitRemaining !== null) return formatBalanceValue(limitRemaining, endpoint);

        const granted = findNumber(source, ['total_granted', 'granted', 'limit']);
        const used = findNumber(source, ['total_used', 'used', 'usage']);
        if (granted !== null && used !== null) return `剩余 ${formatNumber(granted - used)} · 已用 ${formatNumber(used)}`;
        if (used !== null) return `已使用 ${formatNumber(used)}`;
        return null;
    }

    function findNumber(object, names, depth = 0) {
        if (!object || typeof object !== 'object' || depth > 3) return null;
        const wanted = new Set(names.map(name => name.toLowerCase()));
        for (const [key, value] of Object.entries(object)) {
            if (wanted.has(key.toLowerCase())) {
                const number = Number(value);
                if (Number.isFinite(number)) return number;
            }
        }
        for (const value of Object.values(object)) {
            if (value && typeof value === 'object') {
                const found = findNumber(value, names, depth + 1);
                if (found !== null) return found;
            }
        }
        return null;
    }

    function formatBalanceValue(value, endpoint) {
        if (/openrouter|billing|credit/i.test(endpoint)) return `剩余 $${formatNumber(value)}`;
        return `剩余 ${formatNumber(value)}`;
    }

    function formatNumber(value) {
        return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 }).format(value);
    }

    function formatShortDate(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        return new Intl.DateTimeFormat('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        }).format(date);
    }

    function exportBackup() {
        if (!window.confirm('导出的 JSON 会包含全部明文 Key。请妥善保管，仍要继续吗？')) return;
        if (storedSnapshot === undefined) return toast('无法读取原仓库，请检查站点存储', 'error');
        const payload = {
            type: BACKUP_TYPE,
            version: 3,
            pending: state.pending,
            exportedAt: new Date().toISOString(),
            channels: state.channels,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `API密钥仓库_明文备份_${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        toast(`已导出 ${state.channels.length} 个渠道`);
    }

    async function importBackup(event) {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        try {
            const parsed = JSON.parse(await file.text());
            const channels = Array.isArray(parsed) ? parsed : parsed.channels;
            if (!Array.isArray(channels)) throw new Error('Invalid backup');
            const pending = parsed.pending ?? [];
            const valid = k => k && typeof k.value === 'string' && k.value.length;
            if (!Array.isArray(pending) || !pending.every(valid) ||
                !channels.every(c => c && c.url && Array.isArray(c.keys) && c.keys.every(valid))) {
                throw new Error('Invalid backup');
            }
            const incoming = channels.map(normalizeChannel);
            if (!window.confirm('导入 ' + incoming.length + ' 个渠道和 ' + pending.length +
                ' 把暂存 Key？同一渠道只补充缺少的 Key，本地记录保留。')) return;
            const ids = new Set(state.channels.flatMap(c => c.keys.map(k => k.id)));
            for (const key of state.pending) ids.add(key.id);
            function mergeKeys(list, extra) {
                const seen = new Set(list.map(k => k.value));
                for (const key of extra) {
                    if (seen.has(key.value)) continue;
                    if (ids.has(key.id)) key.id = makeId('key');
                    ids.add(key.id);
                    seen.add(key.value);
                    list.push(key);
                }
            }
            for (const channel of incoming) {
                const old = findChannel(channel.id);
                if (old && (old.url === channel.url ||
                    (endpoint(old.url) && endpoint(old.url) === endpoint(channel.url)))) {
                    mergeKeys(old.keys, channel.keys);
                } else {
                    if (old) channel.id = makeId('channel');
                    const keys = [];
                    mergeKeys(keys, channel.keys);
                    state.channels.push({ ...channel, keys });
                }
            }
            mergeKeys(state.pending, pending.map(normalizeKey));
            if (!saveState()) return;
            showView('list');
            toast('已合并备份，原有记录已保留');
        } catch (error) {
            toast('这个备份文件读不出来', 'error');
        }
    }

    function initialize() {
        buildUi();
        ensureLauncher();
        launcherObserver = new MutationObserver(() => {
            clearTimeout(launcherTimer);
            launcherTimer = setTimeout(ensureLauncher, 120);
        });
        launcherObserver.observe(document.body, { childList: true, subtree: true });
        console.info(`[${EXTENSION_ID}] ready v0.4.2`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    } else {
        initialize();
    }
})();
