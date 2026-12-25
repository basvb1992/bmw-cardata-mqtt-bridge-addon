const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  isReauthenticationRequired,
  isRetryable,
  oauthResponseError,
  retryDelay,
} = require('../auth-utils');
const {
  MAX_TELEMETRY_AGE_MS,
  createFreshnessTracker,
  describeTelemetry,
  freshUntil,
  keyAvailabilityTopic,
  migrateDiscoveryConfig,
  sanitizeId,
} = require('../telemetry-utils');

const bridgeSource = fs.readFileSync(
  require.resolve('../bridge.js'),
  'utf8',
);
const dockerfile = fs.readFileSync(
  require.resolve('../Dockerfile'),
  'utf8',
);

test('only an invalid refresh grant triggers interactive BMW authorization', () => {
  assert.equal(isReauthenticationRequired({ oauthError: 'invalid_grant' }), true);
  assert.equal(isReauthenticationRequired({ oauthError: 'temporarily_unavailable' }), false);
  assert.equal(isReauthenticationRequired({ retryable: true }), false);
});

test('transient BMW HTTP failures are retried without converting them into login prompts', () => {
  assert.equal(isRetryable(oauthResponseError('refresh', { status: 503, json: { error: 'server_error' } })), true);
  assert.equal(isRetryable(oauthResponseError('refresh', { status: 429, json: { error: 'slow_down' } })), true);
  assert.equal(isRetryable(oauthResponseError('refresh', { status: 400, json: { error: 'invalid_grant' } })), false);
  assert.deepEqual([0, 1, 2, 3, 10].map(retryDelay), [30000, 60000, 120000, 240000, 900000]);
});

