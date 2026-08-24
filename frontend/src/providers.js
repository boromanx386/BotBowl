// ======================================================================
// providers.js — Provider presets + user-curated model shelves
// ======================================================================
//
// Provider chips only set the endpoint (+ remember last key/model per provider).
// Model chips are NOT a hardcoded catalog — they are models YOU saved.
// Shelf is shared per provider (same machine), so A and B reuse your list.

import { saveConfig, loadConfig, fetchOpenRouterProviders } from './llm-client.js';

export const PROVIDERS = {
    ollama: {
        id: 'ollama',
        label: 'Ollama',
        endpoint: 'http://localhost:11434/v1',
        keyPlaceholder: 'not needed for local',
    },
    opencode: {
        id: 'opencode',
        label: 'OpenCode',
        endpoint: 'https://opencode.ai/zen/go/v1',
        keyPlaceholder: 'API key (optional)',
    },
    openrouter: {
        id: 'openrouter',
        label: 'OpenRouter',
        endpoint: 'https://openrouter.ai/api/v1',
        keyPlaceholder: 'sk-or-… (required)',
    },
    custom: {
        id: 'custom',
        label: 'Custom',
        endpoint: null,
        keyPlaceholder: 'API key (optional)',
    },
};

const PROVIDER_ORDER = ['ollama', 'opencode', 'openrouter', 'custom'];
const MAX_SHELF = 24;

// In-memory cache of shelves: { ollama: ['model-a', ...], ... }
const shelves = {
    ollama: [],
    opencode: [],
    openrouter: [],
    custom: [],
};

function storeKey(player, providerId, field) {
    return `prov-${player}-${providerId}-${field}`;
}

function shelfStoreKey(providerId) {
    return `model-shelf-${providerId}`;
}

function els(player) {
    return {
        endpoint: document.getElementById(`endpoint-${player}`),
        apikey: document.getElementById(`apikey-${player}`),
        model: document.getElementById(`model-${player}`),
        providerRow: document.getElementById(`provider-row-${player}`),
        modelRow: document.getElementById(`model-row-${player}`),
        orRouting: document.getElementById(`or-routing-${player}`),
        orProvider: document.getElementById(`or-provider-${player}`),
        orFallbacks: document.getElementById(`or-fallbacks-${player}`),
        orProviderChips: document.getElementById(`or-provider-chips-${player}`),
        orFetchBtn: document.getElementById(`or-fetch-${player}`),
    };
}

function isOpenRouterActive(player) {
    const e = els(player);
    const pid = e.providerRow?.dataset.activeProvider || inferProvider(e.endpoint?.value);
    return pid === 'openrouter' || (e.endpoint?.value || '').toLowerCase().includes('openrouter.ai');
}

export function setOpenRouterRoutingVisible(player, visible) {
    const wrap = document.getElementById(`or-routing-${player}`);
    if (wrap) wrap.hidden = !visible;
}

async function renderOpenRouterProviderChips(player, endpoints) {
    const e = els(player);
    if (!e.orProviderChips) return;
    e.orProviderChips.innerHTML = '';

    if (!endpoints?.length) {
        const hint = document.createElement('span');
        hint.className = 'or-provider-hint';
        hint.textContent = 'Click ↻ List to load providers for the current model';
        e.orProviderChips.appendChild(hint);
        return;
    }

    for (const ep of endpoints) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'or-provider-chip';
        btn.dataset.tag = ep.tag;
        btn.title = ep.name;
        btn.textContent = ep.tag;
        btn.addEventListener('click', async () => {
            if (e.orProvider) e.orProvider.value = ep.tag;
            await persistField(storeKey(player, 'openrouter', 'or-provider'), ep.tag);
        });
        e.orProviderChips.appendChild(btn);
    }
}

async function fetchAndShowOpenRouterProviders(player) {
    const e = els(player);
    const model = e.model?.value.trim();
    if (!model || !model.includes('/')) {
        alert('Enter an OpenRouter model as author/slug (e.g. anthropic/claude-sonnet-4) first.');
        return;
    }

    if (e.orFetchBtn) {
        e.orFetchBtn.disabled = true;
        e.orFetchBtn.textContent = '…';
    }
    try {
        const list = await fetchOpenRouterProviders(model, e.apikey?.value.trim() || '');
        await renderOpenRouterProviderChips(player, list);
    } catch (err) {
        alert(`Failed to list providers: ${err}`);
    } finally {
        if (e.orFetchBtn) {
            e.orFetchBtn.disabled = false;
            e.orFetchBtn.textContent = '↻ List';
        }
    }
}

