/**
 * "Send my settings to players": the GM snapshots their own per-client HUD
 * settings into one world setting, and each player applies that snapshot once.
 * Players can still change anything afterwards; sending again applies again.
 */

const CORE_ID = 'bg3-hud-core';

/** Per-client keys that are bookkeeping or personal state, never shared. */
const NOT_SHARED = new Set([
    `${CORE_ID}.uiEnabled`,
    `${CORE_ID}.debugLogging`,
    `${CORE_ID}.sharedSettingsStamp`,
    // Each player's own HUD locks
    `${CORE_ID}.lockSettings`,
    `${CORE_ID}.masterLockEnabled`,
    // Legacy theme store, migrated into themeGeneral
    `${CORE_ID}.themeCustom`
]);

/**
 * @param {Iterable<[string, {scope?: string}]>} registry - `game.settings.settings` entries
 * @returns {string[]} Full `module.key` ids that may be shared
 */
export function shareableSettingIds(registry) {
    const ids = [];
    for (const [id, setting] of registry) {
        if (!id.startsWith('bg3-hud-') || setting?.scope !== 'client') continue;
        if (NOT_SHARED.has(id) || id.split('.')[1].startsWith('_')) continue;
        ids.push(id);
    }
    return ids;
}

function splitId(id) {
    const dot = id.indexOf('.');
    return [id.slice(0, dot), id.slice(dot + 1)];
}

/** GM: copy this client's HUD settings to the world. */
export async function sendSettingsToPlayers() {
    if (!game.user.isGM) return;
    const values = {};
    for (const id of shareableSettingIds(game.settings.settings)) {
        values[id] = game.settings.get(...splitId(id));
    }
    await game.settings.set(CORE_ID, 'sharedPlayerSettings', { stamp: Date.now(), values });
}

/**
 * Player: apply the GM's snapshot if this client has not already.
 * @returns {Promise<boolean>} True when a new snapshot was applied
 */
export async function applySharedSettings() {
    if (game.user.isGM) return false;
    const shared = game.settings.get(CORE_ID, 'sharedPlayerSettings');
    if (!shared?.stamp || shared.stamp === game.settings.get(CORE_ID, 'sharedSettingsStamp')) return false;

    const allowed = new Set(shareableSettingIds(game.settings.settings));
    for (const [id, value] of Object.entries(shared.values || {})) {
        if (!allowed.has(id)) continue;
        const [moduleId, key] = splitId(id);
        if (JSON.stringify(game.settings.get(moduleId, key)) === JSON.stringify(value)) continue;
        try {
            await game.settings.set(moduleId, key, value);
        } catch (error) {
            console.warn(`bg3-hud-core | Could not apply shared setting ${id}`, error);
        }
    }
    await game.settings.set(CORE_ID, 'sharedSettingsStamp', shared.stamp);
    return true;
}
