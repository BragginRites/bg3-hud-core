import test from 'node:test';
import assert from 'node:assert/strict';
import { shareableSettingIds } from './sharedSettings.js';

test('shares only per-client BG3 HUD settings', () => {
    const registry = new Map([
        ['bg3-hud-core.uiScale', { scope: 'client' }],
        ['bg3-hud-dnd5e.showItemNames', { scope: 'client' }],
        ['bg3-hud-core.enableGMHotbar', { scope: 'world' }],
        ['bg3-hud-core.debugLogging', { scope: 'client' }],
        ['bg3-hud-core.sharedSettingsStamp', { scope: 'client' }],
        ['bg3-hud-dnd5e._internal', { scope: 'client' }],
        ['dnd5e.theme', { scope: 'client' }]
    ]);
    assert.deepEqual(shareableSettingIds(registry), [
        'bg3-hud-core.uiScale',
        'bg3-hud-dnd5e.showItemNames'
    ]);
});