function syncOpenRouterRoutingUI(player) {
    setOpenRouterRoutingVisible(player, isOpenRouterActive(player));
}

function setActiveChip(row, selector, activeValue, attr = 'data-id') {
    if (!row) return;
    row.querySelectorAll(selector).forEach(btn => {
        const chip = btn.closest?.('.model-chip') || btn;
        const val = btn.getAttribute(attr) || chip?.getAttribute(attr);
        const on = val === activeValue;
        btn.classList.toggle('active', on);
        if (chip && chip !== btn) chip.classList.toggle('active', on);
    });
}

async function persistField(key, value) {
    try {
        await saveConfig(key, value == null ? '' : String(value));
    } catch (e) { /* tauri not ready */ }
}

async function readField(key) {
    try {
        const v = await loadConfig(key);
        return v == null ? null : v;
    } catch (e) {
        return null;
    }
}

async function loadShelf(providerId) {
    const raw = await readField(shelfStoreKey(providerId));
    let list = [];
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) list = parsed.map(String).filter(Boolean);
        } catch (e) { /* ignore */ }
    }
    shelves[providerId] = list.slice(0, MAX_SHELF);
    return shelves[providerId];
}

async function saveShelf(providerId) {
    const list = shelves[providerId] || [];
    await persistField(shelfStoreKey(providerId), JSON.stringify(list));
}

function shortLabel(model) {
    if (!model) return '';
    if (model.includes('/')) return model.split('/').pop();
    return model.length > 28 ? model.slice(0, 26) + '…' : model;
}

/** Add model to this provider's shelf (most-recent first). */
export async function pinModel(providerId, modelName) {
    const name = (modelName || '').trim();
    if (!name || !shelves[providerId]) return false;
    const list = shelves[providerId].filter(m => m !== name);
    list.unshift(name);
    shelves[providerId] = list.slice(0, MAX_SHELF);
    await saveShelf(providerId);
    return true;
}

export async function unpinModel(providerId, modelName) {
    if (!shelves[providerId]) return;
    shelves[providerId] = shelves[providerId].filter(m => m !== modelName);
    await saveShelf(providerId);
}

async function snapshotCurrentProvider(player) {
    const e = els(player);
    const providerId = e.providerRow?.dataset.activeProvider || 'custom';
    if (providerId === 'custom') {
        await persistField(storeKey(player, 'custom', 'endpoint'), e.endpoint.value);
    }
    await persistField(storeKey(player, providerId, 'model'), e.model.value);
    await persistField(storeKey(player, providerId, 'key'), e.apikey.value);
    await persistField(`provider-${player}`, providerId);
    if (providerId === 'openrouter') {
        await persistField(storeKey(player, 'openrouter', 'or-provider'), e.orProvider?.value || '');
        await persistField(storeKey(player, 'openrouter', 'or-fallbacks'), e.orFallbacks?.checked ? '1' : '0');
    }
}

export async function applyProvider(player, providerId) {
    const prov = PROVIDERS[providerId];
    if (!prov) return;

    const e = els(player);
    await snapshotCurrentProvider(player);

    if (prov.endpoint) {
        e.endpoint.value = prov.endpoint;
    } else {
        const savedEp = await readField(storeKey(player, 'custom', 'endpoint'));
        if (savedEp) e.endpoint.value = savedEp;
    }

    const savedModel = await readField(storeKey(player, providerId, 'model'));
    const savedKey = await readField(storeKey(player, providerId, 'key'));

    // Restore last model for this provider; do NOT invent a stale default
    if (savedModel) e.model.value = savedModel;
    else if (shelves[providerId]?.[0]) e.model.value = shelves[providerId][0];
    // else leave whatever is typed

    if (savedKey !== null) {
        e.apikey.value = savedKey;
    } else if (providerId === 'ollama') {
        e.apikey.value = '';
    }

    e.apikey.placeholder = prov.keyPlaceholder;
    if (e.providerRow) e.providerRow.dataset.activeProvider = providerId;

    setActiveChip(e.providerRow, '.provider-btn', providerId);
    await renderModelChips(player, providerId);

    await persistField(`provider-${player}`, providerId);
    await persistField(`endpoint-${player}`, e.endpoint.value);
    await persistField(`model-${player}`, e.model.value);
    await persistField(`apikey-${player}`, e.apikey.value);
    await persistField(storeKey(player, providerId, 'model'), e.model.value);
    await persistField(storeKey(player, providerId, 'key'), e.apikey.value);

    if (providerId === 'openrouter') {
        const savedOrProv = await readField(storeKey(player, 'openrouter', 'or-provider'));
        if (savedOrProv !== null && e.orProvider) e.orProvider.value = savedOrProv;
        const savedFallbacks = await readField(storeKey(player, 'openrouter', 'or-fallbacks'));
        if (savedFallbacks !== null && e.orFallbacks) {
            e.orFallbacks.checked = savedFallbacks === '1' || savedFallbacks === 'true';
        }
    }

    syncOpenRouterRoutingUI(player);
}