test('BMW discovery entities go unavailable when the bridge loses its BMW connection', () => {
  assert.match(bridgeSource, /availabilityConfig\(config\.localPrefix, vin, key\)/);
  assert.match(bridgeSource, /will:\s*\{[\s\S]*payload: 'offline'[\s\S]*retain: true/);
  assert.match(bridgeSource, /device_class: 'timestamp'/);
  assert.match(bridgeSource, /haPersistentNotification\(/);
  assert.equal((bridgeSource.match(/Authorization:[^\n]*config\.supervisorToken/g) || []).length, 3);
  assert.match(dockerfile, /COPY bridge\.js server\.js auth-utils\.js telemetry-utils\.js/);
  assert.doesNotMatch(bridgeSource, /log\(loginUrl\)/);
  assert.doesNotMatch(bridgeSource, /log\('If prompted for a code on the BMW page'/);
});

test('only recently timestamped BMW values are fresh', () => {
  const now = Date.parse('2026-11-10T20:00:00Z');
  const value = { value: 'CONNECTED', timestamp: new Date(now - 1000).toISOString() };
  assert.equal(freshUntil(value, now), now - 1000 + MAX_TELEMETRY_AGE_MS);
  assert.equal(freshUntil({ ...value, timestamp: new Date(now - MAX_TELEMETRY_AGE_MS).toISOString() }, now), null);
  assert.equal(freshUntil({ ...value, timestamp: new Date(now + 1).toISOString() }, now), null);
  assert.equal(freshUntil({ value: 'CONNECTED' }, now), null);
  assert.equal(freshUntil({ ...value, value: null }, now), null);
  assert.equal(freshUntil('CONNECTED', now), null);
});

test('key availability expires independently and cannot be revived by old telemetry', () => {
  let now = Date.parse('2026-11-10T20:00:00Z');
  const published = [];
  const timers = new Map();
  let nextTimer = 0;
  const tracker = createFreshnessTracker({
    prefix: 'bmw/',
    now: () => now,
    publish: (topic, state) => published.push({ topic, state }),
    setTimer: (fn, delay) => { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
    clearTimer: id => timers.delete(id),
  });
  tracker.initialize('VIN', 'key');
  assert.equal(published.at(-1).state, 'offline');
  tracker.mark('VIN', 'key', { value: 10, timestamp: new Date(now).toISOString() });
  assert.equal(published.at(-1).state, 'online');
  assert.equal(timers.get(nextTimer).delay, MAX_TELEMETRY_AGE_MS);
  now += MAX_TELEMETRY_AGE_MS;
  timers.get(nextTimer).fn();
  assert.equal(published.at(-1).state, 'offline');
  tracker.mark('VIN', 'key', { value: 10, timestamp: new Date(now - MAX_TELEMETRY_AGE_MS).toISOString() });
  assert.equal(published.at(-1).state, 'offline');
  tracker.initialize('VIN', 'key');
  assert.equal(published.length, 4);
});

test('source telemetry freshness is independent of recent bridge arrival and valid zero values', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  const received = new Date(now).toISOString();
  const fresh = { sample: 0, lastSeen: received, sourceTimestamp: new Date(now - 1000).toISOString() };
  assert.equal(describeTelemetry(fresh, now).freshness, 'fresh');
  assert.equal(describeTelemetry(fresh, now).sourceAgeSeconds, 1);
  assert.equal(describeTelemetry({ ...fresh, sourceTimestamp: new Date(now - MAX_TELEMETRY_AGE_MS).toISOString() }, now).freshness, 'stale');
  assert.equal(describeTelemetry({ sample: 40, lastSeen: received }, now).freshness, 'unknown');
  assert.equal(describeTelemetry({ ...fresh, sourceTimestamp: new Date(now + 1).toISOString() }, now).freshness, 'invalid');
  assert.equal(describeTelemetry({ ...fresh, sourceTimestamp: 'invalid' }, now).freshness, 'invalid');
  assert.equal(describeTelemetry({ ...fresh, sample: null }, now).freshness, 'missing_value');
});

test('source timestamps survive discovery and replayed old SOC is still stale', async () => {
  const { bmw, sandbox } = await bridgeHarness();
  bmw.connected = true;
  bmw.emit('connect');
  const key = 'vehicle.powertrain.electric.battery.stateOfCharge.displayed';
  const timestamp = new Date(Date.now() - MAX_TELEMETRY_AGE_MS - 1000).toISOString();
  bmw.emit('message', 'test-account/TESTVIN', Buffer.from(JSON.stringify({
    data: { [key]: { value: 40, timestamp, unit: 'percent' } },
  })));
  const info = JSON.parse(vm.runInContext('JSON.stringify(getDiscoveredKeyList())', sandbox))[0];
  assert.equal(info.sourceTimestamp, timestamp);
  assert.equal(info.freshness, 'stale');
  assert.ok(info.sourceAgeSeconds >= MAX_TELEMETRY_AGE_MS / 1000);
  bmw.emit('message', 'test-account/TESTVIN', Buffer.from(JSON.stringify({
    data: { [key]: { value: 0, timestamp: new Date().toISOString(), unit: 'percent' } },
  })));
  const updated = JSON.parse(vm.runInContext('JSON.stringify(getDiscoveredKeyList())', sandbox))[0];
  assert.equal(updated.sample, 0);
  assert.equal(updated.freshness, 'fresh');
});

test('existing retained BMW discovery is migrated without touching unrelated entities', () => {
  const vin = 'TESTVIN';
  const key = 'vehicle.charging.status';
  const id = `bmw_${sanitizeId(vin)}_${sanitizeId(key)}`;
  const topic = `homeassistant/sensor/${id}/config`;
  const original = {
    unique_id: id,
    state_topic: `bmw/${vin}/${key}`,
    value_template: '{{ value_json.value }}',
    unit_of_measurement: 'test',
    device: { identifiers: [`bmw_${vin}`] },
  };
  const migrated = migrateDiscoveryConfig(topic, original, {
    prefix: 'bmw/', discoveryPrefix: 'homeassistant', vins: [vin],
  });
  assert.equal(migrated.config.unit_of_measurement, 'test');
  assert.equal(migrated.config.json_attributes_topic, original.state_topic);
  assert.equal(migrated.config.availability_mode, 'all');
  assert.deepEqual(migrated.config.availability.map(item => item.topic), [
    'bmw/bridge/availability', keyAvailabilityTopic('bmw/', vin, key),
  ]);
  assert.equal(migrateDiscoveryConfig(topic, { ...original, unique_id: 'other' }, {
    prefix: 'bmw/', discoveryPrefix: 'homeassistant', vins: [vin],
  }), null);
});

async function bridgeHarness(notifyService = 'mobile_test') {
  const clients = [];
  const calls = [];
  const logs = [];
  const options = {
    client_id: 'test-client', gcid: 'test-account', vin: 'TESTVIN',
    mqtt_host: 'local-broker', mqtt_discovery: true, mqtt_retain: false,
    notify_service: notifyService,
  };
  const state = {
    refresh_token: 'test-refresh', access_token: 'test-access', id_token: 'test-id',
    expires_at: Date.now() + 3600000,
  };
  const fakeFs = {
    readFileSync(file) {
      if (file.endsWith('options.json')) return JSON.stringify(options);
      if (file.endsWith('bmw-bridge-state.json')) return JSON.stringify(state);
      throw new Error('not found');
    },
    writeFileSync() {},
  };
  class Client extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.connected = false;
      this.publications = [];
      this.subscriptions = [];
      this.rememberedTopics = new Set();
      this.rejectSubscription = false;
    }
    publish(topic, data, opts) { this.publications.push({ topic, data, opts }); }
    subscribe(topic, optionsOrCallback, callback) {
      const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      this.subscriptions.push(topic);
      if (this.options.resubscribe !== false && this.rememberedTopics.has(topic)) {
        cb(null, []);
      } else {
        if (this.options.resubscribe !== false) this.rememberedTopics.add(topic);
        cb(null, [{ topic, qos: this.rejectSubscription ? 128 : 0 }]);
      }
    }
    end() { this.connected = false; this.emit('close'); }
  }
  function fakeRequest(transport, request, callback) {
    const req = new EventEmitter();
    let body = '';
    req.setTimeout = () => req;
    req.write = value => { body += value; };
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter();
      res.resume = () => {};
      let payload = '';
      res.statusCode = 200;
      if (transport === 'https') {
        payload = JSON.stringify(request.path.endsWith('/device/code')
          ? {
            device_code: 'test-device', user_code: 'TEST-CODE',
            verification_uri_complete: 'https://bmw.example/login', expires_in: 600, interval: 1,
          }
          : { access_token: 'test-access', refresh_token: 'test-refresh', id_token: 'test-id', expires_in: 3600 });
      } else {
        calls.push({ path: request.path, body });
        if (request.path.includes('/notify/')) res.statusCode = 500;
      }
      callback(res);
      if (payload) res.emit('data', payload);
      res.emit('end');
    });
    req.destroy = error => req.emit('error', error);
    return req;
  }
  const addonDir = path.resolve(__dirname, '..');
  const fakeRequire = name => {
    if (name === 'fs') return fakeFs;
    if (name === 'mqtt') return { connect: (url, options) => { const c = new Client(url, options); clients.push(c); return c; } };
    if (name === 'http' || name === 'https') return { request: (request, cb) => fakeRequest(name, request, cb) };
    if (name === './server') return { startServer() {} };
    if (name.startsWith('./')) return require(path.join(addonDir, name));
    return require(name);
  };
  const sandbox = {
    require: fakeRequire, Buffer, URL,
    process: { env: { SUPERVISOR_TOKEN: 'test-supervisor' }, on() {}, exit(code) { throw new Error(`exit ${code}`); } },
    console: { log: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' ')) },
    setInterval() {}, clearInterval() {},
    setTimeout(fn, delay) { if (delay <= 1000) queueMicrotask(fn); return { fn, delay }; },
    clearTimeout() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(bridgeSource, sandbox, { filename: 'bridge.js' });
  const local = clients[0];
  assert.ok(local, 'local MQTT connects before BMW authentication completes');
  local.connected = true;
  local.emit('connect');
  await new Promise(resolve => setImmediate(resolve));
  const bmw = clients[1];
  assert.ok(bmw, 'BMW stream connects after token refresh');
  return { local, bmw, sandbox, calls, logs, fakeFs };
}

