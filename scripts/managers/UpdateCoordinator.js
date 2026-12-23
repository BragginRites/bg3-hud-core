/**
 * Update Coordinator
 * Handles Foundry hooks and coordinates targeted updates
 * Monitors single hudState flag for simplified state management
 * Multi-user sync: updateActor hook triggers _reconcileWithServerState for remote clients
 */
import { BG3HUD_API } from '../utils/registry.js';
import { ControlsManager } from './ControlsManager.js';
import { ContainerTypeDetector } from './ContainerTypeDetector.js';
import { Logger } from '../utils/logger.js';
import { NOTICE_FILLS, isEmptyNotice, resolveNotice } from '../notice/resolveNotice.js';

export class UpdateCoordinator {
    constructor(options = {}) {
        this.hotbarApp = options.hotbarApp;
        this.persistenceManager = options.persistenceManager;
        this.moduleId = 'bg3-hud-core';
        this.flagName = 'hudState';
    }

    /**
     * Register all Foundry hooks.
     * Stores hook IDs for proper cleanup via unregisterHooks().
     */
    registerHooks() {
        if (this._hookIds) {
            Logger.warn('UpdateCoordinator hooks already registered, skipping');
            return;
        }

        this._hookIds = new Map();

        this._hookIds.set('controlToken', Hooks.on('controlToken', this._onControlToken.bind(this)));
        this._hookIds.set('updateToken', Hooks.on('updateToken', this._onUpdateToken.bind(this)));
        this._hookIds.set('updateActor', Hooks.on('updateActor', this._onUpdateActor.bind(this)));
        this._hookIds.set('updateCombat', Hooks.on('updateCombat', this._onUpdateCombat.bind(this)));
        this._hookIds.set('combatStart', Hooks.on('combatStart', this._onCombatStateChange.bind(this)));
        this._hookIds.set('combatRound', Hooks.on('combatRound', this._onCombatStateChange.bind(this)));
        this._hookIds.set('combatTurn', Hooks.on('combatTurn', this._onCombatStateChange.bind(this)));
        this._hookIds.set('deleteCombat', Hooks.on('deleteCombat', this._onCombatStateChange.bind(this)));

        // Canvas ready hook - check for pre-selected tokens on page load
        this._hookIds.set('canvasReady', Hooks.on('canvasReady', this._onCanvasReady.bind(this)));

        // Active effects hooks
        this._hookIds.set('createActiveEffect', Hooks.on('createActiveEffect', this._onActiveEffectChange.bind(this)));
        this._hookIds.set('updateActiveEffect', Hooks.on('updateActiveEffect', this._onActiveEffectChange.bind(this)));
        this._hookIds.set('deleteActiveEffect', Hooks.on('deleteActiveEffect', this._onActiveEffectChange.bind(this)));

        // Item hooks to react to quantity / uses changes immediately
        // Note: createItem and deleteItem are handled by ItemUpdateManager
        // We only handle updateItem here for UI refresh of existing items
        this._hookIds.set('updateItem', Hooks.on('updateItem', this._onEmbeddedItemChange.bind(this)));
    }

    /**
     * Unregister all Foundry hooks.
     * Called during destroy to prevent memory leaks from duplicate listeners.
     */
    unregisterHooks() {
        if (!this._hookIds) return;

        for (const [hookName, hookId] of this._hookIds) {
            Hooks.off(hookName, hookId);
        }
        this._hookIds = null;
    }

