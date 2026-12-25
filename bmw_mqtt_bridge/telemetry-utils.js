'use strict';

const crypto = require('crypto');

const MAX_TELEMETRY_AGE_MS = 6 * 60 * 60 * 1000;

function sanitizeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function keyAvailabilityTopic(prefix, vin, key) {
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  return `${prefix}${vin}/bridge/keys/${hash}/availability`;
}

function availabilityConfig(prefix, vin, key) {
  return {
    availability_mode: 'all',
    availability: [
      { topic: `${prefix}bridge/availability`, payload_available: 'online', payload_not_available: 'offline' },
      { topic: keyAvailabilityTopic(prefix, vin, key), payload_available: 'online', payload_not_available: 'offline' },
    ],
  };
}

function freshUntil(value, now, maxAge = MAX_TELEMETRY_AGE_MS) {
  if (!value || typeof value !== 'object' || value.value == null || typeof value.timestamp !== 'string') {
    return null;
  }
  const timestamp = Date.parse(value.timestamp);
  if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp >= maxAge) {
    return null;
  }
  return timestamp + maxAge;
}

function describeTelemetry(info, now = Date.now()) {
  const sourceTimestamp = typeof info.sourceTimestamp === 'string' ? info.sourceTimestamp : null;
  const timestamp = sourceTimestamp === null ? NaN : Date.parse(sourceTimestamp);
  const validTimestamp = Number.isFinite(timestamp) && timestamp <= now;
  let freshness;
  if (sourceTimestamp === null) freshness = 'unknown';
  else if (!validTimestamp) freshness = 'invalid';
  else if (info.sample == null) freshness = 'missing_value';
  else freshness = freshUntil({ value: info.sample, timestamp: sourceTimestamp }, now) === null ? 'stale' : 'fresh';
  return {
    ...info,
    sourceTimestamp,
    sourceAgeSeconds: validTimestamp ? Math.floor((now - timestamp) / 1000) : null,
    freshness,
  };
}

function migrateDiscoveryConfig(topic, original, { prefix, discoveryPrefix, vins }) {
  if (!original || typeof original !== 'object' || typeof original.state_topic !== 'string') return null;
  for (const vin of vins) {
    const statePrefix = `${prefix}${vin}/`;
    if (!original.state_topic.startsWith(statePrefix)) continue;
    const key = original.state_topic.slice(statePrefix.length);
    if (!key || key.includes('/')) return null;
    const id = `bmw_${sanitizeId(vin)}_${sanitizeId(key)}`;
    if (original.unique_id !== id || topic !== `${discoveryPrefix}/sensor/${id}/config`) return null;
    const updated = { ...original, ...availabilityConfig(prefix, vin, key) };
    delete updated.availability_topic;
    delete updated.payload_available;
    delete updated.payload_not_available;
    if (!updated.json_attributes_topic && String(updated.value_template || '').includes('value_json')) {
      updated.json_attributes_topic = original.state_topic;
    }
    return { vin, key, config: updated };
  }
  return null;
}

function createFreshnessTracker({ prefix, publish, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const keys = new Map();
  const id = (vin, key) => `${vin}\0${key}`;
  const send = (vin, key, state) => publish(keyAvailabilityTopic(prefix, vin, key), state);

  function initialize(vin, key) {
    const identifier = id(vin, key);
    if (keys.has(identifier)) return;
    keys.set(identifier, { timer: null });
    send(vin, key, 'offline');
  }

  function mark(vin, key, value) {
    const identifier = id(vin, key);
    const previous = keys.get(identifier);
    if (previous && previous.timer !== null) clearTimer(previous.timer);
    const expiresAt = freshUntil(value, now());
    if (expiresAt === null) {
      keys.set(identifier, { timer: null });
      send(vin, key, 'offline');
      return;
    }
    const entry = { timer: null };
    const expire = () => {
      if (keys.get(identifier) !== entry) return;
      const remaining = expiresAt - now();
      if (remaining > 0) {
        entry.timer = setTimer(expire, remaining);
      } else {
        entry.timer = null;
        send(vin, key, 'offline');
      }
    };
    keys.set(identifier, entry);
    send(vin, key, 'online');
    entry.timer = setTimer(expire, Math.max(0, expiresAt - now()));
  }

  function reset() {
    for (const entry of keys.values()) {
      if (entry.timer !== null) clearTimer(entry.timer);
    }
    keys.clear();
  }

  return { initialize, mark, reset };
}

module.exports = {
  MAX_TELEMETRY_AGE_MS,
  availabilityConfig,
  createFreshnessTracker,
  describeTelemetry,
  freshUntil,
  keyAvailabilityTopic,
  migrateDiscoveryConfig,
  sanitizeId,
};