export async function applyModel(player, modelName) {
    const e = els(player);
    e.model.value = modelName;
    const providerId = e.providerRow?.dataset.activeProvider || 'custom';
    highlightModel(player, modelName);
    await persistField(`model-${player}`, modelName);
    await persistField(storeKey(player, providerId, 'model'), modelName);
}

function highlightModel(player, modelName) {
    const e = els(player);
    if (!e.modelRow) return;
    e.modelRow.querySelectorAll('.model-chip').forEach(chip => {
        chip.classList.toggle('active', chip.dataset.model === modelName);
    });
}

export async function renderModelChips(player, providerId) {
    const e = els(player);
    if (!e.modelRow) return;

    if (!shelves[providerId]) await loadShelf(providerId);
    const list = shelves[providerId] || [];
    e.modelRow.innerHTML = '';

    // Pin button always first
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'model-pin-btn';
    pinBtn.title = 'Save current model to this provider\'s shelf';
    pinBtn.textContent = '+ Save';
    pinBtn.addEventListener('click', async () => {
        const name = e.model.value.trim();
        if (!name) return;
        const pid = e.providerRow?.dataset.activeProvider || providerId;
        await pinModel(pid, name);
        // Refresh both players' chip rows for this provider
        for (const p of ['a', 'b']) {
            const row = document.getElementById(`provider-row-${p}`);
            if (row?.dataset.activeProvider === pid) {
                await renderModelChips(p, pid);
            }
        }
    });
    e.modelRow.appendChild(pinBtn);

    if (!list.length) {
        const hint = document.createElement('span');
        hint.className = 'model-row-hint';
        hint.textContent = 'no saved models — type one, then + Save';
        e.modelRow.appendChild(hint);
        return;
    }

    for (const m of list) {
        const chip = document.createElement('div');
        chip.className = 'model-chip';
        chip.dataset.model = m;
        if (m === e.model.value) chip.classList.add('active');

        const pick = document.createElement('button');
        pick.type = 'button';
        pick.className = 'model-btn';
        pick.dataset.model = m;
        pick.textContent = shortLabel(m);
        pick.title = m;
        pick.addEventListener('click', () => applyModel(player, m));

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'model-chip-x';
        del.title = `Remove ${m}`;
        del.textContent = '×';
        del.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            const pid = e.providerRow?.dataset.activeProvider || providerId;
            await unpinModel(pid, m);
            for (const p of ['a', 'b']) {
                const row = document.getElementById(`provider-row-${p}`);
                if (row?.dataset.activeProvider === pid) {
                    await renderModelChips(p, pid);
                }
            }
        });

        chip.appendChild(pick);
        chip.appendChild(del);
        e.modelRow.appendChild(chip);
    }
}

export function inferProvider(endpoint) {
    const ep = (endpoint || '').toLowerCase();
    if (ep.includes('localhost:11434') || ep.includes('127.0.0.1:11434')) return 'ollama';
    if (ep.includes('opencode.ai')) return 'opencode';
    if (ep.includes('openrouter.ai')) return 'openrouter';
    return 'custom';
}

export function renderProviderChips(player) {
    const e = els(player);
    if (!e.providerRow) return;
    e.providerRow.innerHTML = '';
    for (const id of PROVIDER_ORDER) {
        const p = PROVIDERS[id];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'provider-btn';
        btn.dataset.id = id;
        btn.dataset.player = player;
        btn.textContent = p.label;
        btn.addEventListener('click', () => applyProvider(player, id));
        e.providerRow.appendChild(btn);
    }
}