    /**
     * Handle token control
     * @param {Token} token
     * @param {boolean} controlled
     * @private
     */
    async _onControlToken(_token, controlled) {
        const hud = this.hotbarApp.hudOnScreen;
        const selected = hud.controlled();
        const play = hud.playSheetToken();

        // Deselect-lock keeps the play sheet only when the canvas selection is empty.
        // Two or more Tokens (any kind) still follow the zero-or-several rule.
        if (!controlled
            && ControlsManager.isSettingLocked('deselect')
            && this.hotbarApp.currentToken
            && selected.length === 0) {
            return;
        }

        // GM Hotbar override stays until selection is exactly one creature Token.
        if (this.hotbarApp.overrideGMHotbar && game.settings.get('bg3-hud-core', 'enableGMHotbar')) {
            if (play) {
                await hud.showToken(play);
            }
            return;
        }

        if (play) {
            if (this.hotbarApp.currentToken?.id === play.id
                && this.hotbarApp.currentActor?.id === play.actor?.id
                && this.hotbarApp.getHotbarContainer()
                && this.hotbarApp.rendered
                && !this.hotbarApp.overrideGMHotbar) {
                this.hotbarApp.currentToken = play;
                this.hotbarApp.currentActor = play.actor;
                this.hotbarApp._finalizeRenderVisibility();
                return;
            }
            await hud.showToken(play);
            return;
        }

        if (!this.hotbarApp.currentToken && !this.hotbarApp.overrideGMHotbar) {
            return;
        }

        if (selected.length > 1) {
            Logger.debug('Multiple Tokens controlled');
        }
        await hud.showNotOneToken();
    }

    /**
     * Handle canvas ready - check for pre-selected tokens
     * Called when the canvas is first rendered or when switching scenes
     * Fixes issue where HUD doesn't render when player reloads with token already selected
     * @private
     */
    async _onCanvasReady() {
        await new Promise(resolve => setTimeout(resolve, 50));

        const hud = this.hotbarApp.hudOnScreen;
        const next = hud.playSheetToken();

        const prevTokenId = this.hotbarApp.currentToken?.id ?? null;
        const prevActorId = this.hotbarApp.currentActor?.id ?? null;
        const nextTokenId = next?.id ?? null;
        const nextActorId = next?.actor?.id ?? null;
        const contextUnchanged = prevTokenId === nextTokenId && prevActorId === nextActorId;

        // ready() may have already rendered this exact context; skip a second apply.
        if (contextUnchanged
            && this.hotbarApp.rendered
            && this.hotbarApp.getHotbarContainer()) {
            return;
        }

        if (next) {
            await hud.showToken(next);
        } else {
            await hud.showNotOneToken();
        }
    }

    /**
     * Handle token update
     * @param {Token} token
     * @param {Object} changes
     * @private
     */
    async _onUpdateToken(token, changes) {
        if (token?.id !== this.hotbarApp.currentToken?.id) return;

        // Token tweaks and control changes often emit updateToken with fields that do not
        // require a HUD rebuild. A bare refresh() runs the fade + full teardown, which
        // visibly flashes right after soft token swap (controlToken).
        //
        // IMPORTANT: do NOT ignore `delta` - dnd5e wild shape / polymorph writes the
        // transformed actor through ActorDelta on the TokenDocument. Ignoring it leaves
        // the HUD stuck on the pre-transform sheet until a manual token reselect.
        const ignoredProperties = [
            'x', 'y', 'rotation', 'hidden', 'elevation',
            'alpha', 'sort', 'width', 'height', 'scale',
            'lockRotation', 'mirrorX', 'mirrorY', 'tint',
            'displayName', 'displayBars', 'bar1', 'bar2', 'disposition',
            'flags', 'actor', 'effects', 'ring', 'ovrl', 'subject'
        ];
        const changedKeys = Object.keys(changes || {});
        // A Token pointed at a different Actor (dnd5e wild shape / polymorph on a linked
        // Actor, and reverting) is a new creature, whatever else the update carries.
        const actorSwapped = changedKeys.includes('actorId');
        const shouldIgnore = !actorSwapped && (changedKeys.length === 0
            || changedKeys.every(key => ignoredProperties.includes(key)));

        if (shouldIgnore) {
            return;
        }

        // Same Token, new creature identity (e.g. wild shape delta): still this Token's play sheet.
        // updateToken receives a TokenDocument; keep the canvas Token as currentToken.
        await this.hotbarApp.hudOnScreen.showToken(this.hotbarApp.currentToken);
    }