test('failed discovery persistence is retried without waiting for new vehicle data', async () => {
  const { sandbox, fakeFs, logs } = await bridgeHarness();
  let writes = 0;
  fakeFs.writeFileSync = () => {
    if (++writes === 1) throw new Error('simulated disk failure');
  };
  vm.runInContext("recordDiscoveredKey('soc', {value: 40, timestamp: new Date().toISOString()}); flushDiscoveredKeys(); flushDiscoveredKeys()", sandbox);
  assert.equal(writes, 2);
  assert.ok(logs.some(line => line.includes('Could not persist discovered-keys.json')));
});

test('BMW reconnect explicitly verifies subscriptions and restores bridge availability', async () => {
  const { local, bmw } = await bridgeHarness();
  assert.equal(bmw.options.keepalive, 30);
  assert.equal(bmw.options.resubscribe, false);
  bmw.connected = true;
  bmw.emit('connect');
  assert.equal(local.publications.filter(p => p.topic === 'bmw/bridge/availability').at(-1).data, 'online');
  bmw.connected = false;
  bmw.emit('close');
  assert.equal(local.publications.filter(p => p.topic === 'bmw/bridge/availability').at(-1).data, 'offline');
  bmw.connected = true;
  bmw.emit('connect');
  assert.deepEqual(bmw.subscriptions, ['test-account/TESTVIN', 'test-account/TESTVIN']);
  assert.equal(local.publications.filter(p => p.topic === 'bmw/bridge/availability').at(-1).data, 'online');
});

