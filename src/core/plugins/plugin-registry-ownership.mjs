'use strict';

// Plugin ownership ledger and unload/release mechanics. The registry keeps
// thin wrappers; the state machine lives here so plugin-registry.mjs stays
// under the 800-line hard cap.

export function beginPluginLoad(registry, pluginName) {
  registry._loadingPlugin = pluginName || null;
}

export function endPluginLoad(registry) {
  registry._loadingPlugin = null;
}

export function recordPluginOwnership(registry, pluginName, kind, key, restore) {
  let owner = pluginName || registry._loadingPlugin;
  if (!owner)
    return;
  pluginName = owner;

  let list = registry._pluginOwnership.get(pluginName);
  if (!list) {
    list = [];
    registry._pluginOwnership.set(pluginName, list);
  }
  list.push({ kind, key, restore });
}

export function listOwnedRegistrations(registry, pluginName) {
  return (registry._pluginOwnership.get(pluginName) || []).map((entry) => ({ kind: entry.kind, key: entry.key }));
}

// Undo everything a plugin registered, then release the resources it opened.
// Reverse order, because the ledger is chronological: the newest registration is
// the one on top of the stack and must come off first. Never throws - a resource
// that fails to close must not prevent the rest from being released.
//
// `since` replays only the ledger entries at or after that index. A failed load
// passes the depth it snapshotted before it touched anything, so it undoes its own
// partial registrations without taking down the ones an earlier load made under the
// same name. A partial release also leaves the lazily created authority and scoped
// database alone: those belong to the plugin as a whole, and the surviving load's
// owner still needs them.
export async function releasePlugin(registry, pluginName, { logger = registry.logger, since = 0 } = {}) {
  if (!pluginName)
    return false;

  let owned = registry._pluginOwnership.get(pluginName) || [];
  // A non-zero snapshot means an earlier load already owns part of this ledger, so
  // only the entries added since that snapshot are this load's to undo.
  let partial = Number.isInteger(since) && since > 0;
  let replay = partial ? owned.slice(since) : owned;

  if (partial) {
    if (owned.length > since)
      registry._pluginOwnership.set(pluginName, owned.slice(0, since));
  } else {
    registry._pluginOwnership.delete(pluginName);
  }

  for (let entry of [ ...replay ].reverse()) {
    try {
      entry.restore();
    } catch (error) {
      logger?.warn?.(`releasePlugin("${pluginName}"): could not undo ${entry.kind} "${String(entry.key)}": ${error?.message || error}`);
    }
  }

  // A partial release leaves the lazily created resources and the service instances
  // alone: they are not registrations, and a surviving load under the same name still
  // needs them. Nothing a failed load registered can own an instance anyway -
  // initializePluginServices() runs after loadPlugins() - so its service entries are
  // fully undone by the ledger replay above.
  if (partial)
    return true;

  await registry.releasePluginServices(pluginName);

  // Lazily created resources are not registrations, so they are not in the ledger,
  // but they hold a pool reference and a cache slot that would outlive the plugin.
  registry._pluginAuthorities?.delete(pluginName);

  let handle = registry._pluginDatabases?.get(pluginName);
  if (handle) {
    registry._pluginDatabases.delete(pluginName);
    try {
      if (typeof handle.close === "function")
        await handle.close();
    } catch (error) {
      logger?.warn?.(`releasePlugin("${pluginName}"): closing the scoped database failed: ${error?.message || error}`);
    }
  }

  return true;
}