    /**
     * Handle actor update
     * Routes to targeted update handlers based on what changed
     * @param {Actor} actor
     * @param {Object} changes
     * @private
     */
    async _onUpdateActor(actor, changes) {
        // Only handle updates for the current actor
        if (actor !== this.hotbarApp.currentActor) return;

        // Check if hudState flag changed
        const hudStateChanged = changes?.flags?.[this.moduleId]?.[this.flagName];

        if (hudStateChanged) {
            // If we just saved locally, skip reload to prevent flicker
            if (this.persistenceManager.shouldSkipReload()) {
                return;
            }

            // Server state changed from another source (another user saved)
            // This is our authoritative reconciliation point
            // The server state is the source of truth - reconcile our UI to match
            await this._reconcileWithServerState(actor);
            return;
        }

        // Actor flag deltas keyed by adapter module (`flags[adapter.MODULE_ID]`)
        // live on the same notice as system paths. Do not short-circuit.
        const adapter = BG3HUD_API.getActiveAdapter();
        let notice;
        try {
            notice = resolveNotice(adapter, changes, actor);
        } catch (e) {
            Logger.error('resolveNotice failed:', e);
            notice = resolveNotice(null, changes, actor);
        }
        await this.applyNotice(actor, notice);
    }

    /**
     * Apply a play-sheet notice as targeted visual updates. Not a HUD rebuild.
     * @param {Actor} actor
     * @param {{ fills?: string[], extras?: string[], cells?: 'all' | { parked: string[] } }} notice
     */
    async applyNotice(actor, notice) {
        if (isEmptyNotice(notice)) {
            Logger.debug('UpdateCoordinator: Unhandled actor change (no notice):', notice);
            return;
        }

        const fills = new Set(notice.fills || []);
        const extras = notice.extras || [];

        if (fills.has(NOTICE_FILLS.FACE)) {
            const portrait = this.hotbarApp.getPortraitContainer();
            if (portrait && typeof portrait.render === 'function') {
                await portrait.render();
            }
        }
        if (fills.has(NOTICE_FILLS.VITALS) && !fills.has(NOTICE_FILLS.FACE)) {
            await this._handleHealthChange();
        }

        if (fills.has(NOTICE_FILLS.FILTER)) {
            await this._handleResourceChange();
        }
        if (fills.has(NOTICE_FILLS.CHARACTER_INFO)) {
            await this._handleAbilityChange();
        }
        if (fills.has(NOTICE_FILLS.PASSIVES)) {
            const passives = this.hotbarApp.getPassivesContainer();
            if (passives && typeof passives.render === 'function') {
                await passives.render();
            }
        }
        if (fills.has(NOTICE_FILLS.WEAPON_SET)) {
            const weaponSets = this.hotbarApp.getWeaponSetContainer();
            if (weaponSets && typeof weaponSets.render === 'function') {
                await weaponSets.render();
            }
        }
        if (fills.has(NOTICE_FILLS.ACTIVE_EFFECTS)) {
            const effects = this.hotbarApp.getActiveEffectsContainer();
            if (effects && typeof effects.render === 'function') {
                await effects.render();
            }
        }
        if (fills.has(NOTICE_FILLS.REST)) {
            const actionButtons = this.hotbarApp.getActionButtonsContainer();
            if (actionButtons && typeof actionButtons.render === 'function') {
                await actionButtons.render();
            }
        }

        for (const extraId of extras) {
            const extra = this.hotbarApp.getRegisteredContainer(extraId);
            if (!extra) continue;
            if (typeof extra.updateButtons === 'function') {
                extra.updateButtons();
            } else if (typeof extra.render === 'function') {
                await extra.render();
            }
        }

        if (notice.cells) {
            this._applyCellPlayStateDeferred(notice.cells);
        }
    }

    /**
     * Re-transform parked Cells (or every Cell) so uses, quantity, and Spent match the actor.
     * @param {'all' | { parked: string[] }} cells
     */
    applyCellPlayState(cells) {
        this._applyCellPlayStateDeferred(cells);
    }

    _applyCellPlayStateDeferred(cells) {
        queueMicrotask(() => {
            this._applyCellPlayState(cells).catch((e) => {
                Logger.error('applyCellPlayState failed:', e);
            });
        });
    }