test('a denied BMW vehicle subscription keeps the bridge offline', async () => {
  const { local, bmw } = await bridgeHarness();
  bmw.rejectSubscription = true;
  bmw.connected = true;
  bmw.emit('connect');
  assert.equal(local.publications.filter(p => p.topic === 'bmw/bridge/availability').at(-1).data, 'offline');
});

test('bridge migrates old discovery and tracks each received key through disconnect', async () => {
  const { local, bmw } = await bridgeHarness();
  const key = 'vehicle.charging.status';
  const id = `bmw_TESTVIN_${sanitizeId(key)}`;
  const topic = `homeassistant/sensor/${id}/config`;
  const original = {
    unique_id: id, state_topic: `bmw/TESTVIN/${key}`, value_template: '{{ value_json.value }}',
  };
  local.emit('message', topic, Buffer.from(JSON.stringify(original)));
  const availability = keyAvailabilityTopic('bmw/', 'TESTVIN', key);
  assert.equal(local.publications.filter(p => p.topic === availability).at(-1).data, 'offline');
  const migrated = JSON.parse(local.publications.filter(p => p.topic === topic).at(-1).data);
  assert.equal(migrated.availability_mode, 'all');

  bmw.connected = true;
  bmw.emit('connect');
  bmw.emit('message', 'test-account/TESTVIN', Buffer.from(JSON.stringify({
    data: { [key]: { value: 'CONNECTED', timestamp: new Date().toISOString() } },
  })));
  assert.equal(local.publications.filter(p => p.topic === availability).at(-1).data, 'online');
  const stateWrites = local.publications.filter(p => p.topic === `bmw/TESTVIN/${key}`);
  assert.equal(stateWrites[0].data, '');
  assert.equal(stateWrites[0].opts.retain, true);
  assert.equal(stateWrites.at(-1).opts.retain, false);

  bmw.emit('message', 'test-account/TESTVIN', Buffer.from(JSON.stringify({
    data: { [key]: { value: 'CONNECTED', timestamp: '2020-01-01T00:00:00Z' } },
  })));
  assert.equal(local.publications.filter(p => p.topic === availability).at(-1).data, 'offline');
  bmw.connected = false;
  bmw.emit('close');
  assert.equal(local.publications.filter(p => p.topic === 'bmw/bridge/availability').at(-1).data, 'offline');
});

test('failed or unconfigured mobile notification falls back to HA without logging the login code', async () => {
  for (const service of ['mobile_test', '']) {
    const { sandbox, calls, logs } = await bridgeHarness(service);
    await sandbox.startDeviceCodeFlow();
    assert.ok(calls.some(call => call.path.endsWith('/persistent_notification/create')));
    assert.ok(calls.some(call => call.path.endsWith('/persistent_notification/dismiss')));
    assert.equal(logs.some(line => line.includes('TEST-CODE') || line.includes('bmw.example/login')), false);
  }
});