/** Pin whatever is in A/B model fields into their active provider shelves. */
export async function pinModelsFromSetup() {
    for (const player of ['a', 'b']) {
        const e = els(player);
        const pid = e.providerRow?.dataset.activeProvider || inferProvider(e.endpoint.value);
        const name = e.model.value.trim();
        if (name) {
            await pinModel(pid, name);
            if (e.providerRow?.dataset.activeProvider === pid) {
                await renderModelChips(player, pid);
            }
        }
    }
}

export async function initProviders() {
    // Load all shelves first
    for (const id of PROVIDER_ORDER) {
        await loadShelf(id);
    }

    for (const player of ['a', 'b']) {
        renderProviderChips(player);
        const e = els(player);

        let providerId = await readField(`provider-${player}`);
        if (!providerId || !PROVIDERS[providerId]) {
            providerId = inferProvider(e.endpoint.value);
        }

        if (e.providerRow) e.providerRow.dataset.activeProvider = providerId;
        setActiveChip(e.providerRow, '.provider-btn', providerId);
        await renderModelChips(player, providerId);

        const savedModel = await readField(storeKey(player, providerId, 'model'));
        if (savedModel) e.model.value = savedModel;
        const savedKey = await readField(storeKey(player, providerId, 'key'));
        if (savedKey !== null && savedKey !== undefined) e.apikey.value = savedKey;

        const savedOrProv = await readField(storeKey(player, 'openrouter', 'or-provider'));
        if (savedOrProv !== null && e.orProvider) e.orProvider.value = savedOrProv;
        const savedOrFallbacks = await readField(storeKey(player, 'openrouter', 'or-fallbacks'));
        if (savedOrFallbacks !== null && e.orFallbacks) {
            e.orFallbacks.checked = savedOrFallbacks === '1' || savedOrFallbacks === 'true';
        }

        const prov = PROVIDERS[providerId];
        if (prov?.endpoint && !e.endpoint.value) e.endpoint.value = prov.endpoint;
        if (prov) e.apikey.placeholder = prov.keyPlaceholder;
        highlightModel(player, e.model.value);
        syncOpenRouterRoutingUI(player);

        e.endpoint.addEventListener('change', async () => {
            const inferred = inferProvider(e.endpoint.value);
            if (inferred !== (e.providerRow.dataset.activeProvider || '')) {
                e.providerRow.dataset.activeProvider = inferred;
                setActiveChip(e.providerRow, '.provider-btn', inferred);
                await renderModelChips(player, inferred);
                await persistField(`provider-${player}`, inferred);
            }
            syncOpenRouterRoutingUI(player);
            const pid = e.providerRow.dataset.activeProvider || 'custom';
            if (pid === 'custom') {
                await persistField(storeKey(player, 'custom', 'endpoint'), e.endpoint.value);
            }
        });

        e.model.addEventListener('input', () => highlightModel(player, e.model.value));
        e.model.addEventListener('change', async () => {
            const pid = e.providerRow.dataset.activeProvider || 'custom';
            await persistField(storeKey(player, pid, 'model'), e.model.value);
        });
        // Enter in model field = pin
        e.model.addEventListener('keydown', async (ev) => {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                const pid = e.providerRow?.dataset.activeProvider || 'custom';
                const name = e.model.value.trim();
                if (!name) return;
                await pinModel(pid, name);
                for (const p of ['a', 'b']) {
                    const row = document.getElementById(`provider-row-${p}`);
                    if (row?.dataset.activeProvider === pid) await renderModelChips(p, pid);
                }
            }
        });

        e.apikey.addEventListener('change', async () => {
            const pid = e.providerRow.dataset.activeProvider || 'custom';
            await persistField(storeKey(player, pid, 'key'), e.apikey.value);
        });

        e.orProvider?.addEventListener('change', async () => {
            await persistField(storeKey(player, 'openrouter', 'or-provider'), e.orProvider.value);
        });
        e.orFallbacks?.addEventListener('change', async () => {
            await persistField(storeKey(player, 'openrouter', 'or-fallbacks'), e.orFallbacks.checked ? '1' : '0');
        });
        e.orFetchBtn?.addEventListener('click', () => fetchAndShowOpenRouterProviders(player));
    }
}