    async _applyCellPlayState(cells) {
        if (!cells) return;
        if (cells === 'all') {
            const seen = new Set();
            const jobs = [];
            for (const cell of this._iterAllCells()) {
                const uuid = cell?.data?.uuid;
                if (!uuid || seen.has(uuid)) continue;
                seen.add(uuid);
                jobs.push(this._refreshPlayStateForCell(cell));
            }
            await Promise.all(jobs);
            return;
        }
        const parked = cells.parked || [];
        await Promise.all(parked.map((uuid) => this._refreshPlayStateForUuid(uuid)));
    }

    async _refreshPlayStateForCell(cell) {
        const adapter = BG3HUD_API.getActiveAdapter();
        const data = cell?.data;
        if (!data) return;
        if (data.type === 'Macro') return;
        if (data.type === 'CrucibleAction' && typeof adapter?.transformActionToCellData === 'function') {
            const actor = data.actorUuid
                ? await fromUuid(data.actorUuid)
                : this.hotbarApp.currentActor;
            const action = actor?.actions?.[data.actionId];
            if (!action) return;
            const fresh = await adapter.transformActionToCellData(action, actor);
            if (fresh && data.uuid) await this._refreshCellsByUuid(data.uuid, fresh);
            return;
        }
        if (data.uuid) await this._refreshPlayStateForUuid(data.uuid);
    }

    async _refreshPlayStateForUuid(uuid) {
        if (!uuid) return;
        const adapter = BG3HUD_API.getActiveAdapter();
        let doc = null;
        try {
            doc = await fromUuid(uuid);
        } catch (e) {
            Logger.debug('applyCellPlayState: fromUuid failed', uuid, e);
            return;
        }
        if (!doc) return;
        let fresh = null;
        if (typeof adapter?.transformActivityToCellData === 'function' && doc.item) {
            fresh = await adapter.transformActivityToCellData(doc);
        } else if (typeof adapter?.transformItemToCellData === 'function' && doc.documentName !== 'Macro') {
            fresh = await adapter.transformItemToCellData(doc);
        }
        if (fresh) await this._refreshCellsByUuid(uuid, fresh);
    }

    /**
     * Apply unified HUD state to existing grid components (no Application teardown).
     * Used for soft token swaps and any caller that has already loaded/hydrated `state`.
     * @param {Object} state - Full hudState object from PersistenceManager
     */
    async applyUnifiedState(state) {
        if (!state) return;

        // Update hotbar grids (multiple grids)
        if (this.hotbarApp.getHotbarContainer() && state.hotbar?.grids) {
            const hotbar = this.hotbarApp.getHotbarContainer();
            hotbar.grids = state.hotbar.grids;

            for (let i = 0; i < hotbar.grids.length; i++) {
                const gridData = hotbar.grids[i];
                const gridContainer = hotbar.gridContainers[i];
                if (gridContainer) {
                    gridContainer.rows = gridData.rows;
                    gridContainer.cols = gridData.cols;
                    gridContainer.items = gridData.items;
                    if (gridData.cols === 0) {
                        gridContainer.element.style.display = 'none';
                    } else {
                        gridContainer.element.style.display = '';
                    }
                    await gridContainer.render();
                }
            }
        }

        // Update weapon sets (multiple grids)
        if (this.hotbarApp.getWeaponSetContainer() && state.weaponSets?.sets) {
            const weaponSets = this.hotbarApp.getWeaponSetContainer();
            weaponSets.weaponSets = state.weaponSets.sets;

            for (let i = 0; i < weaponSets.weaponSets.length; i++) {
                const setData = weaponSets.weaponSets[i];
                const gridContainer = weaponSets.gridContainers[i];
                if (gridContainer) {
                    gridContainer.items = setData.items;
                    await gridContainer.render();
                }
            }

            if (state.weaponSets.activeSet !== undefined && typeof weaponSets.setActiveSet === 'function') {
                await weaponSets.setActiveSet(state.weaponSets.activeSet, true);
            }
        }

        // Update quick access (normalised as array of grids)
        if (this.hotbarApp.getQuickAccessContainer() && state.quickAccess?.grids?.length) {
            const quickAccess = this.hotbarApp.getQuickAccessContainer();
            quickAccess.grids = state.quickAccess.grids;

            const gridData = quickAccess.grids[0];
            const gridContainer = quickAccess.gridContainers[0];
            if (gridContainer && gridData) {
                gridContainer.rows = gridData.rows;
                gridContainer.cols = gridData.cols;
                gridContainer.items = gridData.items;
                await gridContainer.render();
            }
        }
    }

    /**
     * Handle health/death save changes
     * Targeted update: only update portrait container
     * @returns {Promise<boolean>} True if handled
     * @private
     */
    async _handleHealthChange() {
        const portraitContainer = this.hotbarApp.getPortraitContainer();
        if (portraitContainer) {
            if (typeof portraitContainer.updateHealth === 'function') {
                await portraitContainer.updateHealth();
            }
            // Also update portrait data badges (AC, HP, Speed, etc.)
            if (typeof portraitContainer.updatePortraitData === 'function') {
                await portraitContainer.updatePortraitData();
            }
            return true;
        }
        return false;
    }

    /**
     * Handle resource changes (filters strip: slots, focus, ki, etc.)
     * Targeted update: only update filter container
     * @returns {Promise<boolean>} True if handled
     * @private
     */
    async _handleResourceChange() {
        const filters = this.hotbarApp.getFilterContainer();
        if (filters && typeof filters.update === 'function') {
            await filters.update();
            return true;
        }
        return false;
    }

    /**
     * Handle ability score changes
     * Targeted update: only update info container
     * @returns {Promise<boolean>} True if handled
     * @private
     */
    async _handleAbilityChange() {
        const infoContainer = this.hotbarApp.getInfoContainer();
        if (infoContainer && typeof infoContainer.update === 'function') {
            await infoContainer.update();
            return true;
        }
        return false;
    }

    /**
     * Handle combat update
     * @param {Combat} combat
     * @param {Object} changes
     * @private
     */
    async _onUpdateCombat(combat, changes) {
        // Update action button visibility (no need for full refresh)
        this._updateActionButtonsVisibility();

        // Reset filters when turn changes
        if (changes.turn !== undefined || changes.round !== undefined) {
            this._resetFilters();
        }
    }

    /**
     * Handle combat state changes (start/end/turn)
     * Update action buttons visibility and reset filters
     * @private
     */
    _onCombatStateChange() {
        this._updateActionButtonsVisibility();
        this._resetFilters();
    }

    /**
     * Update action buttons visibility based on combat state
     * @private
     */
    _updateActionButtonsVisibility() {
        const actionButtons = this.hotbarApp.getActionButtonsContainer();
        if (actionButtons && typeof actionButtons.updateVisibility === 'function') {
            actionButtons.updateVisibility();
        }
    }

    /**
     * Reset filter container used filters
     * Called on turn start and combat end
     * @private
     */
    _resetFilters() {
        const filters = this.hotbarApp.getFilterContainer();
        if (filters && typeof filters.resetUsedFilters === 'function') {
            filters.resetUsedFilters();
        }
    }

    /**
     * React to embedded Item changes (uses, quantity, etc.)
     * Focused on UI refresh for items already in the hotbar
     * Item creation/deletion and hotbar data updates are handled by ItemUpdateManager
     * @private
     */
    async _onEmbeddedItemChange(item, changes, options, userId) {
        // Only react for current actor's items
        const parent = item?.parent;
        if (!parent || parent !== this.hotbarApp.currentActor) return;

        // Skip if this is a creation/deletion (handled by ItemUpdateManager)
        // We only care about updates to existing items (quantity, uses, etc.)
        if (!changes || Object.keys(changes).length === 0) return;

        // Skip if only equipped state changed (cosmetic change, no UI update needed)
        if (changes.system && Object.keys(changes.system).length === 1 && changes.system.hasOwnProperty('equipped')) {
            return;
        }

        // Check if item exists in hotbar before refreshing
        const existingLocation = this.persistenceManager.findUuidInHud(item.uuid);
        if (!existingLocation) {
            // Not in HUD yet — ItemUpdateManager.updateItem may add via adapter membership policy
            return;
        }

        // Refresh only cells showing this UUID.
        try {
            const adapter = BG3HUD_API.getActiveAdapter();
            const transformedData = adapter?.transformItemToCellData
                ? await adapter.transformItemToCellData(item)
                : { uuid: item.uuid, name: item.name, img: item.img, type: 'Item' };
            await this._refreshCellsByUuid(item.uuid, transformedData);
        } catch (e) {
            Logger.error('UpdateCoordinator: Failed to handle embedded item change', e);
            if (this.hotbarApp.currentToken) {
                await this.hotbarApp.hudOnScreen.showToken(this.hotbarApp.currentToken);
            } else {
                await this.hotbarApp.refresh();
            }
        }
    }

    async _refreshCellsByUuid(uuid, freshData) {
        if (!uuid) return false;
        const updates = [];
        let anyChanged = false;
        for (const cell of this._iterAllCells()) {
            if (!cell?.data?.uuid || cell.data.uuid !== uuid) continue;
            anyChanged = true;
            const mergedData = { ...cell.data, ...freshData };
            updates.push(cell.setData(mergedData, { skipSave: true }));
            const grid = this._findGridForCell(cell);
            if (grid) {
                grid.items[cell.getSlotKey()] = mergedData;
            }
        }
        if (updates.length) {
            await Promise.all(updates);
        }
        this._patchPersistedPlayState(uuid, freshData);
        return anyChanged;
    }

    _patchPersistedPlayState(uuid, freshData) {
        const state = this.persistenceManager?.state;
        if (!state || !uuid || !freshData) return;
        const patchItems = (items) => {
            if (!items) return;
            for (const [slotKey, data] of Object.entries(items)) {
                if (data?.uuid === uuid) {
                    items[slotKey] = { ...data, ...freshData };
                }
            }
        };
        for (const grid of state.hotbar?.grids || []) patchItems(grid.items);
        for (const set of state.weaponSets?.sets || []) patchItems(set.items);
        for (const grid of state.quickAccess?.grids || []) patchItems(grid.items);
        for (const view of state.views?.list || []) {
            for (const grid of view.hotbarState?.hotbar?.grids || []) patchItems(grid.items);
        }
    }

    *_iterAllCells() {
        const hotbarGrids = this.hotbarApp.getHotbarContainer()?.gridContainers || [];
        for (const grid of hotbarGrids) {
            for (const cell of grid?.cells || []) yield cell;
        }
        const weaponGrids = this.hotbarApp.getWeaponSetContainer()?.gridContainers || [];
        for (const grid of weaponGrids) {
            for (const cell of grid?.cells || []) yield cell;
        }
        const quickGrids = this.hotbarApp.getQuickAccessContainer()?.gridContainers || [];
        for (const grid of quickGrids) {
            for (const cell of grid?.cells || []) yield cell;
        }
    }

    _findGridForCell(cell) {
        return ContainerTypeDetector.getGridContainer(this.hotbarApp, cell.containerType, cell.containerIndex);
    }

    /**
     * Handle active effect changes
     * Targeted update: only update active effects container
     * @param {ActiveEffect} effect
     * @param {Object} changes
     * @private
     */
    async _onActiveEffectChange(effect, changes) {
        // Only update if the effect belongs to the current actor
        if (effect.parent === this.hotbarApp.currentActor) {
            // Targeted update: just re-render the active effects container
            if (this.hotbarApp.getActiveEffectsContainer()) {
                await this.hotbarApp.getActiveEffectsContainer().render();
            }
            // Also update info container - active effects can change ability scores, skills, etc.
            await this._handleAbilityChange();

            const filters = this.hotbarApp.getFilterContainer();
            if (filters && typeof filters.syncUsedActionFilters === 'function') {
                filters.syncUsedActionFilters(effect);
            }
        }
    }

    /**
     * Reconcile local UI state with authoritative server state
     * Called when hudState flag changes from another user's save
     * This is the core multi-user sync mechanism: Foundry broadcasts flag changes
     * to all clients via updateActor hook, and we update the UI to match.
     * @param {Actor} actor - The actor whose state changed
     * @private
     */
    async _reconcileWithServerState(actor) {
        // Get the authoritative server state
        const serverState = actor.getFlag(this.moduleId, this.flagName);
        if (!serverState) return;

        // Clone then hydrate so legacy cell types (e.g. type: 'spell') and stale
        // uses/quantity are normalized before applying to the live UI.
        let state = foundry.utils.deepClone(serverState);
        if (typeof this.persistenceManager.hydrateState === 'function') {
            state = await this.persistenceManager.hydrateState(state);
        }

        // Update persistence manager's cached state
        this.persistenceManager.state = state;

        // Compare and update UI components to match server state
        // This is a lightweight reconciliation - only update what differs
        await this._reconcileHotbarGrids(state);
        await this._reconcileWeaponSets(state);
        await this._reconcileQuickAccess(state);
    }

    /**
     * Reconcile hotbar grids with server state
     * @param {Object} serverState - Authoritative server state
     * @private
     */
    async _reconcileHotbarGrids(serverState) {
        const hotbar = this.hotbarApp.getHotbarContainer();
        if (!hotbar || !serverState.hotbar?.grids) return;

        const updates = [];

        for (let i = 0; i < serverState.hotbar.grids.length; i++) {
            const serverGrid = serverState.hotbar.grids[i];
            const gridContainer = hotbar.gridContainers[i];

            if (!gridContainer) continue;

            // Check if grid config differs
            const configChanged = gridContainer.rows !== serverGrid.rows ||
                gridContainer.cols !== serverGrid.cols;

            // Check if items differ (deep comparison would be expensive, so just replace)
            const itemsChanged = JSON.stringify(gridContainer.items) !== JSON.stringify(serverGrid.items);

            if (configChanged || itemsChanged) {
                // Update grid container
                if (hotbar.grids[i]) {
                    hotbar.grids[i].rows = serverGrid.rows;
                    hotbar.grids[i].cols = serverGrid.cols;
                    hotbar.grids[i].items = serverGrid.items;
                }

                gridContainer.rows = serverGrid.rows;
                gridContainer.cols = serverGrid.cols;
                gridContainer.items = serverGrid.items || {};

                updates.push(gridContainer.render());
            }
        }

        if (updates.length > 0) {
            await Promise.all(updates);
        }
    }

    /**
     * Reconcile weapon sets with server state
     * @param {Object} serverState - Authoritative server state
     * @private
     */
    async _reconcileWeaponSets(serverState) {
        const weaponSets = this.hotbarApp.getWeaponSetContainer();
        if (!weaponSets || !serverState.weaponSets?.sets) return;

        const updates = [];

        for (let i = 0; i < serverState.weaponSets.sets.length; i++) {
            const serverSet = serverState.weaponSets.sets[i];
            const gridContainer = weaponSets.gridContainers[i];

            if (!gridContainer) continue;

            // Check if items differ
            const itemsChanged = JSON.stringify(gridContainer.items) !== JSON.stringify(serverSet.items);

            if (itemsChanged) {
                if (weaponSets.weaponSets[i]) {
                    weaponSets.weaponSets[i].items = serverSet.items;
                }
                gridContainer.items = serverSet.items || {};
                updates.push(gridContainer.render());
            }
        }

        // Check if active set differs
        if (serverState.weaponSets.activeSet !== undefined &&
            weaponSets.getActiveSet &&
            weaponSets.getActiveSet() !== serverState.weaponSets.activeSet) {
            await weaponSets.setActiveSet(serverState.weaponSets.activeSet, true);
        }

        if (updates.length > 0) {
            await Promise.all(updates);
        }
    }

    /**
     * Reconcile quick access with server state
     * @param {Object} serverState - Authoritative server state
     * @private
     */
    async _reconcileQuickAccess(serverState) {
        const quickAccess = this.hotbarApp.getQuickAccessContainer();
        if (!quickAccess || !serverState.quickAccess?.grids?.[0]) return;

        const serverGrid = serverState.quickAccess.grids[0];
        const gridContainer = quickAccess.gridContainers[0];

        if (!gridContainer) return;

        // Check if items differ
        const itemsChanged = JSON.stringify(gridContainer.items) !== JSON.stringify(serverGrid.items);

        if (itemsChanged) {
            if (quickAccess.grids?.[0]) {
                quickAccess.grids[0].items = serverGrid.items;
            }
            gridContainer.items = serverGrid.items || {};
            await gridContainer.render();
        }
    }

}

